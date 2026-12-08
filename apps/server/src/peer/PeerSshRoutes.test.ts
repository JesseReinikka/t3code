import { expect, it } from "@effect/vitest";

import { sshTarget } from "./PeerSshRoutes.ts";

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
