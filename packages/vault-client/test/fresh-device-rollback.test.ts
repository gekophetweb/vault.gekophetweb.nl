import { describe, expect, it } from "vitest";
import { decryptSpaceList, generateKey, generateKeyPair, newItemPayload, openSignKeys, signEncryptionKey, toB64url, type ItemPayload, type SpaceList } from "@vault/core";
import { ApiError, type SpaceListDto } from "@vault/api-client";
import { DEVICE_UNVOUCHED, MEMBER_REKEY_NEEDED, MemoryStorage, ROSTER_INVALID, SPACE_LIST_MISSING, VaultAccount, rotateAccountKey } from "../src/index.js";
import { SpaceListSync, spaceListCrypto } from "../src/space-list-sync.js";
import type { TeamSpace } from "../src/team-space.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";

// This file tests vouching itself: new devices are not vouched for at once.
autoVouchNewDevices(false);

/*
 * Fresh-device rollback (security review 2026-12-20, finding 2; docs/superpowers/specs/2026-12-20-fresh-device-rollback-design.md).
 * A hostile server replays an account's older space list (or none) to a brand-new device, serves the team at an
 * older key version with the old sealed key, and withholds the signed lists after that point.
 */

const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const C = "0190a0a0-0000-7000-8000-0000000000c3";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [C]: "c@example.com" };

type World = { server: FakeServer; keys: Record<string, Uint8Array> };

function world(): World {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, B, C]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  return { server, keys };
}

const login = (name: string): ItemPayload => newItemPayload({ name });

type Internals = { lists: SpaceListSync; spaces: Map<string, TeamSpace> };

const internals = (acct: VaultAccount) => acct as unknown as Internals;

const openSigned = (w: World, userId: string, storage = new MemoryStorage()): Promise<VaultAccount> =>
  VaultAccount.open({
    signedRosters: true,
    api: w.server.client(userId),
    storage,
    userId,
    accountKey: w.keys[userId]!,
    userKeys: w.server.user(userId).keys,
  });

