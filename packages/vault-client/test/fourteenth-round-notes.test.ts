import { describe, expect, it, vi } from "vitest";
import {
  decryptAnyRoster, encryptSignedRoster, fromB64url, openSignKeys, openTeamKey, openUserKeys, rosterHash, rotateTeam, signRoster, type SignedRoster,
} from "@vault/core";
import type { VaultAccount } from "../src/index.js";
import { autoVouchNewDevices } from "./fake-api.js";
import { A, B, C, E, readOut, world } from "./team-world.js";

/*
 * Security audit 2026-12-28, fourteenth round, finding 6: B, an admin with a changed app, puts keys of their own in E's entry of
 * the member list. A's device has to know that B did, also when the server later leaves those lists out, or E gets the next
 * team key under B's keys when A removes B.
 */
vi.setConfig({ testTimeout: 120_000 });
type World = Awaited<ReturnType<typeof world>>;
type Evil = Awaited<ReturnType<World["evil"]>>;

/** A checks B's new key, and then removes them; the server only serves the newest list. */
async function checkAndRemove(w: World, a: VaultAccount, e: Evil) {
  const mine = await a.checkWithAdmin(w.id);
  expect(await mine.submit(readOut(mine, await w.sideOfB(A)))).toBe(true);
  await a.sync();
  expect(a.team(w.id)?.trustState).toBe("trusted");
  w.serve.from = w.t.rosterSeq!;
  const before = w.version();
  const error = await a.remove(w.id, B).then(() => null, (x: { code: string }) => x.code);
  for (let i = 0; i < 2; i++) await a.sync();
  const ref = { teamId: w.id, keyVersion: w.version() };
  // The version B made themself went to those keys anyway; one that A's device made mustn't.
  const leaked = w.version() > before && await openTeamKey(e.enc, w.t.members.get(E)!.wrappedTeamKey!, ref, E).then(() => true, () => false);
  return { error, leaked };
}

describe("keys an admin put in someone's entry, and the app was closed before the check", () => {
  const cases = [["before", true], ["in", true], ["after", true], ["before", false]] as const;
  it.each(cases)("%s that admin's hand-over (lists left out: %s): their removal stops", async (order, withhold) => {
    autoVouchNewDevices(true);
    const w = await world([A, B, E], [B, E]);
    const e = await w.evil(E);
    const put: Parameters<World["signAs"]>[1] = (ms) => ms.map((m) => (m.userId === E ? { ...m, ...e.entry } : m));
    if (order === "before") await w.signAs({ userId: B }, put);
    await w.handOver(order === "in" ? put : undefined);
    if (order === "after") await w.signAs({ userId: B }, put);
    await w.a.sync();
    expect(w.a.teamsAwaitingCheck()).toHaveLength(1);
    if (withhold) w.serve.from = w.t.rosterSeq!;
    w.a.close();
    await w.a.written();
    const a = await w.open(A, w.storage);
    await a.sync();
    expect(await checkAndRemove(w, a, e)).toEqual({ error: "reconfirm_needed", leaked: false });
  });
});

describe("keys an admin put in a list that takes the place of others", () => {
  /** C signs `lists` lists that A's device takes. B then removes C with `own` lists that take their place, and puts keys in E's entry. */
  async function replaced(lists: number, own: number, restart: boolean) {
    autoVouchNewDevices(true);
    const w = await world([A, B, E, C], [B, E, C]);
    const e = await w.evil(E);
    const { t, id, keys, server } = w;
    const signKeysOf = (u: string) => openSignKeys(keys[u]!, server.user(u).keys as { signPublicKey: string; signPrivateKeyEnc: string });
    for (let i = 0; i < lists; i++) {
      await w.signAs({ userId: C, sign: await signKeysOf(C) }, (ms) => ms);
      t.rosters.at(-1)!.by = C;
    }
    await w.a.sync();
    expect(w.a.team(id)!.trustState).toBe("trusted");
    const ref = { teamId: id, keyVersion: 1 };
    const k1 = await openTeamKey(await openUserKeys(keys[B]!, server.user(B).keys!), t.members.get(B)!.wrappedTeamKey!, ref, B);
    const before = (await decryptAnyRoster(k1, ref, t.rosters.at(-1 - lists)!.rosterEnc)) as SignedRoster;
    const members = before.body.members.filter((m) => m.userId !== C).map((m) => (m.userId === E ? { ...m, ...e.entry } : m));
    const { teamKey, body } = await rotateTeam({
      teamId: id, fromVersion: 1, fromKey: k1, name: "Ops", notes: { removals: [] }, items: [], folders: [],
      members: members.map((m) => ({ userId: m.userId, publicKey: fromB64url(m.publicKey) })),
    });
    t.rosters.splice(-lists);
    let last = before;
    for (let i = 0; i < own; i++) {
      last = await signRoster({ teamId: id, seq: last.body.seq + 1, keyVersion: 2, prevHash: await rosterHash(last), members, signer: B }, teamKey, await signKeysOf(B));
      t.rosters.push({ seq: last.body.seq, keyVersion: 2, rosterEnc: await encryptSignedRoster(teamKey, { teamId: id, keyVersion: 2 }, last), by: B });
    }
    t.rosterSeq = last.body.seq;
    t.rosterEnc = t.rosters.at(-1)!.rosterEnc;
    t.members.delete(C);
    for (const m of body.members) t.members.get(m.userId)!.wrappedTeamKey = m.wrappedTeamKey;
    t.space.rotate(2, {});
    t.nameEnc = body.nameEnc;
    t.notesEnc = body.notesEnc;
    t.keyLinks.set(2, body.keyLink);
    await w.a.sync();
    let a = w.a;
    if (restart) {
      a.close();
      await a.written();
      a = await w.open(A, w.storage);
      await a.sync();
    }
    return checkAndRemove(w, a, e);
  }

  it.each([
    ["one with the same number", 1, 1, false],
    ["one with the same number, after a restart", 1, 1, true],
    ["one and a later one", 1, 2, false],
    ["two of three", 3, 2, false],
  ] as const)("%s: their removal stops", async (_, lists, own, restart) => {
    expect(await replaced(lists, own, restart)).toEqual({ error: "reconfirm_needed", leaked: false });
  });
});
