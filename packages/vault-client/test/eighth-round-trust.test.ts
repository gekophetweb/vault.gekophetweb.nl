import { describe, expect, it } from "vitest";
import {
  createSignKeys,
  decryptAnyRoster,
  encryptSignedRoster,
  fromB64url,
  generateKey,
  halfIndex,
  newItemPayload,
  openSignKeys,
  openTeamKey,
  openUserKeys,
  rosterHash,
  safetyNumber,
  sealTeamKey,
  signEncryptionKey,
  toB64url,
  type RosterMember,
  type SignedRoster,
} from "@vault/core";
import { MemoryStorage, VaultAccount, type CheckSession } from "../src/index.js";
import { nextRoster } from "../src/roster-trust.js";
import { FakeServer } from "./fake-api.js";

// Security review 2026-12-25, eighth round: a removal that takes the place of lists others already trust, lists that keep an
// admin from being removed, and who a member who never checked checks with.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const M = "0190a0a0-0000-7000-8000-0000000000c3";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [M]: "m@example.com" };

const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

function world() {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, B, M]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  const open = (u: string, storage = new MemoryStorage()) =>
    VaultAccount.open({
      signedRosters: true,
      rotateSignKey: true,
      api: server.client(u),
      storage,
      userId: u,
      accountKey: keys[u]!,
      accountKeyVersion: server.user(u).accountKeyVersion,
      userKeys: server.user(u).keys,
    });
  return { server, keys, open };
}
type World = ReturnType<typeof world>;

/** Both sides of a safety-number check read their digits out to each other. */
async function pass(member: CheckSession, admin: CheckSession) {
  expect(await member.submit(readOut(member, admin))).toBe(true);
  expect(await admin.submit(readOut(admin, member))).toBe(true);
}

async function join(admin: VaultAccount, m: VaultAccount, teamId: string, id: string) {
  await admin.invite(teamId, EMAIL[id]!);
  await m.acceptInvite((await m.invites())[0]!.id);
  await m.sync();
  const c = await admin.confirm(teamId, id);
  await pass(await m.checkWithAdmin(teamId), c);
  await c.commit();
  await admin.sync();
  await m.sync();
}

/** A (admin) with M (made admin by A) and B (member), all synced and trusted. */
async function setup() {
  const w = world();
  const [a, m, b] = [await w.open(A), await w.open(M), await w.open(B)];
  const teamId = await a.createTeam("Ops");
  await join(a, m, teamId, M);
  await join(a, b, teamId, B);
  await a.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "Router", password: "r1" }), null);
  await a.setRole(teamId, M, "admin");
  for (const d of [a, m, b]) await d.sync();
  return { w, a, m, b, teamId };
}

/** What M (or `who`)'s modified app has of the team: its key, the newest list and their signing keys. */
async function heldByM(w: World, teamId: string, who = M) {
  const t = w.server.team(teamId);
  const top = t.rosters.at(-1)!;
  const ref = { teamId, keyVersion: top.keyVersion };
  const dto = w.server.user(who).keys!;
  const key = await openTeamKey(await openUserKeys(w.keys[who]!, dto), t.members.get(who)!.wrappedTeamKey!, ref, who);
  const current = (await decryptAnyRoster(key, ref, top.rosterEnc)) as SignedRoster;
  const sign = await openSignKeys(w.keys[who]!, { signPublicKey: dto.signPublicKey!, signPrivateKeyEnc: dto.signPrivateKeyEnc! });
  return { t, ref, key, current, sign };
}

/** M's modified app adds a list after the newest one, its members changed by `edit`, through the ordinary role route. */
async function hostileList(w: World, teamId: string, edit: (members: RosterMember[]) => RosterMember[], who = M) {
  const { ref, key, current, sign } = await heldByM(w, teamId, who);
  const next = await nextRoster(current, edit(current.body.members), { userId: who, keys: sign }, key, ref);
  await w.server.client(who).setMemberRole(teamId, B, { role: w.server.team(teamId).members.get(B)!.role, rosterEnc: await encryptSignedRoster(key, ref, next), rosterSeq: next.body.seq, keyVersion: ref.keyVersion });
}

