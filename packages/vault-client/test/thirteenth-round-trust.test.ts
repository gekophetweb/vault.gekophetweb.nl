import { describe, expect, it } from "vitest";
import { generateKey, newItemPayload, toB64url } from "@vault/core";
import { MemoryStorage, RECONFIRM_NEEDED, VaultAccount, teamWarnings, type CachedTeams } from "../src/index.js";
import { SpaceListSync, spaceListCrypto } from "../src/space-list-sync.js";
import { noteKeys, type KeyNotes } from "../src/roster-trust.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";
import { A, B, C, E, EMAIL, readOut, world } from "./team-world.js";

/* Security audit 2026-12-28, thirteenth round: findings 4, 5, 23 and 24. */

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A admin, B and C members, all checked; and what the server needs to go back to an earlier moment. */
async function team3() {
  autoVouchNewDevices(false);
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  const acct: Record<string, VaultAccount> = {};
  const open = (u: string, storage = new MemoryStorage()) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(u), storage, userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys });
  for (const u of [A, B, C]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
    acct[u] = await open(u);
  }
  const a = acct[A]!;
  const id = await a.createTeam("Ops");
  for (const u of [B, C]) {
    const m = acct[u]!;
    await a.invite(id, EMAIL[u]!);
    await m.acceptInvite((await m.invites()).find((i) => i.teamId === id)!.id);
    const check = await a.confirm(id, u);
    const mine = await m.checkWithAdmin(id);
    expect(await mine.submit(readOut(mine, check))).toBe(true);
    expect(await check.submit(readOut(check, mine))).toBe(true);
    await check.commit();
    await a.sync();
    await m.sync();
  }
  const t = server.team(id);
  const snap = (u: string) => ({
    spaceList: clone(server.user(u).spaceList), wrapped: t.members.get(u)!.wrappedTeamKey, role: t.members.get(u)!.role, keyVersion: t.space.keyVersion,
    rosters: clone(t.rosters), rosterSeq: t.rosterSeq, rosterEnc: t.rosterEnc, rows: t.space.backup(), nameEnc: t.nameEnc,
  });
  const replay = (u: string, s: ReturnType<typeof snap>) => {
    server.user(u).spaceList = clone(s.spaceList);
    t.members.set(u, { role: s.role, status: "confirmed", wrappedTeamKey: s.wrapped });
    t.space.keyVersion = s.keyVersion;
    t.space.restore(s.rows);
    t.rosters = clone(s.rosters);
    t.rosterSeq = s.rosterSeq;
    t.rosterEnc = s.rosterEnc;
    t.nameEnc = s.nameEnc;
  };
  /** The key versions this account's devices wrote under when `x` tries to save in the team. */
  const tryWrite = async (x: VaultAccount) => {
    const from = t.space.writeSpaces.length;
    await x.team(id)?.vault.saveItem(null, newItemPayload({ name: "Secret" }), null).catch(() => undefined);
    await x.sync();
    return t.space.writeSpaces.slice(from).filter((w) => w.call !== "sync").map((w) => w.keyVersion);
  };
  return { server, keys, open, acct, a, id, t, snap, replay, tryWrite };
}

