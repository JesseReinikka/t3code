import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  sshPeerAddress,
  sshPeerDestination,
  sshTargetDestination,
} from "@t3tools/contracts/peerLink";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import { commandLauncherId, serverLauncherId, sshTarget } from "./PeerSshRoutes.ts";

it.each([
  ["box", { alias: "box", hostname: "box", username: null, port: null }],
  ["deploy@box", { alias: "box", hostname: "box", username: "deploy", port: null }],
  [
    "deploy@box.ts.net:2222",
    { alias: "box.ts.net", hostname: "box.ts.net", username: "deploy", port: 2222 },
  ],
  ["[fe80::1]:2222", { alias: "fe80::1", hostname: "fe80::1", username: null, port: 2222 }],
  ["fe80::1", { alias: "fe80::1", hostname: "fe80::1", username: null, port: null }],
])("splits %s into the SSH user, host and port", (destination, target) => {
  expect(sshTarget(destination)).toEqual(target);
});

it.each([
  { alias: "compute-agent", hostname: "192.168.1.20", username: "jesse", port: null },
  { alias: "compute-agent-ts", hostname: "100.64.0.7", username: null, port: 2222 },
  { alias: "", hostname: "fe80::1", username: "jesse", port: 2222 },
])("reaches the saved desktop route $alias at its alias, user and port", (route) => {
  const { alias, hostname, ...pinned } = route;
  const address = sshPeerAddress(sshTargetDestination(route));
  expect(sshTarget(sshPeerDestination(address) ?? address)).toEqual({
    alias: alias || hostname,
    hostname: alias || hostname,
    ...pinned,
  });
});

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** The launcher ID one run of a server on `baseDir` gives the servers its links start. */
const serverRunLauncherId = (baseDir: string) =>
  Effect.flatten(serverLauncherId).pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );

const commandRunLauncherId = Effect.flatten(commandLauncherId);

it.effect("keeps a server's launcher ID across restarts, one per data folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peer-launcher-" });
    const otherHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peer-launcher-" });

    const first = yield* serverRunLauncherId(home);

    expect(first).toMatch(/^[0-9a-f]{32}$/u);
    expect(yield* serverRunLauncherId(home)).toBe(first);
    expect(yield* serverRunLauncherId(otherHome)).not.toBe(first);
  }).pipe(Effect.provide(platform)),
);

it.effect("gives each CLI command a launcher ID of its own, never the server's", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peer-launcher-" });
    const server = yield* serverRunLauncherId(home);

    const command = yield* commandRunLauncherId;

    expect(command).toMatch(/^[0-9a-f]{32}$/u);
    expect(command).not.toBe(server);
    expect(yield* commandRunLauncherId).not.toBe(command);
  }).pipe(Effect.provide(platform)),
);
