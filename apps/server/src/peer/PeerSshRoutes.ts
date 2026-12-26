import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as NetService from "@t3tools/shared/Net";
import * as SshAuth from "@t3tools/ssh/auth";
import { resolveSshConnectionKey } from "@t3tools/ssh/command";
import { readOrCreateLauncherId } from "@t3tools/ssh/launcherId";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as HttpClient from "effect/http/HttpClient";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import { ServerConfig } from "../config.ts";

/** A pairing code issued by the T3 Code server on an SSH host, and the forward it came through. */
export interface SshPairing {
  readonly origin: string;
  readonly pairingCode: string;
}

/**
 * The SSH hosts links reach, by SSH alias or `user@host`. A forward starts or
 * reuses T3 Code on the host, as desktop SSH environments do, and stays open
 * while this process runs. A server it started there stops when it closes the
 * forward or exits. Sign-in uses this machine's SSH keys or agent only.
 */
export class PeerSshRoutes extends Context.Service<
  PeerSshRoutes,
  {
    /**
     * The local origin forwarded to the T3 Code server at `destination`. A caller
     * that stops waiting leaves a slow start to finish for the next one.
     */
    readonly forward: (destination: string) => Effect.Effect<string, PeerLinkError>;
    /** A pairing code from the T3 Code server at `destination`, forwarding to it first. */
    readonly issuePairingCode: (destination: string) => Effect.Effect<SshPairing, PeerLinkError>;
    /** The SSH connection `destination` reaches. Every spelling of one host gives the same value. */
    readonly connectionOf: (destination: string) => Effect.Effect<string, PeerLinkError>;
    /**
     * Closes the forward to `destination`'s connection, and stops the server there when a forward
     * started it, whichever spelling opened it.
     */
    readonly close: (destination: string) => Effect.Effect<void>;
  }
>()("t3/peer/PeerSshRoutes") {}

/** `[user@]host[:port]` or `[user@][host]:port`, split as desktop SSH environments split it. */
export const sshTarget = (destination: string): DesktopSshEnvironmentTarget => {
  const at = destination.lastIndexOf("@");
  const address = destination.slice(at + 1);
  const [, bracketedHost, plainHost, port] =
    /^(?:\[([^\]]+)\]|([^:[\]]+))(?::(\d+))?$/u.exec(address) ?? [];
  const host = bracketedHost ?? plainHost ?? address;
  return {
    alias: host,
    hostname: host,
    username: at > 0 ? destination.slice(0, at) : null,
    port: port === undefined ? null : Number(port),
  };
};

const unreachableOverSsh = (destination: string, reason: string) =>
  new PeerLinkError({
    reason: "unreachable",
    message: `${destination} could not be reached over SSH: ${reason}`,
  });

const make = Effect.gen(function* () {
  const manager = yield* SshTunnel.SshEnvironmentManager;
  const scope = yield* Effect.scope;
  const sshServices = yield* Effect.context<
    | ChildProcessSpawner.ChildProcessSpawner
    | Digest.Digest
    | SecureRandom.SecureRandom
    | FileSystem.FileSystem
    | Path.Path
    | HttpClient.HttpClient
    | NetService.NetService
    | SshAuth.SshPasswordPrompt
  >();

  const open = (destination: string, issuePairingToken: boolean) =>
    manager.ensureEnvironment(sshTarget(destination), { issuePairingToken }).pipe(
      Effect.provide(sshServices),
      Effect.mapError((error) => unreachableOverSsh(destination, error.message)),
    );

  return PeerSshRoutes.of({
    forward: Effect.fn("PeerSshRoutes.forward")(function* (destination) {
      const opening = yield* open(destination, false).pipe(Effect.forkIn(scope));
      return (yield* Fiber.join(opening)).httpBaseUrl;
    }),
    issuePairingCode: Effect.fn("PeerSshRoutes.issuePairingCode")(function* (destination) {
      const forwarded = yield* open(destination, true);
      if (forwarded.pairingToken === null) {
        return yield* unreachableOverSsh(destination, "it issued no pairing code.");
      }
      return { origin: forwarded.httpBaseUrl, pairingCode: forwarded.pairingToken };
    }),
    connectionOf: Effect.fn("PeerSshRoutes.connectionOf")(function* (destination) {
      return yield* resolveSshConnectionKey(sshTarget(destination)).pipe(
        Effect.provide(sshServices),
        Effect.mapError((error) => unreachableOverSsh(destination, error.message)),
      );
    }),
    close: Effect.fn("PeerSshRoutes.close")(function* (destination) {
      yield* manager.disconnectEnvironment(sshTarget(destination)).pipe(
        Effect.provide(sshServices),
        Effect.catch((cause) =>
          Effect.logWarning("Could not close an unlinked SSH forward", { destination, cause }),
        ),
      );
    }),
  });
});

// Remote servers record the launcher ID as their owner: only its owner stops a server.
const layerWithLauncherId = <E, R>(launcherId: Effect.Effect<Effect.Effect<string | null>, E, R>) =>
  Layer.effect(PeerSshRoutes, make).pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.map(launcherId, (resolveLauncherId) =>
          SshTunnel.SshEnvironmentManager.layer({
            resolveCliRunner: Effect.succeed({ archiveVersion: packageJson.version }),
            resolveLauncherId,
          }),
        ),
      ),
    ),
    Layer.provide(Layer.mergeAll(NetService.layer, SshAuth.SshPasswordPrompt.disabledLayer)),
  );

/**
 * The running server's launcher ID: one per data folder, so after a crash the next run owns
 * the servers its links started, and another data folder never does.
 */
export const serverLauncherId = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig;
  const path = yield* Path.Path;
  const services = yield* Effect.context<FileSystem.FileSystem | SecureRandom.SecureRandom>();
  return yield* Effect.cached(
    // Not the desktop's own `ssh-launcher-id`: an unlink must not stop a server it uses.
    readOrCreateLauncherId(path.join(stateDir, "peer-ssh-launcher-id")).pipe(
      Effect.provide(services),
    ),
  );
});

/** One CLI command's launcher ID, its own, so its exit never stops a server the running server owns. */
export const commandLauncherId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.randomBytes(16)),
  Effect.orDie,
  Effect.map((bytes) => Effect.succeed(Hex.encode(bytes))),
);

export const layer = layerWithLauncherId(serverLauncherId);

/** For one CLI command; see `commandLauncherId`. */
export const layerForCommand = layerWithLauncherId(commandLauncherId);
