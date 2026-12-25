import { describe, expect, it } from "vitest";
import {
  createSignKeys,
  decryptAnyRoster,
  encryptSignedRoster,
  fromB64url,
  generateKey,
  newItemPayload,
  openSignKeys,
  openTeamKey,
  openUserKeys,
  rekeyTeamItem,
  rotateTeam,
  signEncryptionKey,
  toB64url,
  type KdfParams,
  type RosterMember,
  type SignKeys,
  type SignedRoster,
} from "@vault/core";
import { MemoryStorage, ROSTER_UNTRUSTED, TEAM_TRUST_CONFLICT, VaultAccount, rotateAccountKey, type CheckSession } from "../src/index.js";
import { nextRoster } from "../src/roster-trust.js";
import { FakeServer } from "./fake-api.js";

// Security review 2026-12-25, seventh round: an admin's list that closes the team for everybody else, and who a member
// checks with after a hand-over.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const M = "0190a0a0-0000-7000-8000-0000000000c3";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [M]: "m@example.com" };
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };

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

/** The user's account key replaced on another device, as the apps do it. */
async function changeKey(w: World, a: VaultAccount, who: string): Promise<VaultAccount> {
  const r = await rotateAccountKey({
    api: w.server.client(who),
    userId: who,
    email: EMAIL[who]!,
    accountKey: w.keys[who]!,
    accountKeyVersion: w.server.user(who).accountKeyVersion,
    askAgainMs: 0,
    password: "correct horse battery staple",
    kdf: FAST,
    currentAuthKey: "x".repeat(43),
    userKeys: w.server.user(who).keys!,
    held: () => a.heldForRotation(),
    rotateSignKey: true,
    recordFormerSignKey: (k) => a.addFormerSignKey(k),
    handovers: (next, old) => a.handoverLists(next, old),
  });
  a.close();
  w.keys[who] = r.accountKey;
  return w.open(who);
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

/** M's modified app changes the team key as well, for the same members, under the signing key it swapped to. */
async function hostileKeyChange(w: World, teamId: string, sign: SignKeys) {
  const { t, ref, key, current } = await heldByM(w, teamId);
  const members = current.body.members.map((m) => ({ userId: m.userId, publicKey: fromB64url(m.publicKey) }));
  const { teamKey, body } = await rotateTeam({ teamId, fromVersion: ref.keyVersion, fromKey: key, name: "Ops", notes: { removals: [] }, members, items: [], folders: [] });
  const next = { teamId, keyVersion: body.keyVersion };
  for (const r of t.space.itemRows.values()) body.items.push({ id: r.id, ...(await rekeyTeamItem(key, ref, teamKey, next, r.id, r.wrappedItemKey, r.payloadEnc)) });
  const list = await nextRoster(current, current.body.members, { userId: M, keys: sign }, teamKey, next);
  await w.server.client(M).rotateTeam(teamId, { ...body, rosterEnc: await encryptSignedRoster(teamKey, next, list), rosterSeq: list.body.seq, baseRevision: t.space.revision });
}

const names = (v: VaultAccount, teamId: string) => v.team(teamId)?.vault.items().map((i) => i.payload.name);

describe("an admin's list without themselves in it", () => {
  it("isn't taken: the team stays open, and another admin can remove them", async () => {
    const { w, a, b, teamId } = await setup();
    await hostileList(w, teamId, (ms) => ms.filter((x) => x.userId !== M));
    for (const d of [a, b]) {
      await d.sync();
      expect(d.team(teamId)?.trustState).toBe("trusted");
      expect(d.team(teamId)?.lastError?.code).toBe(ROSTER_UNTRUSTED);
      expect(names(d, teamId)).toEqual(["Router"]);
    }
    await a.remove(teamId, M);
    expect(w.server.team(teamId).members.has(M)).toBe(false);
    await b.sync();
    expect(b.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2, lastError: null });
  });
});

