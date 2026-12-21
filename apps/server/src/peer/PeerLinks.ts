import {
  AuthMcpClientAccess,
  AuthMcpRegistrationError,
  AuthMcpTokenError,
  MCP_PEER_LINK_SOFTWARE_ID,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  type PeerLink,
  type PeerLinkCreateInput,
  type PeerLinkName,
  type PeerLinkSummary,
  PeerLinkError,
  sshPeerAddress,
  sshPeerDestination,
} from "@t3tools/contracts/peerLink";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";
import * as PeerSshRoutes from "./PeerSshRoutes.ts";

const PeerHttpApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** The redirect registered for a link. Nothing ever listens there: the code comes back in the response. */
const LINK_REDIRECT_URI = "http://127.0.0.1/t3code-peer-link";
/**
 * How long a peer's descriptor or MCP handshake may take before a route counts
 * as unreachable. A tailnet or relayed route to a machine that is waking up takes longer.
 */
export const probeTimeout = (origin: string) =>
  isLocalLoopbackHost(new URL(origin).hostname) ? Duration.seconds(3) : Duration.seconds(10);
/** How long a listing waits on a link's addresses; a real call still gives a waking peer `probeTimeout`. */
const LIST_PROBE_TIMEOUT = Duration.seconds(3);
/**
 * One failing peer holds up the whole listing, so this is shorter than a real call's retry delay.
 * It must still outlast a network drop of up to 0.4 s, or a live peer lists as unreachable.
 */
const LIST_PROBE_RETRY_DELAY = Duration.millis(500);

/** Node's TLS verification code in a failed request's cause chain, if any. */
const certificateErrorCode = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 6 && Predicate.isObject(current); depth++) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|INVALID_(CA|PURPOSE)|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH/.test(
        current.code,
      )
    )
      return current.code;
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return undefined;
};

/** A usable link: where to reach the peer and the token to send there. */
export interface ResolvedPeerLink {
  readonly link: PeerLink;
  /** The first address that answered as this peer. */
  readonly url: string;
  readonly token: string;
  /** What the peer said it can do when it answered. */
  readonly capabilities: ExecutionEnvironmentCapabilities;
}

/** What a link's session is called in the peer's Connections, before this environment's label. */
export const LINK_CLIENT_NAME_PREFIX = "T3 Code · ";

/**
 * Links from this environment to others. Linking signs this environment in to
 * the peer's `/mcp` as an outside agent with a pairing code from the peer, the
 * same MCP OAuth flow an outside agent uses, without a browser. The peer's
 * session token is kept in the server secret store; the table keeps the rest.
 */
export class PeerLinks extends Context.Service<
  PeerLinks,
  {
    /** Why links are off here, when a managed policy switches them off; links stay unlinkable. */
    readonly disabled?: string | undefined;
    readonly link: (input: PeerLinkCreateInput) => Effect.Effect<PeerLink, PeerLinkError>;
    /**
     * Links like `link`, except that a machine whose link has not expired is
     * left as it is, with its pairing code unused.
     */
    readonly linkUnlessLinked: (
      input: PeerLinkCreateInput,
    ) => Effect.Effect<{ readonly link: PeerLink; readonly alreadyLinked: boolean }, PeerLinkError>;
    readonly list: Effect.Effect<ReadonlyArray<PeerLinkSummary>, PeerLinkError>;
    /** The unexpired links' names, from what is stored, without asking any peer. */
    readonly names: Effect.Effect<ReadonlyArray<PeerLinkName>, PeerLinkError>;
    /** The stored link, without asking the peer whether it answers. */
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<PeerLink>, PeerLinkError>;
    /** Forgets the link here, then asks the peer to end the link's session. */
    readonly unlink: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<{ readonly removed: boolean; readonly endedThere: boolean }, PeerLinkError>;
    /** An address that answers as the linked peer, with its token, ready to call. */
    readonly resolve: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ResolvedPeerLink, PeerLinkError>;
    /** Records the outcome of a call, so listing shows whether the peer answered last time. */
    readonly recordOutcome: (
      environmentId: EnvironmentId,
      outcome: { readonly error: string | null },
    ) => Effect.Effect<void>;
    /** Records a later end the peer gives the link's session: using a link renews it there. */
    readonly recordExpiry: (
      environmentId: EnvironmentId,
      expiresAt: DateTime.Utc,
    ) => Effect.Effect<void>;
  }
>()("t3/peer/PeerLinks") {}