async function joinSigned(admin: VaultAccount, member: VaultAccount, memberId: string, teamId: string): Promise<void> {
  await admin.invite(teamId, EMAIL[memberId]!);
  const invite = (await member.invites()).find((i) => i.teamId === teamId)!;
  await member.acceptInvite(invite.id);
  const check = await admin.confirm(teamId, memberId);
  const mine = await member.checkWithAdmin(teamId);
  expect(await mine.submit(mine.ask.map((i) => check.groups[i]!))).toBe(true);
  expect(await check.submit(check.ask.map((i) => mine.groups[i]!))).toBe(true);
  await check.commit();
  await admin.sync();
  await member.sync();
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A admin; B and C members (checked); one item; everyone synced at key version 1. */
async function team3() {
  const w = world();
  const a = await openSigned(w, A);
  const b = await openSigned(w, B);
  const c = await openSigned(w, C);
  const teamId = await a.createTeam("Ops");
  await joinSigned(a, b, B, teamId);
  await joinSigned(a, c, C, teamId);
  await a.team(teamId)!.vault.saveItem(null, login("One"), null);
  await a.sync();
  await b.sync();
  await c.sync();
  return { w, a, b, c, teamId };
}

/** Everything the server needs to replay the team, and `userId`'s account, as they are now. */
function snapshot(w: World, teamId: string, userId: string) {
  const t = w.server.team(teamId);
  return {
    spaceList: clone(w.server.user(userId).spaceList),
    wrapped: t.members.get(userId)!.wrappedTeamKey,
    keyVersion: t.space.keyVersion,
    rosters: clone(t.rosters),
    rosterSeq: t.rosterSeq,
    rosterEnc: t.rosterEnc,
    rows: t.space.backup(),
  };
}
type Snapshot = ReturnType<typeof snapshot>;

/** The hostile server puts the team, and `userId`'s space list, back to `s` (`spaceList: null` withholds it). */
function replay(w: World, teamId: string, userId: string, s: Snapshot, o: { spaceList?: null } = {}) {
  const t = w.server.team(teamId);
  w.server.user(userId).spaceList = o.spaceList === null ? null : clone(s.spaceList);
  t.members.get(userId)!.wrappedTeamKey = s.wrapped;
  t.space.keyVersion = s.keyVersion;
  t.space.restore(s.rows);
  t.rosters = clone(s.rosters);
  t.rosterSeq = s.rosterSeq;
  t.rosterEnc = s.rosterEnc;
}

/** Writes to the team's space naming key version `v` since `from` (syncs aside). */
const writesUnder = (w: World, teamId: string, from: number, v: number) =>
  w.server.team(teamId).space.writeSpaces.slice(from).filter((x) => x.keyVersion === v && x.call !== "sync");

/** Tries to save an item in the team from `acct` (no view: nothing to save into). */
async function tryWrite(acct: VaultAccount, teamId: string): Promise<void> {
  const view = acct.team(teamId);
  if (view) {
    await view.vault.saveItem(null, login("Secret"), null).catch(() => undefined);
    await acct.sync();
  }
}

describe("hostile server: a brand-new device is rolled back to before a removal", () => {
  it("a member's new device, given the account's older space list, writes nothing under the key the removed member holds", async () => {
    const { w, a, c, teamId } = await team3();
    const before = snapshot(w, teamId, C);
    await a.remove(teamId, B);
    await c.sync(); // C's device verifies the removal: its space list now names the newer list
    const trustNow = (await decryptSpaceList(w.keys[C]!, C, w.server.user(C).spaceList!.enc)).entries[teamId]!.trust!;
    expect(trustNow.s).toBeGreaterThan(before.rosterSeq!);
    const after = snapshot(w, teamId, C);

    replay(w, teamId, C, before);
    const writes = w.server.team(teamId).space.writeSpaces.length;
    const c2 = await openSigned(w, C);
    await c2.sync();
    expect(c2.team(teamId)).toBeUndefined();
    expect(internals(c2).spaces.get(teamId)!.lastError?.code).toBe(DEVICE_UNVOUCHED);
    expect(c2.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "unverifiable" }]);
    await tryWrite(c2, teamId);
    // Nothing goes to the server under key version 1, which B (removed) still holds.
    expect(writesUnder(w, teamId, writes, 1)).toEqual([]);

    // C's own (vouched) device answers the new device's question; the server keeps replaying the team.
    await c.sync();
    await c2.sync();
    expect(c2.deviceUnvouched()).toBe(false);
    // The answer came in the newest list: the device now knows the account verified the removal, and the old key
    // the server still offers is not taken.
    expect(internals(c2).lists.entry(teamId)?.trust?.s).toBe(trustNow.s);
    await tryWrite(c2, teamId);
    expect(writesUnder(w, teamId, writes, 1)).toEqual([]);

    // The server stops replaying: the device catches up and opens the team at the current key.
    replay(w, teamId, C, { ...after, spaceList: clone(w.server.user(C).spaceList) });
    await c2.sync();
    expect(c2.team(teamId)!.keyVersion).toBe(2);
    expect(c2.team(teamId)!.trustState).toBe("trusted");
  });

  it("a re-check on that device never roots on a list older than the one the account verified", async () => {
    const { w, a, c, teamId } = await team3();
    const before = snapshot(w, teamId, C);
    await a.remove(teamId, B);
    await c.sync();
    const trustNow = (await decryptSpaceList(w.keys[C]!, C, w.server.user(C).spaceList!.enc)).entries[teamId]!.trust!;

    // The server replays the team from before the removal (the account's own list stays the newest one).
    replay(w, teamId, C, { ...before, spaceList: clone(w.server.user(C).spaceList) });
    const writes = w.server.team(teamId).space.writeSpaces.length;
    const c2 = await openSigned(w, C);
    await c2.sync();
    await c.sync();
    await c2.sync();
    expect(c2.deviceUnvouched()).toBe(false);
    expect(c2.team(teamId)).toBeUndefined();
    expect(c2.teamsAwaitingCheck().map((t) => t.id)).toEqual([teamId]);

    // An honest check with the admin, on the only (older) lists the server shows: refused, nothing changes.
    await expect(c2.checkWithAdmin(teamId)).rejects.toMatchObject({ code: ROSTER_INVALID });
    expect(internals(c2).lists.entry(teamId)?.trust).toMatchObject({ s: trustNow.s, h: trustNow.h });
    await tryWrite(c2, teamId);
    expect(writesUnder(w, teamId, writes, 1)).toEqual([]);
    await c.sync();
    expect((await decryptSpaceList(w.keys[C]!, C, w.server.user(C).spaceList!.enc)).entries[teamId]!.trust).toMatchObject({
      s: trustNow.s,
      h: trustNow.h,
    });
  });

  it("an admin's new device, with the space list withheld, writes nothing under the key the removed member holds", async () => {
    const { w, a, teamId } = await team3();
    const before = snapshot(w, teamId, A);
    await a.remove(teamId, B);
    await a.sync();

    replay(w, teamId, A, before, { spaceList: null });
    const writes = w.server.team(teamId).space.writeSpaces.length;
    const a2 = await openSigned(w, A);
    await a2.sync();
    expect(a2.team(teamId)).toBeUndefined();
    expect(a2.deviceUnvouched()).toBe(true);
    await tryWrite(a2, teamId);
    expect(writesUnder(w, teamId, writes, 1)).toEqual([]);
  });
});

