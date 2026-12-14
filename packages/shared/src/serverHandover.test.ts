import { assert, describe, it } from "@effect/vitest";

import { canClaimHandover } from "./serverHandover.ts";

describe("canClaimHandover", () => {
  it.each([
    { serverVersion: "0.1.15", canClaim: true },
    { serverVersion: "0.1.16", canClaim: true },
    { serverVersion: "0.1.17", canClaim: false },
  ])(
    "a 0.1.16 server claims from a $serverVersion owner: $canClaim",
    ({ serverVersion, canClaim }) => {
      const offer = { pid: 1, ownerId: "owner", serverVersion };

      assert.equal(canClaimHandover(offer, "0.1.16"), canClaim);
    },
  );
});