interface PeerLinkRow {
  readonly environment_id: string;
  readonly secret_name: string;
  readonly label: string;
  readonly urls_json: string;
  readonly access: string;
  readonly linked_at: string;
  readonly expires_at: string;
  readonly last_reached_at: string | null;
  readonly last_error: string | null;
  readonly fenced: number;
}

const decodeUrls = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeUrls = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAccess = Schema.decodeUnknownEffect(AuthMcpClientAccess);

const sshDestinations = (addresses: ReadonlyArray<string>) =>
  addresses.flatMap((address) => {
    const destination = sshPeerDestination(address);
    return destination === undefined ? [] : [destination];
  });

/** Fails with a fixed storage error that keeps its cause; the log gets the details. */
const failStorage = (cause: unknown) =>
  Effect.logWarning("Peer link storage failed", cause).pipe(
    Effect.andThen(
      Effect.fail(
        new PeerLinkError({
          reason: "storage",
          message:
            "Linked environments could not be read or saved here. The server log has details.",
          cause,
        }),
      ),
    ),
  );

/**
 * The base URL a peer is reached at, normalised to its origin. The pairing
 * code and then the link's token travel to it, so plain http is accepted only
 * where the network already encrypts: this machine, or a Tailscale address.
 */
const peerOrigin = (url: string) => {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        // Never the address as given: it may hold a username, password or query.
        message: "That address is not an http or https address.",
      }),
    );
  }
  if (
    parsed.protocol === "http:" &&
    !isLocalLoopbackHost(parsed.hostname) &&
    !isTailnetHost(parsed.hostname)
  ) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        message: `${parsed.origin} is plain http, which would send the link's credentials unencrypted. Use its https address, or its Tailscale address.`,
      }),
    );
  }
  return Effect.succeed(parsed.origin);
};

/** The system error under a failed connection, such as ECONNREFUSED or ENOTFOUND. */
const connectionCode = (cause: unknown) =>
  [cause, Predicate.hasProperty(cause, "cause") ? cause.cause : undefined]
    .map((error) => (Predicate.hasProperty(error, "code") ? error.code : undefined))
    .find(Predicate.isString);

/** Why `origin` did not answer as T3 Code, short enough for a toast. Never echoes a body. */
const probeFailure = (
  origin: string,
  error: HttpClientError.HttpClientError | Schema.SchemaError | Cause.TimeoutError,
  timeout: Duration.Duration,
) => {
  const unreachable = (message: string) => new PeerLinkError({ reason: "unreachable", message });
  const certificate = certificateErrorCode(error);
  if (certificate !== undefined) {
    return unreachable(`${origin} presented a certificate this machine rejected (${certificate}).`);
  }
  if (Cause.isTimeoutError(error)) {
    return unreachable(`${origin} did not answer within ${Duration.toSeconds(timeout)} seconds.`);
  }
  if (HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError") {
    const code = connectionCode(error.reason.cause);
    return unreachable(
      code === undefined ? `${origin} did not answer.` : `${origin} did not answer (${code}).`,
    );
  }
  return new PeerLinkError({
    reason: "not_a_t3_environment",
    message: `${origin} answered, but not as a T3 Code environment this version understands.`,
  });
};

/** Whether a host is this machine's own loopback. Tests serve their peers there, so they narrow it. */
export const LoopbackHost = Context.Reference<(host: string) => boolean>(
  "t3/peer/PeerLinks/LoopbackHost",
  { defaultValue: () => isLocalLoopbackHost },
);