// Security audit 2026-12-27, twelfth round, finding 5.
describe("hostile server: a new device is first told that the account has nothing", () => {
  it.each([["a member", C, false], ["an admin", A, false], ["a member, after a restart", C, true]] as const)(
    "%s: an older list that follows ends its trust in itself, and nothing goes out under the old key",
    async (_, user, restart) => {
      const { w, a, c, teamId } = await team3();
      const own = user === A ? a : c;
      const before = snapshot(w, teamId, user);
      await a.remove(teamId, B);
      await c.sync();
      await a.sync();

      // No list, no teams: it takes itself for the account's first device.
      const storage = new MemoryStorage();
      let fresh = await openSigned(w, user, storage);
      w.server.user(user).spaceList = null;
      const membership = w.server.team(teamId).members.get(user)!;
      membership.suspended = true;
      await fresh.sync();
      expect(internals(fresh).lists.vouchState()).toBe("vouched");
      membership.suspended = false;
      if (restart) {
        fresh.close();
        fresh = await openSigned(w, user, storage);
      }

      replay(w, teamId, user, before);
      const writes = w.server.team(teamId).space.writeSpaces.length;
      for (let n = 0; n < 2; n++) await fresh.sync();
      expect(fresh.deviceUnvouched()).toBe(true);
      expect(fresh.team(teamId)).toBeUndefined();
      await tryWrite(fresh, teamId);
      expect(writesUnder(w, teamId, writes, 1)).toEqual([]);

      // Another device of the account answers, as for any new device.
      await own.sync();
      await fresh.sync();
      expect(fresh.deviceUnvouched()).toBe(false);
    },
  );

  it("control: the account's real first device keeps its trust when a second one joins a team later", async () => {
    const w = world();
    const a = await openSigned(w, A);
    const first = await openSigned(w, C);
    await a.sync();
    await first.sync();
    const second = await openSigned(w, C);
    await second.sync();
    await first.sync();
    await second.sync();
    await new Promise((r) => setTimeout(r, 5));
    const teamId = await a.createTeam("Ops");
    await joinSigned(a, second, C, teamId);
    for (let n = 0; n < 2; n++) for (const x of [second, first]) await x.sync();
    expect([first.deviceUnvouched(), second.deviceUnvouched()]).toEqual([false, false]);
    expect(first.team(teamId)!.trustState).toBe("trusted");
  });
});