describe("an admin's list with another signing key for themselves", () => {
  it("closes the team until a check with them, and another admin can remove them instead", async () => {
    const { w, a, b, teamId } = await setup();
    await swapKey(w, teamId);
    for (const d of [a, b]) {
      await d.sync();
      expect(d.team(teamId)).toBeUndefined();
    }
    expect(a.teamsAwaitingCheck()).toMatchObject([{ id: teamId, admin: M, canRemove: true }]);
    // Not an admin.
    expect(b.teamsAwaitingCheck()).toMatchObject([{ id: teamId, admin: M }]);
    expect(b.teamsAwaitingCheck()[0]!.canRemove).toBeUndefined();
    await expect(b.remove(teamId, M)).rejects.toThrow();
    expect(w.server.team(teamId).members.has(M)).toBe(true);

    await a.remove(teamId, M);
    expect(w.server.team(teamId).members.has(M)).toBe(false);
    expect(a.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
    expect(names(a, teamId)).toEqual(["Router"]);
    // The others are open again without a check, also a device that starts empty.
    for (const d of [b, await w.open(A), await w.open(B)]) {
      await d.sync();
      await d.sync();
      expect(d.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
      expect(names(d, teamId)).toEqual(["Router"]);
    }
  });

  it("not once a third admin took it and went on from it: that admin's list can't be replaced", async () => {
    const { w, a, teamId } = await setup();
    await a.setRole(teamId, B, "admin");
    await swapKey(w, teamId);
    await hostileList(w, teamId, (ms) => ms, B);
    await a.sync();
    expect(a.teamsAwaitingCheck()).toMatchObject([{ id: teamId, admin: M }]);
    expect(a.teamsAwaitingCheck()[0]!.canRemove).toBeUndefined();
    await expect(a.remove(teamId, M)).rejects.toMatchObject({ code: TEAM_TRUST_CONFLICT });
    expect(w.server.team(teamId).members.has(M)).toBe(true);
  });

  it("nobody else can be removed while it is closed", async () => {
    const { w, a, teamId } = await setup();
    await swapKey(w, teamId);
    await a.sync();
    await expect(a.remove(teamId, B)).rejects.toMatchObject({ code: TEAM_TRUST_CONFLICT });
    expect(w.server.team(teamId).members.has(B)).toBe(true);
  });

  it("a removal that fails is finished by a later sync, or closes the team again once it is called off", async () => {
    const { w, a, teamId } = await setup();
    await swapKey(w, teamId);
    await a.sync();
    w.server.failRotations = 99;
    await expect(a.remove(teamId, M)).rejects.toThrow(/can no longer open this team/);
    await a.giveAccessBack(teamId, M);
    await a.sync();
    expect(a.team(teamId)).toBeUndefined();
    expect(a.teamsAwaitingCheck()).toMatchObject([{ id: teamId, admin: M }]);
    await expect(a.remove(teamId, M)).rejects.toThrow();
    w.server.failRotations = 0;
    await a.sync();
    expect(w.server.team(teamId).members.has(M)).toBe(false);
    expect(a.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
  });

  it("once they changed the team key as well, their access stops and the team stays closed", async () => {
    const { w, a, teamId } = await setup();
    await hostileKeyChange(w, teamId, await swapKey(w, teamId));
    expect(w.server.team(teamId).space.keyVersion).toBe(2);
    await a.sync();
    expect(a.teamsAwaitingCheck()).toMatchObject([{ id: teamId, admin: M }]);
    await expect(a.remove(teamId, M)).rejects.toMatchObject({ code: TEAM_TRUST_CONFLICT, message: expect.stringMatching(/can no longer open this team/) });
    expect(w.server.team(teamId).members.get(M)?.suspended).toBe(true);
    // Nothing was made from the key this device doesn't trust.
    expect(w.server.team(teamId).space.keyVersion).toBe(2);
    expect(a.team(teamId)).toBeUndefined();
  });
});

describe("who a member checks with after an admin's hand-over", () => {
  /** A, the only admin, changed the account key, checked again with M and made them an admin; B hasn't checked since. */
  async function handedOver() {
    const w = world();
    const [a, m, b] = [await w.open(A), await w.open(M), await w.open(B)];
    const teamId = await a.createTeam("Ops");
    await join(a, b, teamId, B);
    await join(a, m, teamId, M);
    const a2 = await changeKey(w, a, A);
    await a2.sync();
    await m.sync();
    const c = await a2.checkMember(teamId, M);
    await pass(await m.checkWithAdmin(teamId), c);
    await a2.setRole(teamId, M, "admin");
    await m.sync();
    return { w, a: a2, m, b, teamId };
  }

  it("the admin the team waits for, whoever signed the newest list, and that admin's app offers it", async () => {
    const { a, m, b, teamId } = await handedOver();
    await m.setRole(teamId, A, "admin");
    await a.sync();
    await b.sync();
    expect(b.teamsAwaitingCheck()).toMatchObject([{ id: teamId, admin: A }]);
    const mine = await b.checkWithAdmin(teamId);
    expect(mine.admin.userId).toBe(A);
    expect(await a.membersAwaitingMyCheck(teamId)).toContain(B);
    await pass(mine, await a.checkMember(teamId, B));
    await b.sync();
    expect(b.team(teamId)?.trustState).toBe("trusted");
    // Also after a restart, and on the user's other devices.
    expect(b.teamsAwaitingCheck()).toEqual([]);
  });

  it("the signer of the newest list once that admin is gone, and their app offers it", async () => {
    const { w, a, m, b, teamId } = await handedOver();
    a.close();
    await m.remove(teamId, A);
    await b.sync();
    expect(b.teamsAwaitingCheck()).toMatchObject([{ id: teamId, admin: M }]);
    expect(await m.membersAwaitingMyCheck(teamId)).toContain(B);
    const mine = await b.checkWithAdmin(teamId);
    expect(mine.admin.userId).toBe(M);
    await pass(mine, await m.checkMember(teamId, B));
    await b.sync();
    expect(b.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: w.server.team(teamId).space.keyVersion });
  });
});
