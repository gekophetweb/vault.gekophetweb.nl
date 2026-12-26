import { describe, expect, it } from "vitest";
import {
  decryptAnyRoster,
  encryptSignedRoster,
  generateKey,
  openSignKeys,
  openTeamKey,
  openUserKeys,
  type SignedRoster,
} from "@vault/core";
import { MemoryStorage, VaultAccount, type CheckSession } from "../src/index.js";
import { nextRoster } from "../src/roster-trust.js";
import { FakeServer } from "./fake-api.js";

// Security review 2026-12-25, ninth round, finding 13. B's device closed the team ("conflict": TeamSpace.fork) after A's removal
// of admin M took the place of M's last list, which B had trusted. A server that left the team out of one list, and then
// listed it as it was before the removal, got it open again on the key M has.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const M = "0190a0a0-0000-7000-8000-0000000000c3";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [M]: "m@example.com" };
const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

async function pass(member: CheckSession, admin: CheckSession) {
  expect(await member.submit(readOut(member, admin))).toBe(true);
  expect(await admin.submit(readOut(admin, member))).toBe(true);
}

/** As `replaced` in eighth-round-trust.test.ts, and what the team was like before the removal. */
async function closed(storage = new MemoryStorage()) {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, B, M]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  const open = (u: string) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(u), storage: u === B ? storage : new MemoryStorage(), userId: u, accountKey: keys[u]!, accountKeyVersion: 1, userKeys: server.user(u).keys });
  const [a, m, b] = [await open(A), await open(M), await open(B)];
  const teamId = await a.createTeam("Ops");
  for (const [d, id] of [[m, M], [b, B]] as const) {
    await a.invite(teamId, EMAIL[id]!);
    await d.acceptInvite((await d.invites())[0]!.id);
    await d.sync();
    const c = await a.confirm(teamId, id);
    await pass(await d.checkWithAdmin(teamId), c);
    await c.commit();
    await a.sync();
    await d.sync();
  }
  await a.setRole(teamId, M, "admin");
  for (const d of [a, m, b]) await d.sync();

  // M's modified app adds one more list; only B sees it.
  const t = server.team(teamId);
  const kept = t.rosters.length;
  const top = t.rosters.at(-1)!;
  const ref = { teamId, keyVersion: top.keyVersion };
  const dto = server.user(M).keys!;
  const oldKey = await openTeamKey(await openUserKeys(keys[M]!, dto), t.members.get(M)!.wrappedTeamKey!, ref, M);
  const current = (await decryptAnyRoster(oldKey, ref, top.rosterEnc)) as SignedRoster;
  const sign = await openSignKeys(keys[M]!, { signPublicKey: dto.signPublicKey!, signPrivateKeyEnc: dto.signPrivateKeyEnc! });
  const next = await nextRoster(current, current.body.members, { userId: M, keys: sign }, oldKey, ref);
  await server.client(M).setMemberRole(teamId, B, { role: "member", rosterEnc: await encryptSignedRoster(oldKey, ref, next), rosterSeq: next.body.seq, keyVersion: 1 });
  await b.sync();
  const before = { row: { ...t.members.get(B)! }, rosters: [...t.rosters], seq: t.rosterSeq, enc: t.rosterEnc, name: t.nameEnc };
  t.rosters = t.rosters.slice(0, kept);
  t.rosterSeq = kept;
  await a.remove(teamId, M);
  await b.sync();
  expect(b.team(teamId)).toBeUndefined();
  expect(b.teamsAwaitingCheck()).toMatchObject([{ id: teamId, trustState: "conflict", admin: A }]);

  /** The server lists the team to B as it was before the removal. */
  const showOld = () => {
    t.rosters = before.rosters;
    t.rosterSeq = before.seq;
    t.rosterEnc = before.enc;
    t.nameEnc = before.name;
    t.space.keyVersion = 1;
    t.members.set(B, { ...before.row });
  };
  return { t, b, teamId, showOld, reopen: () => (b.close(), open(B)) };
}

describe("a team closed at a replaced list (fork)", () => {
  it("stays closed when the server just goes back to the old lists", async () => {
    const { b, teamId, showOld } = await closed();
    showOld();
    await b.sync();
    await b.sync();
    expect(b.team(teamId)).toBeUndefined();
    expect(b.teamsAwaitingCheck()).toMatchObject([{ id: teamId, trustState: "conflict" }]);
  });

  it.each([
    ["in one run", false],
    ["with the app restarted while it was gone", true],
  ])("stays closed after the server left it out of one list, %s", async (_, restart) => {
    const w = await closed();
    let b = w.b;
    w.showOld();
    await b.sync();
    w.t.members.delete(B);
    await b.sync();
    if (restart) b = await w.reopen();
    w.showOld();
    await b.sync();
    expect(b.rejoinedTeams()).toEqual([w.teamId]);
    await b.acknowledgeTeam(w.teamId);
    await b.sync();
    expect(b.team(w.teamId)).toBeUndefined();
    expect(b.teamsAwaitingCheck()).toMatchObject([{ id: w.teamId, trustState: "conflict" }]);
  });
});
