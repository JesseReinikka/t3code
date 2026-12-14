import * as Schema from "effect/Schema";

import { compareSemverVersions } from "./semver.ts";

/**
 * A replaceable server (one an SSH launch started) writes this into its state directory once it
 * owns the T3 home, and hands the home over to a server start that claims it.
 */
export const SERVER_HANDOVER_FILE = "server-handover.json";

export const ServerHandoverOffer = Schema.Struct({
  pid: Schema.Int,
  ownerId: Schema.String,
  serverVersion: Schema.String,
});
export type ServerHandoverOffer = typeof ServerHandoverOffer.Type;

/** An older server would run below the database migrations of the newer one it replaced. */
export const canClaimHandover = (offer: ServerHandoverOffer, ownVersion: string): boolean =>
  compareSemverVersions(offer.serverVersion, ownVersion) <= 0;

/** Held by a server start to ask exactly this owner to hand the home over. It holds no data. */
export const serverHandoverClaimFile = (ownerId: string) => `server-claim-${ownerId}.sqlite`;