describe("device vouching (no attack)", () => {
  it("the account's first device vouches for itself; a new device opens its teams once another device answered", async () => {
    const { w, a, c, teamId } = await team3();
    expect(internals(a).lists.vouchState()).toBe("vouched");
    expect(internals(c).lists.vouchState()).toBe("vouched");
    const c2 = await openSigned(w, C);
    await c2.sync();
    expect(c2.team(teamId)).toBeUndefined();
    await c.sync();
    await c2.sync();
    expect(internals(c2).lists.vouchState()).toBe("vouched");
    expect(c2.team(teamId)!.trustState).toBe("trusted");
    await c2.team(teamId)!.vault.saveItem(null, login("Two"), null);
    await c2.sync();
    await a.sync();
    expect(a.team(teamId)!.vault.items().map((i) => i.payload.name).sort()).toEqual(["One", "Two"]);
  });

  it("with no other device, the user's own vouch opens the team (vouchThisDevice)", async () => {
    const { w, teamId } = await team3();
    const c2 = await openSigned(w, C);
    await c2.sync();
    expect(c2.team(teamId)).toBeUndefined();
    expect(c2.deviceUnvouched()).toBe(true);
    await c2.vouchThisDevice();
    expect(c2.deviceUnvouched()).toBe(false);
    expect(c2.team(teamId)!.trustState).toBe("trusted");
    expect(c2.team(teamId)!.lastError).toBeNull();
    // Kept across a reload; the question it asked still gets answered, harmlessly.
    await c2.sync();
    expect(c2.team(teamId)!.trustState).toBe("trusted");
  });

  it("vouchThisDevice on a device that isn't waiting changes nothing", async () => {
    const { w, c } = await team3();
    const before = w.server.user(C).spaceList!.revision;
    await c.vouchThisDevice();
    expect(c.deviceUnvouched()).toBe(false);
    expect(w.server.user(C).spaceList!.revision).toBe(before);
  });

  it("a team created on a device that waits for its answer opens there: its key is held, never taken from the server", async () => {
    const { w } = await team3();
    const c2 = await openSigned(w, C);
    await c2.sync();
    expect(c2.deviceUnvouched()).toBe(true);
    const mine = await c2.createTeam("Mine");
    await c2.sync();
    expect(c2.team(mine)!.trustState).toBe("trusted");
  });

  it("the account's first device: no list on the server and every confirmed team created or accepted here (witnessedAll)", async () => {
    const w = world();
    const a = await openSigned(w, A);
    await a.sync(); // a new account: nothing listed
    expect(a.deviceUnvouched()).toBe(false);
    const teamId = await a.createTeam("Ops");
    // B accepts on this device and is confirmed before this device's first personal sync: witnessed here.
    const storageB = new MemoryStorage();
    const b = await openSigned(w, B, storageB);
    await joinSigned(a, b, B, teamId);
    expect(b.deviceUnvouched()).toBe(false);
    expect(b.team(teamId)!.trustState).toBe("trusted");
    expect(storageB.teamsSnapshot(B)!.witnessed).toEqual([teamId]);
  });

  it("witnessedAll counts only teams created or accepted here, not ones acknowledged (`known`): a withheld list leaves the device unvouched", async () => {
    const { w, a, teamId } = await team3();
    await a.sync();
    // The server withholds A's list from a new device of A; the user acknowledges the team it shows there.
    w.server.user(A).spaceList = null;
    const storage = new MemoryStorage();
    const a2 = await openSigned(w, A, storage);
    await a2.invites(); // the team list: the team shows up, unverified
    await a2.acknowledgeTeam(teamId);
    expect(storage.teamsSnapshot(A)!.known).toContain(teamId);
    expect(storage.teamsSnapshot(A)!.witnessed ?? []).toEqual([]);
    await a2.sync();
    expect(a2.deviceUnvouched()).toBe(true);
    expect(a2.team(teamId)).toBeUndefined();
  });

  it("the vouch state and question survive a reload; a device with a list from before vouching counts as vouched", async () => {
    const { w } = await team3();
    const storage = new MemoryStorage();
    const c2 = await openSigned(w, C, storage);
    await c2.sync();
    const cached = storage.teamsSnapshot(C)!;
    expect(cached.spaceListVouch).toBe("unvouched");
    expect(cached.spaceListChallenge).toMatch(/^[A-Za-z0-9_-]{22}$/);
    c2.lock();
    const again = await openSigned(w, C, storage);
    expect(again.deviceUnvouched()).toBe(true);

    const sync = new SpaceListSync(spaceListCrypto(w.keys[C]!, C), async () => {}, () => new Date());
    sync.load({ userId: C, teams: [], sealedKeys: [], spaceListReceived: true, spaceListVersion: 3 });
    expect(sync.vouchState()).toBe("vouched");
  });
});

