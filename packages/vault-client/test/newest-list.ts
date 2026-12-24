import { decryptAnyRoster, openTeamKey, openUserKeys, rosterHash, type SignedRoster } from "@vault/core";
import type { FakeServer } from "./fake-api.js";

/**
 * The newest list of a signed team as an admin's code for a member is tied to it (`SafetyParty.list`), opened with what the
 * server holds for `userId`, whose account key is `accountKey`.
 */
export async function newestList(server: FakeServer, teamId: string, userId: string, accountKey: Uint8Array) {
  const t = server.team(teamId);
  const r = t.rosters.at(-1)!;
  const ref = { teamId, keyVersion: r.keyVersion };
  const key = await openTeamKey(await openUserKeys(accountKey, server.user(userId).keys!), t.members.get(userId)!.wrappedTeamKey!, ref, userId);
  return { teamId, seq: r.seq, hash: await rosterHash((await decryptAnyRoster(key, ref, r.rosterEnc)) as SignedRoster) };
}
