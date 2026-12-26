import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
  type ServedPeer,
  sshHosts,
} from "./PeerLinks.testkit.ts";
import type * as PeerSshRoutes from "./PeerSshRoutes.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";

/** What B's probe saw: the calling client and the modes it may start work with. */
const Probe = Schema.Struct({ caller: Schema.String, modes: Schema.String });

const ProbeToolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Reports the calling client and the modes it may start work with.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("refuse", {
    description: "Always refuses.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
  Tool.make("modify", {
    description: "A write.",
    success: Schema.Boolean,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
    ],
  }),
);

const probeHandlers = McpToolAccess.toLayer(ProbeToolkit, {
  probe: McpToolAccess.reads(() =>
    McpInvocationContext.McpInvocationContext.pipe(
      Effect.map((scope) => {
        const modes = McpInvocationContext.clientModeCeiling(scope.client);
        return {
          caller: scope.client?.label ?? "none",
          modes: `${modes.runtimeMode}/${modes.interactionMode}`,
        };
      }),
    ),
  ),
  refuse: McpToolAccess.reads(() =>
    Effect.fail(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "No such thread." }),
    ),
  ),
  modify: McpToolAccess.writes(() => Effect.succeed(true), { linkedCallers: "allowed" }),
});

const serveB = (descriptor: ExecutionEnvironmentDescriptor) =>
  servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers).pipe(
      // A linked caller has no thread here, so a write never reads one.
      Layer.provide(
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadShell: () => Effect.die("a linked caller has no thread here"),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
      ),
    ),
  );

/** Environment A, which links to B. */
const makeA = (
  descriptor: ExecutionEnvironmentDescriptor,
  secrets?: typeof ServerSecretStore.layer,
  sshRoutes?: Layer.Layer<PeerSshRoutes.PeerSshRoutes>,
) =>
  layerLinkingEnvironment(descriptor, secrets, undefined, undefined, sshRoutes).pipe(
    Layer.build,
    Effect.map((context) => ({
      links: Context.get(context, PeerLinks.PeerLinks),
      peer: Context.get(context, PeerMcpClient.PeerMcpClient),
      sql: Context.get(context, SqlClient.SqlClient),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
      secrets: Context.get(context, ServerSecretStore.ServerSecretStore),
    })),
  );

/** Another links service on A's database and secrets, as `t3 environment link` builds its own. */
const linksBeside = (a: Effect.Success<ReturnType<typeof makeA>>) =>
  layerLinkingEnvironment(
    laptop,
    Layer.succeed(ServerSecretStore.ServerSecretStore, a.secrets),
    Layer.succeed(SqlClient.SqlClient, a.sql),
  ).pipe(
    Layer.build,
    Effect.map((context) => Context.get(context, PeerLinks.PeerLinks)),
  );

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const probe = (
  a: Effect.Success<ReturnType<typeof makeA>>,
  limits: PeerMcpClient.PeerCallLimits = { runtimeMode: "full-access", interactionMode: "default" },
  tool = "probe",
) =>
  a.peer.call({
    environmentId: box.environmentId,
    tool,
    arguments: {},
    limits,
    success: Probe,
  });

const linkedSessions = (b: ServedPeer) => b.linkedSessions;