describe("SpaceListSync vouching", () => {
  const local = { known: [], dropped: [], personal: new Set<string>() };
  const at = () => new Date("2026-12-20T10:00:00.000Z");
  const key = generateKey();
  const crypto = () => spaceListCrypto(key, A);
  const dto = async (list: SpaceList, revision = 1): Promise<SpaceListDto> => ({ enc: await crypto().encrypt(list), revision });
  const list = (version: number, opaque?: Record<string, unknown>): SpaceList => ({
    version,
    entries: { t1: { state: "known", kind: "team", at: "2026-12-01T00:00:00.000Z" } },
    ...(opaque ? { opaque } : {}),
  });

  it("a caller that doesn't say takes no part: nothing is asked, nothing changes", async () => {
    const s = new SpaceListSync(crypto(), async () => {}, at);
    await s.receive(await dto(list(2)), local);
    expect(s.vouchState()).toBe("unknown");
    expect(s.unvouched()).toBe(false);
    expect(s.cacheFields().spaceList!.opaque).toBeUndefined();
    expect("spaceListVouch" in s.cacheFields()).toBe(false);
  });

  it("only an answer to its own nonce vouches: an old answer, its own question, or a refused list don't", async () => {
    const s = new SpaceListSync(crypto(), async () => {}, at);
    await s.receive(await dto(list(5)), local, { witnessedAll: true });
    expect(s.vouchState()).toBe("unvouched"); // a list exists: not the account's first device
    const nonce = s.cacheFields().spaceListChallenge!;
    const asked = s.cacheFields().spaceList!;
    expect(asked.opaque).toEqual({ [`device-check:${nonce}`]: { c: 1, at: at().toISOString() } });
    // An answer to some other (older) nonce, and the device's own question coming back: still unvouched.
    await s.receive(await dto({ ...asked, version: 7, opaque: { ...asked.opaque, "device-ack:old": { a: 1, v: 3, at: "x" } } }, 2), local, {
      witnessedAll: true,
    });
    expect(s.unvouched()).toBe(true);
    // An answer in a list older than one accepted is refused, and doesn't vouch.
    await s.receive(await dto(list(3, { [`device-ack:${nonce}`]: { a: 1, v: 3, at: "x" } }), 3), local, { witnessedAll: true });
    expect(s.unvouched()).toBe(true);
    // Nor does one from an app that doesn't say since when that device trusts itself (0.1.47 and before), or one that says so
    // without what that device had then.
    await s.receive(await dto(list(8, { [`device-ack:${nonce}`]: { a: 1, v: 2, at: "x" } }), 4), local, { witnessedAll: true });
    expect(s.unvouched()).toBe(true);
    await s.receive(await dto(list(9, { [`device-ack:${nonce}`]: { a: 1, v: 3, at: "y", s: at().toISOString() } }), 5), local, { witnessedAll: true });
    expect(s.unvouched()).toBe(true);
    await s.receive(await dto(list(10, { [`device-ack:${nonce}`]: { a: 1, v: 3, at: "z" } }), 6), local, { witnessedAll: true });
    expect(s.vouchState()).toBe("vouched");
    expect(s.cacheFields().spaceListChallenge).toBeUndefined();
  });

  it("a vouched device answers a question, also one in a list it refuses as older, and an unvouched one never does", async () => {
    const v = new SpaceListSync(crypto(), async () => {}, at);
    v.load({ userId: A, teams: [], sealedKeys: [], spaceListReceived: true, spaceListVersion: 10, spaceListRevision: 1, spaceList: list(10) });
    await v.receive(await dto(list(4, { "device-check:n1": { c: 1, at: "x" } }), 2), local, { witnessedAll: false });
    expect(v.lastError()?.code).toBe("space_list_rollback");
    // In use since before apps noted when they took themselves for the first device: it says since when it does, and what it had.
    const since = at().toISOString();
    expect(v.cacheFields().spaceList!.opaque?.["device-ack:n1"]).toEqual({ a: 1, v: 3, at: since, s: since });
    expect(v.cacheFields().spaceList!.opaque?.[`device-since:${since}`]).toEqual({ at: since, k: { t1: "e--" } });
    expect(v.cacheFields().pendingSpaceList).toBe(true);

    const u = new SpaceListSync(crypto(), async () => {}, at);
    await u.receive(await dto(list(4, { "device-check:n2": { c: 1, at: "x" } })), local, { witnessedAll: false });
    expect(u.unvouched()).toBe(true);
    expect(u.cacheFields().spaceList!.opaque?.["device-ack:n2"]).toBeUndefined();
  });

  it("no list on the server: the first device vouches for itself only when it witnessed every confirmed team", async () => {
    const first = new SpaceListSync(crypto(), async () => {}, at);
    await first.receive(null, local, { witnessedAll: true });
    expect(first.vouchState()).toBe("vouched");
    const withheld = new SpaceListSync(crypto(), async () => {}, at);
    await withheld.receive(null, local, { witnessedAll: false });
    expect(withheld.vouchState()).toBe("unvouched");
  });

  it("an older list in the answer to a refused upload ends that trust too; one with only later or own entries doesn't", async () => {
    const day = (d: number) => `2026-12-${d}T00:00:00.000Z`;
    const uploads = async (entries: SpaceList["entries"]) => {
      const s = new SpaceListSync(crypto(), async () => {}, at);
      await s.receive(null, local, { witnessedAll: true });
      s.set("mine", { state: "known", kind: "team" });
      const current = await dto({ version: 9, entries }, 4);
      const refuse = async () => {
        throw new ApiError("conflict", "x", 409, { code: "conflict", message: "x", current }, true);
      };
      expect(await s.uploadOnce(refuse)).toBe("retry");
      return s.vouchState();
    };
    expect(await uploads({ t1: { state: "known", kind: "team", at: day(10) } })).toBe("unvouched");
    expect(await uploads({ t1: { state: "known", kind: "team", at: day(21) }, mine: { state: "known", kind: "team", at: day(10) } })).toBe("vouched");
  });
});