describe("a new device that was told the account has nothing (findings 4 and 5)", () => {
  it.each([
    ["member", C, "before"],
    ["member", C, "after"],
    ["admin", A, "before"],
    ["admin", A, "after"],
  ] as const)("a %s's, given an invite naming the account's own team %s its first sync, opens nothing on an older list", async (_, user, when) => {
    const w = await team3();
    const before = w.snap(user);
    await w.a.remove(w.id, B); // B keeps the key of version 1
    await w.acct[C]!.sync();
    await w.a.sync();
    w.server.user(user).spaceList = null;
    w.t.members.delete(user);
    const fresh = await w.open(user);
    const accept = async () => {
      w.server.invites.push({ id: "0190a0a0-0000-7000-8000-00000000eeee", teamId: w.id, email: EMAIL[user]!, expiresAt: new Date(Date.UTC(2027, 1, 1)).toISOString() });
      await fresh.acceptInvite((await fresh.invites())[0]!.id);
    };
    if (when === "before") await accept();
    await fresh.sync();
    if (when === "after") await accept();
    w.replay(user, before);
    for (let i = 0; i < 2; i++) await fresh.sync();
    expect(fresh.deviceUnvouched()).toBe(true);
    expect(fresh.team(w.id)).toBeUndefined();
    expect(await w.tryWrite(fresh)).toEqual([]);
  });

  it("control: the account's real first device stays trusted when it accepts an invite and is confirmed", async () => {
    const w = await team3();
    await w.acct[C]!.sync();
    expect(w.acct[C]!.deviceUnvouched()).toBe(false);
    expect(w.acct[C]!.team(w.id)).toBeDefined();
  });

  /** C's new phone was told it is the first device, by an app from before that was noted. */
  async function fooledByOldApp() {
    const w = await team3();
    const before = w.snap(C);
    await w.a.remove(w.id, B);
    await w.acct[C]!.sync();
    const storage = new MemoryStorage();
    const phone = await w.open(C, storage);
    w.server.user(C).spaceList = null;
    const membership = w.t.members.get(C)!;
    membership.suspended = true;
    await phone.sync();
    phone.close();
    const cached = storage.teamsSnapshot(C)! as CachedTeams & { spaceListVouchNoted?: true };
    delete cached.spaceListSelfVouchedAt;
    delete cached.spaceListVouchNoted;
    await storage.saveTeams(C, cached);
    membership.suspended = false;
    return { ...w, before, storage };
  }

  it("asks after all once its app is updated, when a list from before then names a team it doesn't have", async () => {
    const w = await fooledByOldApp();
    const phone = await w.open(C, w.storage);
    w.replay(C, w.before);
    for (let i = 0; i < 3; i++) await phone.sync();
    expect(phone.deviceUnvouched()).toBe(true);
    expect(phone.team(w.id)).toBeUndefined();
    expect(await w.tryWrite(phone)).toEqual([]);
  });

  it("also when the updated app was closed and opened again first", async () => {
    const w = await fooledByOldApp();
    (await w.open(C, w.storage)).close();
    const once = await w.open(C, w.storage);
    w.server.user(C).spaceList = null;
    w.t.members.get(C)!.suspended = true;
    await once.sync();
    once.close();
    w.t.members.get(C)!.suspended = false;
    const phone = await w.open(C, w.storage);
    w.replay(C, w.before);
    for (let i = 0; i < 3; i++) await phone.sync();
    expect(phone.deviceUnvouched()).toBe(true);
    expect(phone.team(w.id)).toBeUndefined();
  });

  it("a device in use for long goes on as it was after the update, with no question", async () => {
    const w = await team3();
    const storage = new MemoryStorage();
    const c2 = await w.open(C, storage);
    await c2.sync();
    await w.acct[C]!.sync();
    await c2.sync();
    expect(c2.team(w.id)).toBeDefined();
    c2.close();
    const cached = storage.teamsSnapshot(C)! as CachedTeams & { spaceListVouchNoted?: true };
    delete cached.spaceListVouchNoted;
    await storage.saveTeams(C, cached);
    const later = await w.open(C, storage);
    for (let i = 0; i < 2; i++) await later.sync();
    expect(later.deviceUnvouched()).toBe(false);
    expect(later.team(w.id)).toBeDefined();
    // What another device adds from now on is taken as ever.
    const team2 = await w.acct[C]!.createTeam("New");
    await later.sync();
    expect(later.deviceUnvouched()).toBe(false);
    expect(later.team(team2)).toBeDefined();
  });

  it("an answer from an app that can't tell whether it was fooled itself doesn't count, one from an updated app does", async () => {
    const key = generateKey();
    const crypto = spaceListCrypto(key, C);
    const at = () => new Date("2026-12-28T12:00:00.000Z");
    const make = () => new SpaceListSync(spaceListCrypto(key, C), async () => {}, at);
    const local = { known: [], dropped: [], personal: new Set<string>() };
    const dto = async (opaque: Record<string, unknown>, version: number) => ({ enc: await crypto.encrypt({ version, entries: {}, opaque }), revision: version });
    const fresh = make();
    await fresh.receive(await dto({}, 1), local, { witnessedAll: false });
    const nonce = fresh.cacheFields().spaceListChallenge!;
    const question = { [`device-check:${nonce}`]: { c: 1, at: at().toISOString() } };
    const old = { [`device-ack:${nonce}`]: { a: 1, at: at().toISOString() } };
    await fresh.receive(await dto({ ...question, ...old }, 5), local, { witnessedAll: false });
    expect(fresh.unvouched()).toBe(true);
    // A device that is vouched for answers on top of the old answer, and that one wins every merge.
    const other = make();
    other.vouchSelf();
    await other.receive(await dto({ ...question, ...old }, 5), local, { witnessedAll: false });
    const answered = other.cacheFields().spaceList!;
    await fresh.receive({ enc: await crypto.encrypt(answered), revision: 9 }, local, { witnessedAll: false });
    expect(fresh.unvouched()).toBe(false);
  });
});