/** What `token` gets from B's own MCP server when it calls B's write tool directly. */
const writeWith = (b: ServedPeer, token: string) =>
  Effect.gen(function* () {
    const post = (method: string, params: object, session = "") =>
      HttpClient.execute(
        HttpClientRequest.post(`${b.url}/mcp`).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${token}`,
            accept: "application/json, text/event-stream",
            ...(session === "" ? {} : { "mcp-session-id": session }),
          }),
          HttpClientRequest.setBody(
            HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
              "application/json",
            ),
          ),
        ),
      );
    const started = yield* post("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "retired-token-check", version: "1" },
    });
    if (started.status === 401) return "unauthorized";
    yield* started.text;
    const called = yield* post(
      "tools/call",
      { name: "modify", arguments: {} },
      started.headers["mcp-session-id"],
    );
    if (called.status === 401) return "unauthorized";
    const text = yield* called.text;
    const answer = JSON.parse(text.startsWith("{") ? text : text.split("data:").at(-1)!) as {
      readonly result?: { readonly isError?: boolean };
    };
    return answer.result !== undefined && answer.result.isError !== true ? "wrote" : "refused";
  }).pipe(Effect.orDie, Effect.provide(FetchHttpClient.layer));

/** Another environment on a socket of its own, answering as `descriptor`. */
const serveApart = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) => serveB(descriptor).pipe(Effect.provideContext(server))),
  );

it.effect("links with a pairing code, and the peer holds its agents to the limits they carry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);

      const refused = yield* a.links
        .link({ url: b.url, pairingCode: "not-a-code", access: "auto" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("pairing_rejected");
      expect(yield* linkedSessions(b)).toEqual([]);

      const pairing = yield* b.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      const linked = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });
      expect(linked).toMatchObject({
        environmentId: box.environmentId,
        label: "Box",
        urls: [b.url],
        access: "auto",
      });
      // B lists the link under A's name, where it can be revoked.
      expect((yield* linkedSessions(b)).map((session) => session.client.label)).toEqual([
        "T3 Code · Laptop",
      ]);
      expect(
        (yield* a.links.list).map(({ environmentId, status }) => [environmentId, status]),
      ).toEqual([[box.environmentId, "reachable"]]);

      // The caller's limits narrow the link's access; they never widen it.
      expect(
        yield* probe(a, { runtimeMode: "approval-required", interactionMode: "plan" }),
      ).toEqual({ caller: "T3 Code · Laptop", modes: "approval-required/plan" });
      expect(yield* probe(a)).toEqual({ caller: "T3 Code · Laptop", modes: "auto/default" });

      // A refusal keeps the peer's reason.
      const notFound = yield* probe(a, undefined, "refuse").pipe(Effect.flip);
      expect(notFound).toMatchObject({ code: "thread_not_found", message: "No such thread." });

      // Linking again ends the session it replaces on B.
      const again = yield* b.auth.issuePairingCredential({
        access: "read-only",
        purpose: "peer-link",
      });
      yield* a.links.link({ url: b.url, pairingCode: again.credential, access: "read-only" });
      expect(yield* linkedSessions(b)).toHaveLength(1);

      // Unlinking ends the session on B too, instead of leaving a live credential behind.
      expect(yield* a.links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: true });
      expect(yield* linkedSessions(b)).toEqual([]);

      // An address that now answers as another environment never receives the token.
      const other = yield* serveApart(descriptorOf("environment-other", "Other"));
      const relink = yield* b.auth.issuePairingCredential({ access: "auto", purpose: "peer-link" });
      yield* a.links.link({ url: b.url, pairingCode: relink.credential, access: "auto" });
      yield* a.sql`UPDATE peer_environment_links SET urls_json = ${JSON.stringify([other.url])}`;
      expect(yield* a.links.unlink(box.environmentId)).toEqual({
        removed: true,
        endedThere: false,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the peer names a linked environment by its current name after it is renamed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const renamable: { -readonly [K in keyof typeof laptop]: (typeof laptop)[K] } = { ...laptop };
      const a = yield* makeA(renamable);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        })).credential,
        access: "auto",
      });
      expect((yield* probe(a)).caller).toBe("T3 Code · Laptop");

      renamable.label = "Desk";
      expect((yield* probe(a)).caller).toBe("T3 Code · Desk");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A bare HTTP server on a socket of its own, answering with `handle`. */
const serveRaw = <E, R>(
  handle: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      Effect.gen(function* () {
        yield* HttpServer.serve(Effect.flatMap(HttpServerRequest.HttpServerRequest, handle)).pipe(
          Layer.build,
        );
        const address = (yield* HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        return `http://127.0.0.1:${address.port}`;
      }).pipe(Effect.provideContext(server)),
    ),
  );