describe("hostile server: the old account key after a change that replaced the signing key (signing-key rotation)", () => {
  const openFlagged = (w: World, userId: string): Promise<VaultAccount> =>
    VaultAccount.open({
      signedRosters: true,
      rotateSignKey: true,
      api: w.server.client(userId),
      storage: new MemoryStorage(),
      userId,
      accountKey: w.keys[userId]!,
      accountKeyVersion: w.server.user(userId).accountKeyVersion,
      userKeys: w.server.user(userId).keys,
    });

  it("the old account key's holder can't get a new team key: a forged encryption key signed with the old signing key is refused", async () => {
    const w = world();
    const a = await openFlagged(w, A);
    const b = await openFlagged(w, B);
    const teamId = await a.createTeam("Ops");
    await joinSigned(a, b, B, teamId);
    // Whoever had B's old account key holds B's old signing key too.
    const old = await openSignKeys(w.keys[B]!, w.server.user(B).keys as { signPublicKey: string; signPrivateKeyEnc: string });
    const before = w.server.user(B).keys!;
    const r = await rotateAccountKey({
      api: w.server.client(B),
      userId: B,
      email: EMAIL[B]!,
      accountKey: w.keys[B]!,
      accountKeyVersion: w.server.user(B).accountKeyVersion,
      askAgainMs: 0,
      password: "correct horse battery staple",
      kdf: { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 },
      currentAuthKey: "x".repeat(43),
      userKeys: before,
      held: () => b.heldForRotation(),
      rotateSignKey: true,
      recordFormerSignKey: (k) => b.addFormerSignKey(k),
      handovers: (next, oldSign) => b.handoverLists(next, oldSign),
    });
    expect(r.userKeys.signPublicKey).not.toBe(before.signPublicKey);
    // B is no admin: nothing is handed over.
    expect(w.server.keyRotationCommits[0]!.body.handovers).toBeUndefined();

    // The server serves, for B, an encryption key the old key holder made, vouched for by the old (listed) signing key.
    const forged = generateKeyPair();
    w.server.user(B).keys = { ...r.userKeys, signPublicKey: before.signPublicKey!, publicKey: toB64url(forged.publicKey), keySig: signEncryptionKey(old, B, forged.publicKey) };
    const from = w.server.calls.length;
    await a.sync();
    expect(a.team(teamId)!.lastError?.code).toBe(MEMBER_REKEY_NEEDED);
    expect(w.server.calls.slice(from).filter((c) => c.startsWith(A) && c.includes("rotateTeam"))).toEqual([]);
    expect(w.server.team(teamId).space.keyVersion).toBe(1);
    // Nor is there anything to re-confirm: the signing key served is the one the list already holds.
    await expect(a.reconfirm(teamId, B)).rejects.toMatchObject({ code: ROSTER_INVALID });
    expect(w.server.team(teamId).space.keyVersion).toBe(1);
  });
});