/** M's own entry with another signing key: what a list looks like that hands over to a new account key. */
async function swapKey(w: World, teamId: string) {
  const fresh = (await createSignKeys(generateKey())).keys;
  await hostileList(w, teamId, (ms) =>
    ms.map((x) => (x.userId === M ? { ...x, signPublicKey: toB64url(fresh.publicKey), keySig: signEncryptionKey(fresh, M, fromB64url(x.publicKey)) } : x)),
  );
  return fresh;
}

/** The next number taken by a list that doesn't open, through the ordinary role route. */
async function junkList(w: World, teamId: string, who = M) {
  const t = w.server.team(teamId);
  await w.server.client(who).setMemberRole(teamId, B, { role: t.members.get(B)!.role, rosterEnc: "v1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", rosterSeq: t.rosterSeq! + 1, keyVersion: t.space.keyVersion });
}

const names = (v: VaultAccount, teamId: string) => v.team(teamId)?.vault.items().map((i) => i.payload.name).sort();

/** B checks with A, who the app names, and the team is on its new key. */
async function checkAgain(w: World, a: VaultAccount, b: VaultAccount, teamId: string) {
  expect(b.team(teamId)).toBeUndefined();
  expect(b.teamsAwaitingCheck()).toMatchObject([{ id: teamId, trustState: "conflict", admin: A }]);
  expect(await a.membersAwaitingMyCheck(teamId)).toContain(B);
  const mine = await b.checkWithAdmin(teamId);
  expect(mine.admin.userId).toBe(A);
  await pass(mine, await a.checkMember(teamId, B));
  await b.sync();
  expect(b.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: w.server.team(teamId).space.keyVersion });
  expect(b.teamsAwaitingCheck()).toEqual([]);
}

describe("removing an admin whose last list this device hasn't seen", () => {
  it("builds on that list, so whoever has it gets the new key", async () => {
    const { w, a, m, b, teamId } = await setup();
    await a.setRole(teamId, B, "admin");
    for (const d of [m, b]) await d.sync();
    // The ordinary app: B's device syncs after it, A's doesn't.
    await m.setRole(teamId, B, "member");
    await b.sync();
    const seq = w.server.team(teamId).rosterSeq!;
    await a.remove(teamId, M);
    expect(w.server.team(teamId).rosterSeq).toBe(seq + 1);
    await b.sync();
    expect(b.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2, role: "member", lastError: null });
  });
});