describe("keys put in someone's entry before a check that roots the team anew (finding 23)", () => {
  for (const order of ["before the hand-over, in one sync", "in the hand-over", "after the hand-over"] as const) {
    it(`${order}: the removal still stops when the server leaves the older lists out`, async () => {
      autoVouchNewDevices(true);
      const w = await world([A, B, E], [B, E]);
      const e = await w.evil(E);
      type Change = Parameters<(typeof w)["signAs"]>[1];
      const put: Change = (ms) => ms.map((m) => (m.userId === E ? { ...m, ...e.entry } : m));
      if (order.startsWith("before")) await w.signAs({ userId: B }, put);
      await w.handOver(order.startsWith("in") ? put : undefined);
      if (order.startsWith("after")) await w.signAs({ userId: B }, put);
      await w.a.sync();
      const mine = await w.a.checkWithAdmin(w.id);
      expect(await mine.submit(readOut(mine, await w.sideOfB(A)))).toBe(true);
      await w.a.sync();
      expect(w.a.team(w.id)?.trustState).toBe("trusted");
      w.serve.from = w.t.rosterSeq!;
      await expect(w.a.remove(w.id, B)).rejects.toMatchObject({ code: RECONFIRM_NEEDED, message: expect.stringContaining(EMAIL[E]!) });
      expect(w.version()).toBe(1);
    });
  }

  it("a list that doesn't follow the one before it puts a changed key down to every admin of both", async () => {
    const list = (seq: number, signer: string, members: [string, "admin" | "member", string][]) =>
      ({ sig: "", body: { seq, prevHash: null, signer, members: members.map(([userId, role, k]) => ({ userId, role, signPublicKey: toB64url(new Uint8Array(32).fill(k.charCodeAt(0))) })) } }) as never;
    const notes: KeyNotes = { members: new Map() };
    await noteKeys(notes, [
      list(4, A, [[A, "admin", "a"], [B, "admin", "b"], [E, "member", "e"]]),
      list(7, C, [[A, "admin", "a"], [C, "admin", "c"], [E, "member", "x"]]),
    ]);
    expect([...notes.members.get(E)!.by].sort()).toEqual([A, B, C]);
  });
});

describe("someone else removes the admin who put keys in a member's entry (finding 24)", () => {
  async function removedByC() {
    autoVouchNewDevices(true);
    const w = await world([A, B, E, C], [B, E, C]);
    const e = await w.evil(E);
    await w.signAs({ userId: B }, (ms) => ms.map((m) => (m.userId === E ? { ...m, ...e.entry } : m)));
    await w.a.sync();
    // C's device never saw those lists, and says nothing: as an older app would.
    const c = w.acct[C]!;
    const inner = c as unknown as { keysPutBy: () => Promise<ReadonlySet<string>> };
    await c.sync();
    inner.keysPutBy = async () => new Set();
    await c.remove(w.id, B);
    expect(w.version()).toBe(2);
    for (let i = 0; i < 2; i++) await w.a.sync();
    return { ...w, e };
  }

  it("the device that knows says so at once, and no further key goes to those keys", async () => {
    const w = await removedByC();
    expect(w.a.membersInDoubt(w.id)).toEqual([E]);
    expect(await w.a.membersToReconfirm(w.id)).toEqual([E]);
    expect(teamWarnings(w.a.team(w.id)!)).toEqual([expect.stringContaining("Someone who has left this team had changed another member's key")]);
    await expect(w.a.remove(w.id, C)).rejects.toMatchObject({ code: RECONFIRM_NEEDED });
    expect(w.version()).toBe(2);
    // Out with the made-up keys: the change goes through, and B can't open the new key.
    await w.a.remove(w.id, E);
    expect(w.version()).toBe(3);
    expect(w.t.members.has(E)).toBe(false);
    await w.a.sync();
    expect(w.a.membersInDoubt(w.id)).toEqual([]);
    expect(teamWarnings(w.a.team(w.id)!)).toEqual([]);
  });

  it("still after a restart", async () => {
    const w = await removedByC();
    w.a.close();
    const a = await w.open(A, w.storage);
    await a.sync();
    expect(a.membersInDoubt(w.id)).toEqual([E]);
  });

  it("control: nobody is asked about when the admin who left put nobody's keys", async () => {
    autoVouchNewDevices(true);
    const w = await world([A, B, E, C], [B, E, C]);
    await w.acct[C]!.remove(w.id, B);
    for (let i = 0; i < 2; i++) await w.a.sync();
    expect(w.a.membersInDoubt(w.id)).toEqual([]);
    expect(w.a.team(w.id)!.lastError).toBeNull();
  });
});