describe("hostile server: the space list left out of the answer (security review 2026-12-21, finding 2)", () => {
  it("an admin's new device takes no old team key, and says the list is missing", async () => {
    const { w, a, teamId } = await team3();
    const before = snapshot(w, teamId, A);
    await a.remove(teamId, B);
    await a.sync();
    replay(w, teamId, A, before);
    w.server.spaceLists = false;
    const from = w.server.team(teamId).space.writeSpaces.length;
    const a2 = await openSigned(w, A);
    await a2.sync();
    expect(a2.team(teamId)).toBeUndefined();
    expect(a2.spaceListError()?.code).toBe(SPACE_LIST_MISSING);
    await tryWrite(a2, teamId);
    expect(writesUnder(w, teamId, from, 1)).toEqual([]);
  });

  it("a member's new device stays unvouched when an older list follows", async () => {
    const { w, a, c, teamId } = await team3();
    const before = snapshot(w, teamId, C);
    await a.remove(teamId, B);
    await c.sync();
    replay(w, teamId, C, before);
    w.server.spaceLists = false;
    const from = w.server.team(teamId).space.writeSpaces.length;
    const c2 = await openSigned(w, C);
    await c2.sync();
    w.server.spaceLists = true;
    await c2.sync();
    await c2.sync();
    expect(c2.deviceUnvouched()).toBe(true);
    expect(c2.team(teamId)).toBeUndefined();
    await tryWrite(c2, teamId);
    expect(writesUnder(w, teamId, from, 1)).toEqual([]);
  });

  it("a new device takes no team key from the team list alone, before any space list", async () => {
    const { w, a, teamId } = await team3();
    const before = snapshot(w, teamId, A);
    await a.remove(teamId, B);
    await a.sync();
    replay(w, teamId, A, before);
    const a2 = await openSigned(w, A);
    await a2.invites();
    expect(internals(a2).spaces.get(teamId)!.keys.size).toBe(0);
    await a2.sync();
    expect(a2.deviceUnvouched()).toBe(true);
    expect(a2.team(teamId)).toBeUndefined();
  });

  it("a device that already holds the team keeps working while the list is missing", async () => {
    const { w, a, teamId } = await team3();
    w.server.spaceLists = false;
    await a.sync();
    expect(a.team(teamId)!.vault.items()).toHaveLength(1);
    expect(a.spaceListError()?.code).toBe(SPACE_LIST_MISSING);
    w.server.spaceLists = true;
    await a.sync();
    expect(a.spaceListError()).toBeNull();
  });
});