describe("another list signed by an admin in the place of one trusted here", () => {
  /** B took M's last list; the server hid it from A, whose removal of M took its place. */
  async function replaced(storage = new MemoryStorage()) {
    const { w, a, teamId } = await setup();
    const b = await w.open(B, storage);
    await b.sync();
    const t = w.server.team(teamId);
    const kept = t.rosters.length;
    await hostileList(w, teamId, (ms) => ms);
    await b.sync();
    const theirs = t.rosters.slice(kept);
    t.rosters = t.rosters.slice(0, kept);
    t.rosterSeq = kept;
    await a.remove(teamId, M);
    return { w, a, b, teamId, storage, theirs, kept };
  }

  it("closes the team for a check, which opens it on the new key", async () => {
    const { w, a, b, teamId } = await replaced();
    await b.sync();
    await checkAgain(w, a, b, teamId);
  });

  it("also when it is first seen after a restart, and it stays closed over another one", async () => {
    const { w, a, b, teamId, storage } = await replaced();
    b.close();
    await b.written();
    const again = await w.open(B, storage);
    await again.sync();
    expect(again.teamsAwaitingCheck()).toMatchObject([{ trustState: "conflict", admin: A }]);
    again.close();
    await again.written();
    const third = await w.open(B, storage);
    await third.sync();
    await checkAgain(w, a, third, teamId);
  });

  it("also when the removed admin had added more lists than there are now", async () => {
    const { w, a, b, teamId } = await setup();
    const t = w.server.team(teamId);
    const kept = t.rosters.length;
    for (let i = 0; i < 3; i++) await hostileList(w, teamId, (ms) => ms);
    await b.sync();
    t.rosters = t.rosters.slice(0, kept);
    t.rosterSeq = kept;
    await a.remove(teamId, M);
    await b.sync();
    await checkAgain(w, a, b, teamId);
  });

  it("junk, or a list that follows from nothing, in its place closes nothing", async () => {
    const { w, b, teamId } = await setup();
    const { t, ref, key, current, sign } = await heldByM(w, teamId);
    await b.sync();
    const top = t.rosters.at(-1)!;
    // M's team key and signature, on a list whose `prevHash` is made up; then one M signed as somebody else.
    const nextSeq = await nextRoster(current, current.body.members, { userId: M, keys: sign }, key, ref);
    const loose = { ...nextSeq, body: { ...nextSeq.body, seq: top.seq, prevHash: "A".repeat(43) } };
    const evil = generateKey();
    for (const rosterEnc of ["v1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", await encryptSignedRoster(key, ref, loose)]) {
      t.rosters = [...t.rosters.slice(0, -1), { ...top, rosterEnc }];
      t.space.keyVersion = 2;
      t.members.get(B)!.wrappedTeamKey = await sealTeamKey(evil, fromB64url(w.server.user(B).keys!.publicKey), { teamId, keyVersion: 2 }, B);
      await b.sync();
      expect(b.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 1 });
      expect(b.teamsAwaitingCheck()).toEqual([]);
      expect(names(b, teamId)).toEqual(["Router"]);
    }
  });

  it.each([true, false])("a removed admin's list in the place of the one that removed them closes nothing (without who removed them: %s)", async (without) => {
    const { w, a, b, teamId } = await setup();
    const { t, ref, key, current, sign } = await heldByM(w, teamId);
    await a.remove(teamId, M);
    for (const d of [a, b]) await d.sync();
    // The server shows M's list instead of A's, and offers a key M knows.
    const evil = generateKey();
    const next = { teamId, keyVersion: 2 };
    const members = current.body.members.filter((x) => !without || x.userId !== A);
    const forged = [
      { seq: current.body.seq + 1, keyVersion: 1, rosterEnc: await encryptSignedRoster(key, ref, await nextRoster(current, members, { userId: M, keys: sign }, key, ref)) },
      { seq: current.body.seq + 1, keyVersion: 2, rosterEnc: await encryptSignedRoster(evil, next, await nextRoster(current, members, { userId: M, keys: sign }, evil, next)) },
    ];
    const real = t.rosters;
    t.space.keyVersion = 3;
    for (const list of forged) {
      t.rosters = [...real.slice(0, -1), list];
      for (const [d, u] of [[a, A], [b, B]] as const) {
        t.members.get(u)!.wrappedTeamKey = await sealTeamKey(evil, fromB64url(w.server.user(u).keys!.publicKey), { teamId, keyVersion: 3 }, u);
        await d.sync();
        expect(d.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
        expect(d.teamsAwaitingCheck()).toEqual([]);
      }
    }
  });
});