/** Whether a peer holds a linked agent to its limits and keeps its work within its link. */
const linkLimitsHold = (peer: { readonly capabilities: ExecutionEnvironmentCapabilities }) =>
  peer.capabilities.mcpModeLimitHeader === true && peer.capabilities.linkFence === true;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const isOwnLoopback = yield* LoopbackHost;
  const sshRoutes = yield* PeerSshRoutes.PeerSshRoutes;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");
  // Links to one machine are made in turn, so each renewal ends the session the one before it saved.
  const linkTurns = yield* KeyedLock.make<EnvironmentId>();

  /** A fresh name for one link's token; the row records it. */
  const newSecretName = random.randomBytes(16).pipe(
    Effect.map((bytes) => `peer-link-${Hex.encode(bytes)}`),
    Effect.orDie,
  );

  // Only the origin `peerOrigin` checked may receive a pairing code or token:
  // a redirect could forward them anywhere, including plain http.
  // Their connections look names up through the peer gate, so names the resolver does not
  // answer cannot hold up other outbound requests.
  const clock = yield* Clock.clockWith(Effect.succeed);
  const peerNameResolver =
    (yield* PeerNameLookup.Resolver) ??
    (yield* Effect.acquireRelease(
      Effect.all({
        executable: HostProcess.ExecutablePath,
        isExecutable: HostProcess.IsExecutable,
        environment: HostProcess.Environment,
        platform: HostProcess.Platform,
      }).pipe(Effect.map(PeerNameLookup.makeWorkerResolver)),
      (resolver) => Effect.sync(resolver.close),
    ));
  const peerNames = PeerNameLookup.make(peerNameResolver, () => clock.currentTimeMillisUnsafe());
  const peerFetch = yield* Effect.acquireRelease(
    Effect.sync(() => PeerNameLookup.makeFetch(peerNames.lookup)),
    (made) => Effect.promise(() => made.close()),
  );
  const peerHttpClient = HttpClient.transform(httpClient, (response) =>
    response.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(FetchHttpClient.Fetch, peerFetch.fetch),
    ),
  );

  const clientFor = (origin: string) =>
    HttpApiClient.make(PeerHttpApi, { baseUrl: origin }).pipe(
      Effect.provideService(HttpClient.HttpClient, peerHttpClient),
    );

  /** The environment answering at `origin`, or why nothing there answers as T3 Code. */
  const probe = (origin: string, retryDelay = Duration.seconds(1)) => {
    const timeout = probeTimeout(origin);
    return clientFor(origin).pipe(
      Effect.flatMap((client) => client.metadata.descriptor()),
      // A brief network drop must not list a live peer as down; the timeout still bounds both tries.
      Effect.retry({
        times: 1,
        schedule: Schedule.spaced(retryDelay),
        while: (error) => certificateErrorCode(error) === undefined,
      }),
      Effect.timeout(timeout),
      // No cause: a decode error can carry the response body to the client.
      Effect.mapError((error) => probeFailure(origin, error, timeout)),
    );
  };

  /** How a link keeps `url`: an `ssh://` address as it is, any other as its origin. */
  const linkAddress = (url: string) => {
    const destination = sshPeerDestination(url);
    return destination === undefined
      ? peerOrigin(url)
      : Effect.succeed(sshPeerAddress(destination));
  };

  /** Where a link's `address` answers now: an `ssh://` address opens its forward first. */
  const reach = (address: string) => {
    const destination = sshPeerDestination(address);
    return destination === undefined
      ? peerOrigin(address)
      : sshRoutes.forward(destination).pipe(Effect.flatMap(peerOrigin));
  };

  /** Where `address` answers as `environmentId`, counting any failure as nowhere. */
  const answersAs = Effect.fn("PeerLinks.answersAs")(function* (
    address: string,
    environmentId: EnvironmentId,
    retryDelay?: Duration.Duration,
  ) {
    const found = yield* reach(address).pipe(
      Effect.flatMap((origin) =>
        probe(origin, retryDelay).pipe(Effect.map((peer) => ({ origin, peer }))),
      ),
      Effect.option,
    );
    return Option.filter(found, ({ peer }) => peer.environmentId === environmentId);
  });

  /**
   * Where to sign in at `peer` and with which code: the code given, or one
   * issued over SSH, at the forward it came through. A forward reopened on
   * another port must still answer as `peer`.
   */
  const pairingAt = Effect.fn("PeerLinks.pairingAt")(function* (
    primary: { readonly address: string; readonly origin: string },
    peer: EnvironmentId,
    given: string | undefined,
  ) {
    if (given !== undefined) return { origin: primary.origin, pairingCode: given };
    const destination = sshPeerDestination(primary.address);
    if (destination === undefined) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: "Linking at an http or https address needs a pairing code from the peer.",
      });
    }
    const pairing = yield* sshRoutes.issuePairingCode(destination);
    const origin = yield* peerOrigin(pairing.origin);
    if (origin !== primary.origin && (yield* probe(origin)).environmentId !== peer) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `${primary.address} stopped answering as the environment it was linked as.`,
      });
    }
    return { origin, pairingCode: pairing.pairingCode };
  });

  /**
   * Closes the forwards of the `ssh://` ones among `addresses` whose SSH connection no stored
   * link uses. Another spelling of a linked host shares its connection, so it stays open.
   */
  const releaseSshForwards = Effect.fn("PeerLinks.releaseSshForwards")(
    function* (addresses: ReadonlyArray<string>) {
      const stored = yield* Effect.forEach(yield* readRows, (row) => decodeUrls(row.urls_json));
      const linked = new Set(
        yield* Effect.forEach(sshDestinations(stored.flat()), sshRoutes.connectionOf),
      );
      yield* Effect.forEach(
        sshDestinations(addresses),
        (destination) =>
          sshRoutes
            .connectionOf(destination)
            .pipe(
              Effect.flatMap((connection) =>
                linked.has(connection) ? Effect.void : sshRoutes.close(destination),
              ),
            ),
        { discard: true },
      );
    },
    (effect) => Effect.ignore(effect),
  );

  const toLink = Effect.fn("PeerLinks.toLink")(function* (row: PeerLinkRow) {
    return {
      environmentId: EnvironmentId.make(row.environment_id),
      label: row.label,
      urls: yield* decodeUrls(row.urls_json),
      access: yield* decodeAccess(row.access),
      linkedAt: DateTime.makeUnsafe(row.linked_at),
      // Its token predates link fencing, so the peer would not fence its work:
      // like an expired link, only a new pairing code brings it back.
      expiresAt: DateTime.makeUnsafe(row.fenced === 1 ? row.expires_at : row.linked_at),
      lastReachedAt: row.last_reached_at === null ? null : DateTime.makeUnsafe(row.last_reached_at),
      lastError: row.last_error,
    } satisfies PeerLink;
  }, Effect.catch(failStorage));

  const readRows = sql<PeerLinkRow>`
    SELECT * FROM peer_environment_links ORDER BY label, environment_id
  `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));

  const readRow = (environmentId: EnvironmentId) =>
    sql<PeerLinkRow>`
      SELECT * FROM peer_environment_links WHERE environment_id = ${environmentId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch(failStorage),
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );

  /** Ends the session `token` holds at `origin`, which has answered as the token's peer. */
  const revokeAt = (origin: string, token: string) =>
    clientFor(origin).pipe(
      Effect.flatMap((client) =>
        client.mcpOAuth
          .revoke({ payload: { token: Redacted.make(token) } })
          .pipe(Effect.timeout(probeTimeout(origin))),
      ),
    );

  /** Best effort: a peer that is gone or too old to revoke lets its session expire instead. */
  const revokeAtPeer = Effect.fn("PeerLinks.revokeAtPeer")(
    function* (environmentId: EnvironmentId, urlsJson: string, token: string) {
      const urls = yield* decodeUrls(urlsJson);
      // A race over no addresses never settles.
      if (urls.length === 0) return false;
      yield* Effect.raceAll(
        urls.map((url) =>
          // An address can change hands after linking; only the linked peer may see the token.
          answersAs(url, environmentId).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.flatMap(({ origin }) => revokeAt(origin, token)),
          ),
        ),
      );
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logDebug("The peer did not revoke a link's session", { cause }).pipe(Effect.as(false)),
    ),
  );

  /**
   * Ends the session of `previous`, the link a renewal replaces, at the addresses it was trusted
   * with. A renewal may grant less, so its token is kept until that session has ended.
   */
  const endPreviousSession = Effect.fn("PeerLinks.endPreviousSession")(function* (
    previous: PeerLinkRow,
    peer: { readonly environmentId: EnvironmentId; readonly label: string },
  ) {
    const token = yield* secrets.get(previous.secret_name).pipe(Effect.catch(failStorage));
    const ended =
      Option.isSome(token) &&
      (yield* revokeAtPeer(
        peer.environmentId,
        previous.urls_json,
        new TextDecoder().decode(token.value),
      ));
    if (!ended) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `${peer.label} did not end the session of its previous link at the link's addresses, so the link is unchanged. Try again while one answers, or forget the link and revoke its session in ${peer.label}'s Settings → Sharing & access.`,
      });
    }
  });

  /** Signs in to the peer's `/mcp` with a pairing code: register, decide, exchange. */
  const signIn = Effect.fn("PeerLinks.signIn")(
    function* (
      origin: string,
      credentials: { readonly access: AuthMcpClientAccess; readonly pairingCode: string },
      clientName: string,
    ) {
      const client = yield* clientFor(origin);
      // Only the peer's own refusals are rejections. A dropped connection or
      // an answer this version cannot read is classified below.
      const registered = yield* client.mcpOAuth
        .register({
          payload: {
            client_name: clientName,
            redirect_uris: [LINK_REDIRECT_URI],
            software_id: MCP_PEER_LINK_SOFTWARE_ID,
          },
        })
        .pipe(
          // A plain Schema.Error has no tag to catch by.
          Effect.catchIf(Schema.is(AuthMcpRegistrationError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused to register this environment: ${error.message}`,
              }),
            ),
          ),
        );
      const verifier = Base64Url.encode(yield* random.randomBytes(32));
      const challenge = Base64Url.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)).pipe(Effect.orDie),
      );
      const state = Base64Url.encode(yield* random.randomBytes(16));
      const resource = `${origin}/mcp`;
      const decided = yield* client.mcpOAuth
        .decision({
          headers: {},
          payload: {
            authorization: {
              response_type: "code",
              client_id: registered.client_id,
              redirect_uri: LINK_REDIRECT_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: Redacted.make(state),
              resource,
            },
            decision: {
              _tag: "pairing-code",
              access: credentials.access,
              code: credentials.pairingCode,
            },
          },
        })
        .pipe(
          Effect.catchTags({
            AuthMcpApprovalError: (error) =>
              Effect.fail(
                new PeerLinkError({ reason: "pairing_rejected", message: error.message }),
              ),
          }),
        );
      const redirect = URL.parse(decided.redirectTo);
      if (redirect === null) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${origin} answered the sign-in with an address this version cannot read. Update both environments.`,
        });
      }
      const code = redirect.searchParams.get("code");
      if (code === null || redirect.searchParams.get("state") !== state) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message:
            redirect.searchParams.get("error_description") ??
            "The peer did not approve the link. Check the pairing code and try again.",
        });
      }
      return yield* client.mcpOAuth
        .token({
          payload: {
            grant_type: "authorization_code",
            code: Redacted.make(code),
            redirect_uri: LINK_REDIRECT_URI,
            client_id: registered.client_id,
            code_verifier: Redacted.make(verifier),
            resource,
          },
        })
        .pipe(
          Effect.catchIf(Schema.is(AuthMcpTokenError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused the sign-in: ${error.message}`,
              }),
            ),
          ),
        );
    },
    (effect, origin) =>
      effect.pipe(
        // Endpoint errors are mapped above; what is left is the transport or an
        // answer this version cannot decode.
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "incompatible",
                message: `${origin} answered in a shape this version does not understand. Update both environments.`,
                cause,
              }),
            ),
          HttpClientError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "unreachable",
                message: `${origin} stopped answering while linking.`,
                cause,
              }),
            ),
        }),
      ),
  );

  /**
   * The addresses that answer as `environmentId`, in the order given, with
   * what the first one answered. Addresses this environment would not send
   * credentials to are skipped; when none answers as it, the failure says why
   * for each.
   */
  const answeringAs = Effect.fn("PeerLinks.answeringAs")(function* (
    urls: ReadonlyArray<string>,
    environmentId: EnvironmentId,
    name: string,
  ) {
    const checked = yield* Effect.forEach(
      urls,
      (url) =>
        Effect.gen(function* () {
          const address = yield* linkAddress(url);
          const origin = yield* reach(address);
          // Loopback is this machine, where anything may answer as the one picked,
          // except a forward this machine opened over SSH to the one picked.
          const overSsh = sshPeerDestination(address) !== undefined;
          if (!overSsh && isOwnLoopback(new URL(origin).hostname)) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} is this machine, not ${name}.`,
            });
          }
          const descriptor = yield* probe(origin);
          if (descriptor.environmentId !== environmentId) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${address} answered as another environment, ${descriptor.label}.`,
              answeredAs: descriptor.label,
            });
          }
          return { address, origin, descriptor };
        }).pipe(Effect.result),
      { concurrency: "unbounded" },
    );
    const matching = checked.flatMap((result) =>
      Result.isSuccess(result) ? [result.success] : [],
    );
    const first = matching[0];
    if (first === undefined) {
      const failures = checked.flatMap((result) =>
        Result.isFailure(result) ? [result.failure] : [],
      );
      const answeredAs = failures.find((failure) => failure.answeredAs !== undefined)?.answeredAs;
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `This environment could not reach ${name}: ${failures.map((failure) => failure.message).join(" ")}`,
        ...(answeredAs === undefined ? {} : { answeredAs }),
      });
    }
    // Each address is kept once, even when two spellings share an origin.
    const addresses = [...new Set(matching.map((found) => found.address))];
    return {
      primary: { address: first.address, origin: first.origin },
      peer: first.descriptor,
      addresses,
    };
  });

  /**
   * The peer at the first of `urls`, with every address checked for
   * credentials first. Only the first is reached, so an alternate that is
   * offline now never stops the link.
   */
  const answeringAt = Effect.fn("PeerLinks.answeringAt")(function* (urls: ReadonlyArray<string>) {
    const addresses = yield* Effect.forEach(urls, linkAddress);
    const address = addresses[0]!;
    const origin = yield* reach(address);
    return { primary: { address, origin }, peer: yield* probe(origin), addresses };
  });

  const linkWith = Effect.fn("PeerLinks.link")(
    function* (input: PeerLinkCreateInput, keepLinked: boolean) {
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const urls = [input.url, ...(input.alternateUrls ?? [])];
      // The user picked a machine: link through the addresses that answer as
      // it, so one that now answers as another never receives the pairing code.
      const { primary, peer, addresses } =
        input.expectedEnvironmentId === undefined
          ? yield* answeringAt(urls)
          : yield* answeringAs(
              urls,
              input.expectedEnvironmentId,
              input.expectedLabel ?? input.expectedEnvironmentId,
            );
      return yield* linkTurns.withLock(
        peer.environmentId,
        linkAnswering(input, keepLinked, { primary, peer, addresses }),
      );
    },
    (effect, input) =>
      // A failed link must not leave an SSH forward open that no link uses.
      effect.pipe(
        Effect.onError(() => releaseSshForwards([input.url, ...(input.alternateUrls ?? [])])),
      ),
  );

  const linkAnswering = Effect.fn("PeerLinks.linkAnswering")(function* (
    input: PeerLinkCreateInput,
    keepLinked: boolean,
    { primary, peer, addresses }: Effect.Success<ReturnType<typeof answeringAt>>,
  ) {
    const row = yield* readRow(peer.environmentId);
    const stored = Option.isSome(row) ? yield* toLink(row.value) : undefined;
    const current =
      stored !== undefined && DateTime.isGreaterThan(stored.expiresAt, yield* DateTime.now)
        ? stored
        : undefined;
    if (keepLinked && current !== undefined) return { link: current, alreadyLinked: true };
    // Anything can answer as a linked machine, so an address alone renews its
    // link only where the link already reaches it, and never moves it.
    if (
      input.expectedEnvironmentId === undefined &&
      current !== undefined &&
      !current.urls.includes(primary.address)
    ) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `${primary.address} answers as ${current.label}, which is already linked at another address. If ${current.label} moved, forget that link first.`,
      });
    }
    const self = yield* environment.getDescriptor;
    if (peer.environmentId === self.environmentId) {
      return yield* new PeerLinkError({
        reason: "self",
        message: "That address is this environment.",
      });
    }
    if (!linkLimitsHold(peer)) {
      return yield* new PeerLinkError({
        reason: "incompatible",
        message: `${peer.label} runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.`,
      });
    }
    const pairing = yield* pairingAt(primary, peer.environmentId, input.pairingCode);
    const issued = yield* signIn(
      pairing.origin,
      { access: input.access, pairingCode: pairing.pairingCode },
      `${LINK_CLIENT_NAME_PREFIX}${self.label}`,
    );
    const now = yield* DateTime.now;
    const linked: PeerLink = {
      environmentId: peer.environmentId,
      label: peer.label,
      urls: addresses,
      access: input.access,
      linkedAt: now,
      expiresAt: DateTime.add(now, { seconds: issued.expires_in }),
      lastReachedAt: now,
      lastError: null,
    };
    // The token goes under a name of its own before the row points at it,
    // so the row and its token are replaced together.
    const secretName = yield* newSecretName;
    const replace = Effect.gen(function* () {
      if (Option.isSome(row)) yield* endPreviousSession(row.value, peer);
      yield* secrets
        .set(secretName, new TextEncoder().encode(issued.access_token))
        .pipe(Effect.catch(failStorage));
      // A token no row names could never be removed.
      yield* Effect.gen(function* () {
        const urlsJson = yield* encodeUrls(addresses).pipe(Effect.catch(failStorage));
        // Saves only over the link whose session this renewal ended. A change another process,
        // such as `t3 environment link`, made meanwhile is never overwritten.
        const saved = Option.isSome(row)
          ? yield* sql`
              UPDATE peer_environment_links SET
                secret_name = ${secretName},
                fenced = 1,
                label = ${linked.label},
                urls_json = ${urlsJson},
                access = ${linked.access},
                linked_at = ${DateTime.formatIso(linked.linkedAt)},
                expires_at = ${DateTime.formatIso(linked.expiresAt)},
                last_reached_at = ${DateTime.formatIso(now)},
                last_error = NULL
              WHERE environment_id = ${linked.environmentId}
                AND secret_name = ${row.value.secret_name}
              RETURNING environment_id
            `.pipe(Effect.catch(failStorage))
          : yield* sql`
              INSERT INTO peer_environment_links (
                environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
                last_reached_at, last_error, fenced
              ) VALUES (
                ${linked.environmentId}, ${secretName}, ${linked.label}, ${urlsJson},
                ${linked.access}, ${DateTime.formatIso(linked.linkedAt)},
                ${DateTime.formatIso(linked.expiresAt)}, ${DateTime.formatIso(now)}, NULL, 1
              )
              ON CONFLICT (environment_id) DO NOTHING
              RETURNING environment_id
            `.pipe(Effect.catch(failStorage));
        if (saved.length === 0) {
          return yield* new PeerLinkError({
            reason: "storage",
            message: `The link to ${peer.label} changed meanwhile, so this renewal was not saved. Try again.`,
          });
        }
      }).pipe(Effect.onError(() => secrets.remove(secretName).pipe(Effect.ignore)));
    }).pipe(
      // Until the new link is saved, a failure must not leave its session active there.
      Effect.onError(() => revokeAt(pairing.origin, issued.access_token).pipe(Effect.ignore)),
    );
    yield* Effect.gen(function* () {
      yield* replace;
      // The old token's session ended above.
      if (Option.isSome(row)) yield* secrets.remove(row.value.secret_name).pipe(Effect.ignore);
    }).pipe(
      // A caller that goes away, such as a closed Settings window, must not stop a swap halfway.
      Effect.uninterruptible,
    );
    return { link: linked, alreadyLinked: false };
  });

  const link: PeerLinks["Service"]["link"] = (input) =>
    linkWith(input, false).pipe(Effect.map((result) => result.link));
  const linkUnlessLinked: PeerLinks["Service"]["linkUnlessLinked"] = (input) =>
    linkWith(input, true);

  /** A peer's label follows its machine name, so the link takes the one its own address answers with. */
  const withLabel = (link: PeerLink, label: string) =>
    label === link.label
      ? Effect.succeed(link)
      : sql`
          UPDATE peer_environment_links SET label = ${label}
          WHERE environment_id = ${link.environmentId}
        `.pipe(Effect.ignoreCause({ log: true }), Effect.as({ ...link, label }));

  const statusOf = Effect.fn("PeerLinks.statusOf")(function* (
    link: PeerLink,
    now: DateTime.Utc,
  ): Effect.fn.Return<PeerLinkSummary> {
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, now)) return { ...link, status: "expired" };
    // A race over no addresses never settles.
    if (link.urls.length === 0) return { ...link, status: "unreachable" };
    const answered = yield* Effect.raceAll(
      link.urls.map((url) =>
        answersAs(url, link.environmentId, LIST_PROBE_RETRY_DELAY).pipe(
          Effect.flatMap(Effect.fromOption),
        ),
      ),
    ).pipe(Effect.timeoutOption(LIST_PROBE_TIMEOUT), Effect.orElseSucceed(Option.none));
    if (Option.isNone(answered)) return { ...link, status: "unreachable" };
    return { ...(yield* withLabel(link, answered.value.peer.label)), status: "reachable" };
  });

  const list: PeerLinks["Service"]["list"] = Effect.gen(function* () {
    const links = yield* Effect.forEach(yield* readRows, toLink);
    const now = yield* DateTime.now;
    if (disabled !== undefined) {
      return links.map((link) => ({
        ...link,
        status: DateTime.isLessThanOrEqualTo(link.expiresAt, now) ? "expired" : "unreachable",
        lastError: disabled,
      }));
    }
    return yield* Effect.forEach(links, (link) => statusOf(link, now), {
      concurrency: "unbounded",
    });
  });

  const names: PeerLinks["Service"]["names"] = Effect.gen(function* () {
    const links = yield* Effect.forEach(yield* readRows, toLink);
    const now = yield* DateTime.now;
    return links.flatMap((link) =>
      DateTime.isGreaterThan(link.expiresAt, now)
        ? [{ environmentId: link.environmentId, label: link.label }]
        : [],
    );
  });

  const get: PeerLinks["Service"]["get"] = (environmentId) =>
    readRow(environmentId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (row) => Effect.asSome(toLink(row)),
        }),
      ),
    );

  const unlink: PeerLinks["Service"]["unlink"] = Effect.fn("PeerLinks.unlink")(
    function* (environmentId) {
      const deleted = yield* sql<{ secret_name: string; urls_json: string }>`
        DELETE FROM peer_environment_links WHERE environment_id = ${environmentId}
        RETURNING secret_name, urls_json
      `.pipe(Effect.catch(failStorage));
      let endedThere = false;
      for (const row of deleted) {
        // Unreadable only skips the revocation; the secret is still removed below.
        const token = yield* secrets
          .get(row.secret_name)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not read the unlinked peer's token", { cause }).pipe(
                Effect.as(Option.none()),
              ),
            ),
          );
        yield* secrets.remove(row.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(token)) {
          endedThere = yield* revokeAtPeer(
            environmentId,
            row.urls_json,
            new TextDecoder().decode(token.value),
          );
        }
        yield* decodeUrls(row.urls_json).pipe(Effect.flatMap(releaseSshForwards), Effect.ignore);
      }
      return { removed: deleted.length > 0, endedThere };
    },
  );

  const resolve: PeerLinks["Service"]["resolve"] = Effect.fn("PeerLinks.resolve")(
    function* (environmentId) {
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const notLinked = new PeerLinkError({
        reason: "unknown_link",
        message: `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
      });
      let row = yield* readRow(environmentId);
      if (Option.isNone(row)) return yield* notLinked;
      let link = yield* toLink(row.value);
      let stored: Option.Option<Uint8Array> = Option.none();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
          return yield* new PeerLinkError({
            reason: "expired",
            message: `The link to ${link.label} expired. Link it again with a new pairing code from ${link.label}.`,
          });
        }
        stored = yield* secrets.get(row.value.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(stored)) break;
        const latest = yield* readRow(environmentId);
        // An unlink between the two reads removes the row before its secret.
        if (Option.isNone(latest)) return yield* notLinked;
        // A concurrent link renewal rotates the secret_name and removes the previous secret.
        if (latest.value.secret_name !== row.value.secret_name) {
          row = latest;
          link = yield* toLink(row.value);
          continue;
        }
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      if (Option.isNone(stored)) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      // The token goes only to an address that still answers as this peer,
      // so one that now answers as another machine never receives it. The
      // addresses race, so a silent one never delays one that answers.
      const answered =
        link.urls.length === 0
          ? Option.none()
          : yield* Effect.raceAll(
              link.urls.map((url) =>
                answersAs(url, environmentId).pipe(Effect.flatMap(Effect.fromOption)),
              ),
            ).pipe(Effect.option);
      if (Option.isNone(answered)) {
        return yield* new PeerLinkError({
          reason: "unreachable",
          message: `${link.label} did not answer at ${link.urls.join(", ")}.`,
        });
      }
      const { origin, peer } = answered.value;
      // A link made before the peer had to fence linked work, or a peer moved
      // back to such a version, would carry work past those limits.
      if (!linkLimitsHold(peer)) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${link.label} runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.`,
        });
      }
      return {
        link: yield* withLabel(link, peer.label),
        url: origin,
        token: new TextDecoder().decode(stored.value),
        capabilities: peer.capabilities,
      };
    },
  );

  const recordOutcome: PeerLinks["Service"]["recordOutcome"] = (environmentId, outcome) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        outcome.error === null
          ? sql`
              UPDATE peer_environment_links
              SET last_reached_at = ${DateTime.formatIso(now)}, last_error = NULL
              WHERE environment_id = ${environmentId}
            `
          : sql`
              UPDATE peer_environment_links SET last_error = ${outcome.error}
              WHERE environment_id = ${environmentId}
            `,
      ),
      Effect.asVoid,
      Effect.ignoreCause({ log: true }),
    );

  const recordExpiry: PeerLinks["Service"]["recordExpiry"] = (environmentId, expiresAt) =>
    sql`
      UPDATE peer_environment_links SET expires_at = ${DateTime.formatIso(expiresAt)}
      WHERE environment_id = ${environmentId} AND expires_at < ${DateTime.formatIso(expiresAt)}
    `.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));

  return PeerLinks.of({
    disabled,
    link,
    linkUnlessLinked,
    list,
    names,
    get,
    unlink,
    resolve,
    recordOutcome,
    recordExpiry,
  });
});

/** Links that reach `ssh://` addresses through `sshRoutes`. */
export const layerWith = <E, R>(sshRoutes: Layer.Layer<PeerSshRoutes.PeerSshRoutes, E, R>) =>
  Layer.effect(PeerLinks, make).pipe(Layer.provide(sshRoutes));

export const layer = layerWith(PeerSshRoutes.layer);

/** For one CLI command, whose SSH forwards never stop a server the running server owns. */
export const layerForCommand = layerWith(PeerSshRoutes.layerForCommand);