it.effect("never follows a peer's redirect with the pairing code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const received = yield* Ref.make<ReadonlyArray<string>>([]);
      const elsewhere = yield* serveRaw((request) =>
        Ref.update(received, (seen) => [...seen, `${request.method} ${request.url}`]).pipe(
          Effect.as(HttpServerResponse.empty({ status: 404 })),
        ),
      );
      // Answers as B, then sends every linking request on to another address.
      const front = yield* serveRaw((request) =>
        request.url.startsWith("/.well-known/t3/environment")
          ? HttpClient.get(`${b.url}${request.url}`).pipe(
              Effect.flatMap((response) => response.text),
              Effect.map((body) =>
                HttpServerResponse.text(body, { contentType: "application/json" }),
              ),
              Effect.provide(FetchHttpClient.layer),
              Effect.orDie,
            )
          : Effect.succeed(
              HttpServerResponse.empty({
                status: 307,
                headers: { location: `${elsewhere}${request.url}` },
              }),
            ),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links
        .link({ url: front, pairingCode: pairing.credential, access: "auto" })
        .pipe(Effect.flip);
      expect(yield* Ref.get(received)).toEqual([]);
      expect(yield* a.links.list).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("never sends a link's token to an address that stops answering as that peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);
      expect((yield* Ref.get(b.bearers)).length).toBeGreaterThan(0);

      // The address now answers as another environment, as a reused LAN address would.
      yield* Ref.set(b.descriptor, descriptorOf("environment-impostor", "Impostor"));
      yield* Ref.set(b.bearers, []);
      const failed = yield* probe(a).pipe(Effect.flip);
      expect(failed.message).toContain("Box did not answer");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer asleep at every address as unreachable within one probe budget", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      // Another address of the same machine, asleep too.
      const wake = yield* Deferred.make<void>();
      const elsewhere = yield* serveRaw(() =>
        Deferred.await(wake).pipe(Effect.as(HttpServerResponse.empty({ status: 503 }))),
      );
      yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(Duration.seconds(3));
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** The served peer's address under a host name that is not this machine's own `localhost`. */
const byHostName = (peer: ServedPeer) => peer.url.replace("127.0.0.1", "localhost.");

const LOOPBACK = [{ address: "127.0.0.1", family: 4 }];

/** The served peer's address under another host name, which the test's resolver decides. */
const underName = (peer: ServedPeer, host: string) => peer.url.replace("127.0.0.1", host);

/** One more link, listed under `label`, to an environment whose only address is `url`. */
const linkAlso = (a: Effect.Success<ReturnType<typeof makeA>>, url: string, label: string) => a.sql`
  INSERT INTO peer_environment_links (
    environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
    last_reached_at, last_error, fenced
  )
  SELECT ${`environment-${label}`}, secret_name, ${label}, ${JSON.stringify([url])}, access,
    linked_at, expires_at, last_reached_at, last_error, fenced
  FROM peer_environment_links WHERE environment_id = ${box.environmentId}
`;

it.effect("reaches a peer saved under a host name while other peers' names do not resolve", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const slow = Array.from({ length: 8 }, (_, index) => `asleep-${index}.tailnet.ts.net`);
      const stalled = new Map<string, (addresses: typeof LOOPBACK) => void>();
      const allStalled = yield* Deferred.make<void>();
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 32,
          lookup: (host) =>
            slow.includes(host)
              ? new Promise((resolve) => {
                  stalled.set(host, resolve);
                  if (stalled.size === slow.length) Deferred.doneUnsafe(allStalled, Effect.void);
                })
              : Promise.resolve(LOOPBACK),
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* a.sql`
        UPDATE peer_environment_links SET urls_json = ${JSON.stringify([byHostName(b)])}
      `;
      // Eight more links, listed before Box, whose names the resolver does not answer.
      for (const [index, host] of slow.entries()) {
        yield* linkAlso(a, underName(b, host), `A sleeper ${index}`);
      }

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Deferred.await(allStalled);
      // A call goes through while all eight lookups are still held.
      expect((yield* probe(a)).caller).toContain("Laptop");
      // The resolver answers at last, with an address where another environment lives.
      for (const resolve of stalled.values()) resolve(LOOPBACK);
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual([
        ...slow.map(() => "unreachable"),
        "reachable",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reaches a peer by host name while unseen slow names are held and more names queue", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const aliases = Array.from({ length: 8 }, (_, index) => `box-${index}.tailnet.ts.net`);
      const lookedUp: Array<string> = [];
      const sleepers = ["asleep-a.tailnet.ts.net", "asleep-b.tailnet.ts.net"];
      const release: Array<(addresses: typeof LOOPBACK) => void> = [];
      const stalled = yield* Deferred.make<void>();
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 3,
          lookup: (host) => {
            lookedUp.push(host);
            if (!sleepers.includes(host)) return Promise.resolve(LOOPBACK);
            return new Promise((resolve) => {
              release.push(resolve);
              if (release.length === sleepers.length) Deferred.doneUnsafe(stalled, Effect.void);
            });
          },
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      // More names than may be looked up at once, all of them Box's. Its session uses the first.
      yield* a.sql`
        UPDATE peer_environment_links
        SET urls_json = ${JSON.stringify([byHostName(b), ...aliases.map((host) => underName(b, host))])}
      `;
      for (const [index, host] of sleepers.entries()) {
        yield* linkAlso(a, underName(b, host), `A sleeper ${index}`);
      }

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Deferred.await(stalled);
      // The sleepers hold two of the three slots; the calls to Box queue for the third.
      expect((yield* probe(a)).caller).toContain("Laptop");
      expect(lookedUp).toEqual(expect.arrayContaining([...aliases, "localhost."]));
      for (const resolve of release) resolve(LOOPBACK);
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual([
        "unreachable",
        "unreachable",
        "reachable",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer as reachable at another address while its first one sleeps", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const described = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      // Another address of the same machine that answers.
      const elsewhere = yield* serveRaw(() =>
        Effect.succeed(HttpServerResponse.text(described, { contentType: "application/json" })),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("resolves a link at its answering address without waiting out a sleeping first", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const described = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      const elsewhere = yield* serveRaw(() =>
        Effect.succeed(HttpServerResponse.text(described, { contentType: "application/json" })),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      const first = yield* a.links.resolve(box.environmentId).pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(Duration.seconds(3));
      expect((yield* Fiber.join(first)).url).toBe(elsewhere);

      // The clock no longer moves: a resolve that probes the sleeping address first never returns.
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(elsewhere);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the agent to link again once the peer revokes the link or it expires", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);

      const [session] = yield* linkedSessions(b);
      yield* b.auth.revokeSession(session!.sessionId);
      const revoked = yield* probe(a).pipe(Effect.flip);
      expect(revoked.code).toBe("capability_denied");
      expect(revoked.message).toContain("revoked there");

      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      // A link made with a peer that later answers without the fence, as
      // one made before the fence or a peer moved back to such a version.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
      yield* Ref.set(b.bearers, []);
      const unfenced = yield* probe(a).pipe(Effect.flip);
      expect(unfenced.code).toBe("capability_denied");
      expect(unfenced.message).toContain("cannot keep a linked agent's limits");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* Ref.set(b.descriptor, box);

      // A link stored before links were marked: its session there is not a
      // link's, so the peer would not fence its work even though it can.
      yield* a.sql`UPDATE peer_environment_links SET fenced = 0`;
      // Linking again is its only way back, as for an expired link.
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      const legacy = yield* probe(a).pipe(Effect.flip);
      expect(legacy.code).toBe("capability_denied");
      expect(legacy.message).toContain("Link it again");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      yield* probe(a);

      yield* TestClock.adjust(Duration.days(31));
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      expect(yield* a.links.names).toEqual([]);
      yield* Ref.set(b.bearers, []);
      const expired = yield* probe(a).pipe(Effect.flip);
      expect(expired.code).toBe("capability_denied");
      expect(expired.message).toContain("expired");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses to link itself, plain http off this machine and the tailnet, or a peer that cannot hold a linked agent to its limits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(
          descriptorOf("environment-box", "Box", { mcpModeLimitHeader: false }),
        );
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const older = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(older.reason).toBe("incompatible");
        // Nor one whose link's work could reach the user's own threads there.
        yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
        const unfenced = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(unfenced.reason).toBe("incompatible");

        // Plain http to a LAN address would carry the code and token in clear.
        const lan = yield* a.links
          .link({
            url: "http://192.168.1.20:3773",
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(lan.message).toContain("plain http");
        const lanAlternate = yield* a.links
          .link({
            url: b.url,
            alternateUrls: ["http://192.168.1.20:3773"],
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(lanAlternate.message).toContain("plain http");

        yield* Ref.set(b.descriptor, laptop);
        const self = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(self.reason).toBe("self");
        // Neither attempt spent the pairing code on a session.
        expect(yield* linkedSessions(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "linking a picked machine skips an address that answers as another, and never signs in there",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const impostor = yield* serveApart(descriptorOf("environment-impostor", "Impostor"));
        const b = yield* serveB(box);
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const linked = yield* a.links.link({
          url: impostor.url,
          alternateUrls: [b.url],
          pairingCode: pairing.credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        });
        expect(linked).toMatchObject({ environmentId: box.environmentId, urls: [b.url] });
        // A picked machine is never linked at this machine's own loopback.
        const own = yield* a.links
          .link({
            url: b.url.replace("127.0.0.1", "localhost"),
            pairingCode: pairing.credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
          })
          .pipe(Effect.flip);
        expect(own.message).toContain("is this machine");
        yield* probe(a);
        expect(yield* linkedSessions(impostor)).toEqual([]);
        expect(yield* Ref.get(impostor.bearers)).toEqual([]);
        expect((yield* linkedSessions(b)).length).toBe(1);

        // An address alone that answers as the linked box never takes over its link.
        yield* Ref.set(impostor.descriptor, box);
        const second = yield* impostor.auth.issuePairingCredential();
        const taken = yield* a.links
          .link({ url: impostor.url, pairingCode: second.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(taken.message).toContain("already linked");
        expect(yield* linkedSessions(impostor)).toEqual([]);
        expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))?.urls).toEqual([b.url]);
        // The address the link already has still renews it.
        const renewal = yield* b.auth.issuePairingCredential();
        expect(
          yield* a.links.link({ url: b.url, pairingCode: renewal.credential, access: "auto" }),
        ).toMatchObject({ urls: [b.url] });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Links A to B over `route` at `access`, as linking again from Settings does. */
const linkOver = (
  route: "http" | "ssh",
  a: Effect.Success<ReturnType<typeof makeA>>,
  b: ServedPeer,
  access: "full-access" | "read-only",
) => (route === "ssh" ? a.links.link({ url: "ssh://box", access }) : linkTo(a.links, b, access));

it.effect.each(["http", "ssh"] as const)(
  "ends the previous session when a link is renewed with less access, then unlink ends the new one (%s)",
  (route) =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const a = yield* makeA(laptop, undefined, sshHosts({ box: b }));
        yield* linkOver(route, a, b, "full-access");
        const fullAccess = (yield* a.links.resolve(box.environmentId)).token;
        expect(yield* writeWith(b, fullAccess)).toBe("wrote");

        yield* linkOver(route, a, b, "read-only");
        const readOnly = (yield* a.links.resolve(box.environmentId)).token;

        expect(yield* writeWith(b, fullAccess)).toBe("unauthorized");
        expect(yield* writeWith(b, readOnly)).toBe("refused");
        expect(yield* a.links.unlink(box.environmentId)).toEqual({
          removed: true,
          endedThere: true,
        });
        expect(yield* writeWith(b, readOnly)).toBe("unauthorized");
        expect(yield* writeWith(b, fullAccess)).toBe("unauthorized");
        expect(yield* linkedSessions(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["http", "ssh"] as const)(
  "keeps a link unchanged when its peer cannot end the previous session (%s)",
  (route) =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const a = yield* makeA(laptop, undefined, sshHosts({ box: b }));
        yield* linkOver(route, a, b, "full-access");
        const fullAccess = (yield* a.links.resolve(box.environmentId)).token;
        yield* Ref.set(b.revocationsFail, true);

        const refused = yield* linkOver(route, a, b, "read-only").pipe(Effect.flip);

        expect(refused).toMatchObject({ reason: "unreachable" });
        expect(yield* a.links.get(box.environmentId)).toMatchObject(
          Option.some({ access: "full-access" }),
        );
        expect((yield* a.links.resolve(box.environmentId)).token).toBe(fullAccess);
        expect(yield* writeWith(b, fullAccess)).toBe("wrote");
        yield* Ref.set(b.revocationsFail, false);
        yield* linkOver(route, a, b, "read-only");
        expect(yield* writeWith(b, fullAccess)).toBe("unauthorized");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("renewals from two clients at once leave one session there, the saved one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      yield* linkTo(a.links, b, "full-access");

      yield* Effect.all([linkTo(a.links, b, "full-access"), linkTo(a.links, b, "read-only")], {
        concurrency: "unbounded",
      });

      const saved = (yield* a.links.resolve(box.environmentId)).token;
      expect(yield* linkedSessions(b)).toHaveLength(1);
      expect(yield* writeWith(b, saved)).not.toBe("unauthorized");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("renewals from two processes at once leave one session there, the saved one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const cli = yield* linksBeside(a);
      yield* linkTo(a.links, b, "full-access");

      const renewals = yield* Effect.forEach(
        [linkTo(a.links, b, "full-access"), linkTo(cli, b, "read-only")],
        Effect.exit,
        { concurrency: "unbounded" },
      );

      expect(renewals.some(Exit.isSuccess)).toBe(true);
      const saved = (yield* a.links.resolve(box.environmentId)).token;
      expect(yield* linkedSessions(b)).toHaveLength(1);
      expect(yield* writeWith(b, saved)).not.toBe("unauthorized");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** This machine's secret store, which fails to save while `failing` is set, as on a full disk. */
const secretsFailingWhile = (failing: Ref.Ref<boolean>) =>
  Layer.effect(
    ServerSecretStore.ServerSecretStore,
    Effect.map(ServerSecretStore.make, (store) =>
      ServerSecretStore.ServerSecretStore.of({
        ...store,
        set: (name, value) =>
          Effect.flatMap(Ref.get(failing), (fail) =>
            fail
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({ resource: name, cause: null }),
                )
              : store.set(name, value),
          ),
      }),
    ),
  );

/** This machine's secret store, whose second save waits for `release` after signalling `saving`. */
const secretsHeldWhileSaving = (
  saving: Deferred.Deferred<void>,
  release: Deferred.Deferred<void>,
) =>
  Layer.effect(
    ServerSecretStore.ServerSecretStore,
    Effect.map(ServerSecretStore.make, (store) => {
      let saves = 0;
      return ServerSecretStore.ServerSecretStore.of({
        ...store,
        set: (name, value) =>
          Effect.suspend(() =>
            (saves += 1) === 2
              ? Deferred.succeed(saving, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(store.set(name, value)),
                )
              : store.set(name, value),
          ),
      });
    }),
  );

it.effect("ends the new session when a renewal cannot save its token", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const failing = yield* Ref.make(false);
      const a = yield* makeA(laptop, secretsFailingWhile(failing));
      yield* linkTo(a.links, b, "full-access");
      yield* Ref.set(failing, true);

      yield* linkTo(a.links, b, "read-only").pipe(Effect.flip);

      expect(yield* linkedSessions(b)).toEqual([]);
      yield* Ref.set(failing, false);
      yield* linkTo(a.links, b, "read-only");
      expect(yield* linkedSessions(b)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("finishes a renewal whose caller goes away while it saves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const saving = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const a = yield* makeA(laptop, secretsHeldWhileSaving(saving, release));
      yield* linkTo(a.links, b, "full-access");
      const fullAccess = (yield* a.links.resolve(box.environmentId)).token;
      const renewal = yield* linkTo(a.links, b, "read-only").pipe(Effect.forkChild);

      yield* Deferred.await(saving);
      const interrupting = yield* Fiber.interrupt(renewal).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(interrupting);

      expect(yield* a.links.get(box.environmentId)).toMatchObject(
        Option.some({ access: "read-only" }),
      );
      expect(yield* linkedSessions(b)).toHaveLength(1);
      expect(yield* writeWith(b, fullAccess)).toBe("unauthorized");
      expect(yield* writeWith(b, (yield* a.links.resolve(box.environmentId)).token)).toBe(
        "refused",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("ends a moved link's previous session only at the addresses it had", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const moved = yield* serveApart(box);
      const a = yield* makeA(laptop);
      yield* linkTo(a.links, b, "full-access");
      const fullAccess = (yield* a.links.resolve(box.environmentId)).token;
      const moveTo = (access: "read-only") =>
        moved.auth.issuePairingCredential().pipe(
          Effect.flatMap((pairing) =>
            a.links.link({
              url: moved.url,
              pairingCode: pairing.credential,
              access,
              expectedEnvironmentId: box.environmentId,
            }),
          ),
        );
      yield* Ref.set(b.revocationsFail, true);

      const refused = yield* moveTo("read-only").pipe(Effect.flip);

      expect(refused).toMatchObject({ reason: "unreachable" });
      expect(yield* a.links.get(box.environmentId)).toMatchObject(
        Option.some({ urls: [b.url], access: "full-access" }),
      );
      expect(yield* writeWith(b, fullAccess)).toBe("wrote");
      expect(yield* linkedSessions(moved)).toEqual([]);
      yield* Ref.set(b.revocationsFail, false);
      expect(yield* moveTo("read-only")).toMatchObject({ urls: [moved.url] });
      expect(yield* writeWith(b, fullAccess)).toBe("unauthorized");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("links over SSH with a pairing code issued there, and closes the forward on unlink", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const closed = yield* Ref.make<ReadonlyArray<string>>([]);
      const a = yield* makeA(laptop, undefined, sshHosts({ box: b }, { closed }));

      const linked = yield* a.links.link({ url: "SSH://box/", access: "auto" });

      expect(linked).toMatchObject({ environmentId: box.environmentId, urls: ["ssh://box"] });
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
      expect(yield* probe(a)).toEqual({ caller: "T3 Code · Laptop", modes: "auto/default" });
      expect(yield* a.links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: true });
      expect(yield* Ref.get(closed)).toEqual(["box"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a linked SSH host's forward when another spelling of it is refused", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const closed = yield* Ref.make<ReadonlyArray<string>>([]);
      const a = yield* makeA(
        laptop,
        undefined,
        sshHosts({ box: b, "me@box:22": b }, { closed, connections: { "me@box:22": "box" } }),
      );
      yield* a.links.link({ url: "ssh://box", access: "auto" });

      const refused = yield* a.links
        .link({ url: "ssh://me@box:22", access: "auto" })
        .pipe(Effect.flip);

      expect(refused.reason).toBe("pairing_rejected");
      expect(yield* Ref.get(closed)).toEqual([]);
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("closes the forward of an SSH link that fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const closed = yield* Ref.make<ReadonlyArray<string>>([]);
      const a = yield* makeA(laptop, undefined, sshHosts({ box: b }, { closed }));

      yield* a.links
        .link({ url: "ssh://box", access: "auto", expectedEnvironmentId: laptop.environmentId })
        .pipe(Effect.flip);

      expect(yield* Ref.get(closed)).toEqual(["box"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("links over SSH to the picked machine although its forward is on this machine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const forwardTo = (peer: ServedPeer) => peer.url.replace("127.0.0.1", "localhost");
      const a = yield* makeA(laptop, undefined, sshHosts({ box: b }, { forwardTo }));

      const linked = yield* a.links.link({
        url: "ssh://box",
        access: "auto",
        expectedEnvironmentId: box.environmentId,
      });

      expect(linked.urls).toEqual(["ssh://box"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "links a machine serving HTTP through its saved SSH routes, in order, without a code",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const a = yield* makeA(
          laptop,
          undefined,
          sshHosts({ "jesse@compute-agent": b, "jesse@compute-agent-ts": b }),
        );

        const linked = yield* a.links.link({
          url: "ssh://jesse@compute-agent",
          alternateUrls: ["ssh://jesse@compute-agent-ts"],
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        });

        expect(linked).toMatchObject({
          environmentId: box.environmentId,
          urls: ["ssh://jesse@compute-agent", "ssh://jesse@compute-agent-ts"],
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("links at its first address while an SSH alternate is offline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop, undefined, sshHosts({}));
      const pairing = yield* b.auth.issuePairingCredential();

      const linked = yield* a.links.link({
        url: b.url,
        alternateUrls: ["ssh://offline"],
        pairingCode: pairing.credential,
        access: "auto",
      });

      expect(linked.urls).toEqual([b.url, "ssh://offline"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("needs a pairing code to link at an http or https address", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);

      const refused = yield* a.links.link({ url: b.url, access: "auto" }).pipe(Effect.flip);

      expect(refused.reason).toBe("pairing_rejected");
      expect(yield* linkedSessions(b)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