describe("an admin's list with another signing key for themselves", () => {
  it("another admin can still remove them after one more list that doesn't open", async () => {
    const { w, a, b, teamId } = await setup();
    await swapKey(w, teamId);
    await junkList(w, teamId);
    for (const d of [a, b]) await d.sync();
    expect(a.teamsAwaitingCheck()).toMatchObject([{ id: teamId, canRemove: true, handoverAdmin: M }]);
    expect(b.teamsAwaitingCheck()[0]!.canRemove).toBeUndefined();
    await a.remove(teamId, M);
    expect(w.server.team(teamId).members.has(M)).toBe(false);
    for (const d of [a, b]) {
      await d.sync();
      expect(d.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
      expect(names(d, teamId)).toEqual(["Router"]);
    }
  });

  it("a list that doesn't open by an admin who stays isn't replaced: the server refuses", async () => {
    const { w, a, teamId } = await setup();
    await a.setRole(teamId, B, "admin");
    await swapKey(w, teamId);
    await junkList(w, teamId, B);
    const before = w.server.team(teamId).rosters.map((r) => r.rosterEnc);
    await a.sync();
    await expect(a.remove(teamId, M)).rejects.toThrow(/aren't fully removed yet/);
    expect(w.server.team(teamId).rosters.map((r) => r.rosterEnc)).toEqual(before);
    expect(w.server.team(teamId).space.keyVersion).toBe(1);
  });

  it("another admin can still remove them when that list says they are no admin any more", async () => {
    const { w, a, m, b, teamId } = await setup();
    await a.setRole(teamId, B, "admin");
    for (const d of [m, b]) await d.sync();
    const aEntry = (await heldByM(w, teamId)).current.body.members.find((x) => x.userId === A)!;
    // A, who confirmed B, leaves: B removes them. M's list has them back, so the check would be with A.
    await b.remove(teamId, A);
    for (const d of [m, b]) await d.sync();
    const fresh = (await createSignKeys(generateKey())).keys;
    await hostileList(w, teamId, (ms) => [
      aEntry,
      ...ms.map((x) => (x.userId === M ? { ...x, role: "member" as const, signPublicKey: toB64url(fresh.publicKey), keySig: signEncryptionKey(fresh, M, fromB64url(x.publicKey)) } : x)),
    ]);
    await b.sync();
    expect(b.teamsAwaitingCheck()).toMatchObject([{ id: teamId, admin: A, canRemove: true, handoverAdmin: M, handoverAdminEmail: EMAIL[M] }]);
    await b.remove(teamId, M);
    expect(b.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 3 });
  });

  it("someone who checked with them before another admin removed them can check again", async () => {
    const { w, a, b, teamId } = await setup();
    const fresh = await swapKey(w, teamId);
    const { ref, key, current } = await heldByM(w, teamId);
    // As a real hand-over: a second list, the same members, signed with the new key.
    const two = await nextRoster(current, current.body.members, { userId: M, keys: fresh }, key, ref);
    await w.server.client(M).setMemberRole(teamId, B, { role: "member", rosterEnc: await encryptSignedRoster(key, ref, two), rosterSeq: two.body.seq, keyVersion: 1 });
    for (const d of [a, b]) await d.sync();
    const mine = await b.checkWithAdmin(teamId);
    const me = { userId: B, key: fromB64url(w.server.user(B).keys!.signPublicKey!) };
    const them = { userId: M, key: fresh.publicKey, list: { teamId, seq: two.body.seq, hash: await rosterHash(two) } };
    const at = halfIndex(them, me) * 6;
    const half = (await safetyNumber(me, them)).slice(at, at + 6);
    expect(await mine.submit(mine.ask.map((i) => half[i]!))).toBe(true);
    await b.sync();
    expect(b.team(teamId)?.trustState).toBe("trusted");
    await a.remove(teamId, M);
    await b.sync();
    await checkAgain(w, a, b, teamId);
  });
});

describe("a member who never checked, once the admin who signed the first list is gone", () => {
  it("checks with the one whose app offers it", async () => {
    const w = world();
    const st: Record<string, MemoryStorage> = { [A]: new MemoryStorage(), [M]: new MemoryStorage(), [B]: new MemoryStorage() };
    const unsigned = (u: string) =>
      VaultAccount.open({ signedRosters: false, api: w.server.client(u), storage: st[u]!, userId: u, accountKey: w.keys[u]!, userKeys: w.server.user(u).keys });
    const [a0, m0, b0] = [await unsigned(A), await unsigned(M), await unsigned(B)];
    const teamId = await a0.createTeam("Ops");
    for (const [d, id] of [[m0, M], [b0, B]] as const) {
      await a0.invite(teamId, EMAIL[id]!);
      await d.acceptInvite((await d.invites())[0]!.id);
      await (await a0.confirm(teamId, id)).commit();
    }
    for (const d of [a0, m0, b0]) {
      await d.sync();
      d.close();
    }
    const a = await w.open(A, st[A]);
    await a.sync();
    await a.signFirstList(teamId, await a.firstListDraft(teamId));
    const [m, b] = [await w.open(M, st[M]), await w.open(B, st[B])];
    for (const d of [m, b]) await d.sync();
    await pass(await m.checkWithAdmin(teamId), await a.checkMember(teamId, M));
    await a.setRole(teamId, M, "admin");
    await m.sync();
    await b.sync();
    // A is still there: with them.
    expect(b.team(teamId)).toMatchObject({ trustState: "waiting_check", checkAdmin: A });
    await m.remove(teamId, A);
    for (let i = 0; i < 2; i++) {
      await b.sync();
      expect(b.teamsAwaitingCheck()).toMatchObject([{ id: teamId, trustState: "waiting_check", admin: M, adminEmail: EMAIL[M] }]);
    }
    expect(await m.membersAwaitingMyCheck(teamId)).toContain(B);
    const mine = await b.checkWithAdmin(teamId);
    expect(mine.admin.userId).toBe(M);
    await pass(mine, await m.checkMember(teamId, B));
    await b.sync();
    expect(b.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
  });
});
