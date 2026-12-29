import { describe, expect, it, vi } from "vitest";
import {
  createSignKeys,
  createTeamKey,
  decrypt,
  decryptAnyRoster,
  decryptSpaceList,
  decryptTeamItem,
  encryptTeamItem,
  decryptTeamRoster,
  encryptSignedRoster,
  encryptSpaceList,
  encryptTeamName,
  fingerprint,
  fromB64url,
  fromUtf8,
  generateKey,
  generateKeyPair,
  newItemPayload,
  openTeamKey,
  openUserKeys,
  rosterHash,
  safetyNumber,
  sealTeamKey,
  signEncryptionKey,
  signKeyHash,
  signRoster,
  teamKeyAnchor,
  toB64url,
  utf8,
  verifyEncryptionKey,
  verifyRosterStep,
  wrapTeamKeyLink,
  type ItemPayload,
  type SignedRoster,
  type TeamNotes,
  safetyQrPayload,
  halfIndex,
} from "@vault/core";
import { ApiError, type UserKeysDto } from "@vault/api-client";
import {
  ADMIN_CANT_CHECK,
  CHECK_REQUIRED,
  CONFIRM_NOT_STARTED,
  CONFLICT_FIELD,
  FIRST_LIST_BLOCKED,
  MEMBER_CHECK_NEEDED,
  MEMBER_REKEY_NEEDED,
  RECONFIRM_NEEDED,
  MemoryStorage,
  REMOVAL_UNFINISHED,
  ROSTER_INVALID,
  ROSTER_UNTRUSTED,
  StaleKeyError,
  Vault,
  spaceApi,
  teamCrypto,
  SIGN_KEY_MISMATCH,
  SIGN_KEYS_UNAVAILABLE,
  assertSignKeyKept,
  SIGNED_ROSTERS_OFF,
  TEAM_KEY_ANCHOR_MISMATCH,
  TEAM_KEY_UNTRUSTED,
  TEAM_TRUST_CONFLICT,
  TRUSTED_MEMBER_MISSING,
  DEPARTURE_UNCONFIRMED,
  USER_KEYS_CHANGED,
  rotateAccountKey,
  VaultAccount,
  VaultLockedError,
  type AccountApi,
  type CheckSession,
  OLDER_KEY_RESTORE_MESSAGE,
  NO_TEAM_ACCESS_MESSAGE,
} from "../src/index.js";
import { addRemovals } from "../src/rotation.js";
import type { TeamSpace } from "../src/team-space.js";
import { FakeApi, FakeServer } from "./fake-api.js";
import { newestList } from "./newest-list.js";

const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const C = "0190a0a0-0000-7000-8000-0000000000c3";
const T = "0190a0a0-0000-7000-8000-0000000000f1";
const D = "0190a0a0-0000-7000-8000-0000000000d4";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [C]: "c@example.com", [D]: "d@example.com" };

const login = (name: string, extra: Partial<Parameters<typeof newItemPayload>[0]> = {}): ItemPayload =>
  newItemPayload({ name, ...extra });

type World = { server: FakeServer; keys: Record<string, Uint8Array> };

/**
 * The QR `them`'s device shows in their check with `me`: their own half of the pair's number (keys as served).
 * `checksMemberOf`: `them` is an admin of that team who checks with a member, so their half is tied to its newest list.
 */
async function qrOf(w: World, them: string, me: string, checksMemberOf?: string): Promise<string> {
  const party = (id: string) => ({ userId: id, key: fromB64url(w.server.user(id).keys!.signPublicKey!) });
  const theirs = checksMemberOf ? { ...party(them), list: await newestList(w.server, checksMemberOf, them, w.keys[them]!) } : party(them);
  return safetyQrPayload(await safetyNumber(party(me), theirs), halfIndex(party(them), party(me)));
}

function world(): World {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, B, C, D]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  return { server, keys };
}

/**
 * A release-A device (signed member lists off; `openSigned` below has them on). `writeTeamAnchors` left out takes
 * the account's default (on); pass `false` to keep anchors hand-written.
 */
function open(w: World, userId: string, storage = new MemoryStorage(), writeTeamAnchors?: boolean): Promise<VaultAccount> {
  return VaultAccount.open({
    signedRosters: false,
    ...(writeTeamAnchors === undefined ? {} : { writeTeamAnchors }),
    api: w.server.client(userId),
    storage,
    userId,
    accountKey: w.keys[userId]!,
    userKeys: w.server.user(userId).keys,
  });
}

/** `open` under another name, for a describe that shadows `open` with its own default. */
const openAccount = open;

/** `member` accepts an invite to `teamId` and `admin` confirms them; both then sync. */
async function join(admin: VaultAccount, member: VaultAccount, memberId: string, teamId: string): Promise<void> {
  await admin.invite(teamId, EMAIL[memberId]!);
  const invite = (await member.invites()).find((i) => i.teamId === teamId)!;
  await member.acceptInvite(invite.id);
  const c = await admin.confirm(teamId, memberId);
  await c.commit();
  await admin.sync();
  await member.sync();
}

const names = (items: readonly { payload: ItemPayload; deletedAt?: string | null }[]) =>
  items.map((i) => i.payload.name).sort();

const rotateCalls = (w: World, userId: string) => w.server.calls.filter((c) => c.startsWith(`${userId} rotateTeam`)).length;

/** The team key of `version` as `userId` opens it from what the server holds for them. */
async function serverKey(w: World, teamId: string, userId: string, version: number): Promise<Uint8Array> {
  const keys = await openUserKeys(w.keys[userId]!, w.server.user(userId).keys!);
  return openTeamKey(keys, w.server.team(teamId).members.get(userId)!.wrappedTeamKey!, { teamId, keyVersion: version }, userId);
}

/**
 * What a hostile server can do on its own: a team key of its own at `version`, sealed to every
 * confirmed member's real public key, posing as the next rotation.
 */
async function forgeKey(w: World, teamId: string, version: number): Promise<Uint8Array> {
  const t = w.server.team(teamId);
  const key = createTeamKey();
  for (const [id, m] of t.members) {
    if (m.status !== "confirmed") continue;
    m.wrappedTeamKey = await sealTeamKey(key, fromB64url(w.server.user(id).keys!.publicKey), { teamId, keyVersion: version }, id);
  }
  t.space.keyVersion = version;
  return key;
}

const sealedVersions = (s: MemoryStorage, userId: string, teamId: string) =>
  s
    .teamsSnapshot(userId)!
    .sealedKeys.filter((k) => k.teamId === teamId)
    .map((k) => k.keyVersion)
    .sort();

const MISMATCH = "A member's key doesn't match the one confirmed — rotation stopped";

describe("VaultAccount", () => {
  describe("keys", () => {
    it("creates and uploads a missing keypair on open, and opens it from then on", async () => {
      const w = world();
      const a = await open(w, A);
      expect(w.server.calls.filter((c) => c === `${A} putUserKeys`)).toHaveLength(1);
      const dto = w.server.user(A).keys!;
      const keys = await openUserKeys(w.keys[A]!, dto);
      expect(await a.myFingerprint()).toBe(await fingerprint(keys.publicKey));

      const again = await open(w, A);
      expect(w.server.calls.filter((c) => c === `${A} putUserKeys`)).toHaveLength(1);
      expect(await again.myFingerprint()).toBe(await a.myFingerprint());
    });

    it("userKeysDto is the keypair upload in use (the one it created, to cache for an offline unlock)", async () => {
      const w = world();
      const a = await open(w, A);
      expect(a.userKeysDto()).toEqual(w.server.user(A).keys);
      const again = await VaultAccount.open({
        api: w.server.client(A),
        storage: new MemoryStorage(),
        userId: A,
        accountKey: w.keys[A]!,
        userKeys: a.userKeysDto(),
      });
      expect(await again.myFingerprint()).toBe(await a.myFingerprint());
    });
  });

  describe("signing keys", () => {
    const putSignKeyCalls = (w: World, userId: string) => w.server.calls.filter((c) => c === `${userId} putSignKey`).length;

    it("uploads a signing key on the first open only, and exposes it while unlocked", async () => {
      const w = world();
      const a = await open(w, A);
      expect(putSignKeyCalls(w, A)).toBe(1);
      const stored = w.server.user(A).keys!;
      expect(stored.signPublicKey).toBe(toB64url(a.signKeys().publicKey));
      expect(a.userKeysDto()).toEqual(stored);

      const again = await open(w, A);
      expect(putSignKeyCalls(w, A)).toBe(1);
      expect(again.signKeys().publicKey).toEqual(a.signKeys().publicKey);
      expect(a.signedRosters).toBe(false);
    });

    it("signKeys throws while locked and is back after unlock, without another upload", async () => {
      const w = world();
      const a = await open(w, A);
      const pub = a.signKeys().publicKey.slice();
      a.lock();
      expect(() => a.signKeys()).toThrow(VaultLockedError);
      await a.unlock(w.keys[A]!, null);
      expect(a.signKeys().publicKey).toEqual(pub);
      expect(putSignKeyCalls(w, A)).toBe(1);
    });

    /** An account from before signing keys (its keypair only), opened while the signing key's upload fails. */
    async function withoutSignKey(w: World) {
      const first = await open(w, A);
      const dto = first.userKeysDto();
      first.lock();
      const keysOnly = { publicKey: dto.publicKey, privateKeyEnc: dto.privateKeyEnc };
      w.server.user(A).keys = keysOnly;
      w.server.failSignKeyPuts = 1;
      const a = await VaultAccount.open({ api: w.server.client(A), storage: new MemoryStorage(), userId: A, accountKey: w.keys[A]!, userKeys: keysOnly });
      expect(() => a.signKeys()).toThrow(expect.objectContaining({ code: SIGN_KEYS_UNAVAILABLE }));
      return { a, keysOnly };
    }

    it("an account that has a keypair but no signing key gets one on unlock", async () => {
      const w = world();
      const { a, keysOnly } = await withoutSignKey(w);
      a.lock();
      await a.unlock(w.keys[A]!, keysOnly);
      expect(putSignKeyCalls(w, A)).toBe(3);
      expect(w.server.user(A).keys!.signPublicKey).toBe(toB64url(a.signKeys().publicKey));
    });

    it("a server answer that drops the signing key this device had is sign_key_mismatch on unlock (nothing uploaded)", async () => {
      const w = world();
      const a = await open(w, A);
      const dto = a.userKeysDto();
      const keysOnly = { publicKey: dto.publicKey, privateKeyEnc: dto.privateKeyEnc };
      a.lock();
      await expect(a.unlock(w.keys[A]!, keysOnly)).rejects.toMatchObject({ code: SIGN_KEY_MISMATCH });
      expect(putSignKeyCalls(w, A)).toBe(1);
      expect(() => assertSignKeyKept(dto, keysOnly)).toThrow(expect.objectContaining({ code: SIGN_KEY_MISMATCH }));
      expect(() => assertSignKeyKept(keysOnly, keysOnly)).not.toThrow();
      expect(() => assertSignKeyKept(null, keysOnly)).not.toThrow();
      expect(() => assertSignKeyKept(dto, dto)).not.toThrow();
    });

    it("the uploaded keySig verifies for the key this device opened, not one the server serves", async () => {
      const w = world();
      w.server.memberKeyOverride.set(A, toB64url(generateKeyPair().publicKey));
      const a = await open(w, A);
      const body = w.server.signKeyBodies.find((b) => b.userId === A)!.body;
      const own = await openUserKeys(w.keys[A]!, w.server.user(A).keys!);
      expect(verifyEncryptionKey(fromB64url(body.signPublicKey), A, own.publicKey, body.keySig)).toBe(true);
      expect(verifyEncryptionKey(fromB64url(body.signPublicKey), A, fromB64url(w.server.memberKeyOverride.get(A)!), body.keySig)).toBe(false);
      expect(a.signKeys().publicKey).toEqual(fromB64url(body.signPublicKey));
    });

    /** What a hostile server can hand back: a signing key of the account's own key, vouching for another encryption key. */
    async function swappedSignKey(w: World): Promise<UserKeysDto> {
      const mine = w.server.user(A).keys!;
      const forged = await createSignKeys(w.keys[A]!);
      return { ...mine, ...forged.upload, keySig: signEncryptionKey(forged.keys, A, generateKeyPair().publicKey) };
    }

    it("a signing key whose keySig does not vouch for this device's key is sign_key_mismatch, on open and unlock", async () => {
      const w = world();
      const a = await open(w, A);
      w.server.user(A).keys = await swappedSignKey(w);
      await expect(open(w, A)).rejects.toMatchObject({ code: SIGN_KEY_MISMATCH });
      a.lock();
      await expect(a.unlock(w.keys[A]!, w.server.user(A).keys)).rejects.toMatchObject({ code: SIGN_KEY_MISMATCH });
      expect(() => a.signKeys()).toThrow(VaultLockedError);
    });

    it("a signing key someone else's account key made leaves the vault open without one, but not on a device that had its own", async () => {
      const w = world();
      const had = await open(w, A);
      const other = await createSignKeys(w.keys[B]!);
      const keys = w.server.user(A).keys!;
      w.server.user(A).keys = { ...keys, ...other.upload, keySig: signEncryptionKey(other.keys, A, fromB64url(keys.publicKey)) };
      const a = await open(w, A);
      expect(a.signKeyNotOurs()).toBe(true);
      expect(() => a.signKeys()).toThrow(expect.objectContaining({ code: SIGN_KEY_MISMATCH }));
      // Still so after a lock: the key it knows is that one.
      a.lock();
      await a.unlock(w.keys[A]!, null);
      expect(a.signKeyNotOurs()).toBe(true);
      had.lock();
      await expect(had.unlock(w.keys[A]!, w.server.user(A).keys)).rejects.toMatchObject({ code: SIGN_KEY_MISMATCH });
    });

    it("a signing key upload that fails (not 409) does not fail unlock: signKeys is unavailable until a later unlock uploads", async () => {
      const w = world();
      const { a, keysOnly } = await withoutSignKey(w);
      a.lock();
      w.server.failSignKeyPuts = 1;
      await a.unlock(w.keys[A]!, keysOnly);
      expect(() => a.signKeys()).toThrow(expect.objectContaining({ code: SIGN_KEYS_UNAVAILABLE }));
      expect(w.server.user(A).keys).toEqual(keysOnly);
      expect(a.userKeysDto()).toEqual(keysOnly);

      a.lock();
      expect(() => a.signKeys()).toThrow(VaultLockedError);
      await a.unlock(w.keys[A]!, null);
      expect(a.signKeys().publicKey).toEqual(fromB64url(w.server.user(A).keys!.signPublicKey!));
    });

    it("an upload that loses to another device opens the stored signing key (reloaded) and checks it", async () => {
      const w = world();
      const first = await open(w, A);
      const full = w.server.user(A).keys!;
      const stale = { publicKey: full.publicKey, privateKeyEnc: full.privateKeyEnc };
      const base = { api: w.server.client(A), storage: new MemoryStorage(), userId: A, accountKey: w.keys[A]!, userKeys: stale };
      const second = await VaultAccount.open({ ...base, reloadUserKeys: async () => full });
      expect(second.signKeys().publicKey).toEqual(first.signKeys().publicKey);
      expect(second.userKeysDto()).toEqual(full);

      await expect(VaultAccount.open(base)).rejects.toMatchObject({ code: USER_KEYS_CHANGED });
      await expect(VaultAccount.open({ ...base, reloadUserKeys: async () => stale })).rejects.toMatchObject({ code: USER_KEYS_CHANGED });
      await expect(VaultAccount.open({ ...base, reloadUserKeys: async () => swappedSignKey(w) })).rejects.toMatchObject({
        code: SIGN_KEY_MISMATCH,
      });
      expect(w.server.user(A).keys).toEqual(full);
    });
  });

  it("a keypair upload that loses to another device uses that device's keys when it can get them", async () => {
    const w = world();
    const first = await open(w, A);
    const theirs = w.server.user(A).keys!;
    // A second device that still thinks the account has no keys.
    const base = { api: w.server.client(A), storage: new MemoryStorage(), userId: A, accountKey: w.keys[A]!, userKeys: null };
    const second = await VaultAccount.open({ ...base, reloadUserKeys: async () => theirs });
    expect(await second.myFingerprint()).toBe(await first.myFingerprint());
    await expect(VaultAccount.open(base)).rejects.toMatchObject({ code: USER_KEYS_CHANGED });
    await expect(VaultAccount.open({ ...base, reloadUserKeys: async () => null })).rejects.toMatchObject({
      code: USER_KEYS_CHANGED,
    });
    expect(w.server.user(A).keys).toEqual(theirs);
  });

  describe("joining", () => {
    it("a confirmed team shows up with its decrypted name; an accepted one does not", async () => {
      const w = world();
      const a = await open(w, A);
      const b = await open(w, B);
      const teamId = await a.createTeam("Ops team");
      expect(a.teams().map((t) => [t.name, t.role])).toEqual([["Ops team", "admin"]]);
      // The server holds no plaintext name. With a space, which encrypted text never has: three letters turn up in it by chance.
      expect(w.server.team(teamId).nameEnc).not.toContain("Ops team");

      await a.invite(teamId, EMAIL[B]!);
      const [invite] = await b.invites();
      expect(invite?.teamId).toBe(teamId);
      await b.acceptInvite(invite!.id);
      await b.sync();
      expect(b.teams()).toEqual([]);

      const confirm = await a.confirm(teamId, B);
      expect(confirm.fingerprint).toBe(await b.myFingerprint());
      await confirm.commit();
      await a.team(teamId)!.vault.saveItem(null, login("Shared"), null);
      await a.sync();

      await b.sync();
      expect(b.teams().map((t) => [t.id, t.name, t.role])).toEqual([[teamId, "Ops team", "member"]]);
      expect(names(b.team(teamId)!.vault.items())).toEqual(["Shared"]);
    });

    it("waitingTeams lists teams accepted but not confirmed yet, until the admin confirms", async () => {
      const w = world();
      const a = await open(w, A);
      const b = await open(w, B);
      const teamId = await a.createTeam("Ops");
      expect(b.waitingTeams()).toEqual([]);
      await a.invite(teamId, EMAIL[B]!);
      const [invite] = await b.invites();
      expect(b.waitingTeams()).toEqual([]);
      await b.acceptInvite(invite!.id);
      expect(b.waitingTeams()).toEqual([teamId]);
      expect(b.teams()).toEqual([]);
      await (await a.confirm(teamId, B)).commit();
      await b.sync();
      expect(b.waitingTeams()).toEqual([]);
      expect(b.teams().map((t) => t.id)).toEqual([teamId]);
    });

    it("leave wipes the team locally at once", async () => {
      const w = world();
      const a = await open(w, A);
      const storageB = new MemoryStorage();
      const b = await open(w, B, storageB);
      const teamId = await a.createTeam("Ops");
      await join(a, b, B, teamId);
      expect(storageB.snapshot(B, teamId)).not.toBeNull();
      await b.leave(teamId);
      expect(b.teams()).toEqual([]);
      expect(storageB.snapshot(B, teamId)).toBeNull();
      expect(w.server.team(teamId).members.has(B)).toBe(false);
    });
  });

  describe("removal", () => {
    it("a team missing from the personal sync is wiped before the change is shown", async () => {
      const w = world();
      const a = await open(w, A);
      const storageB = new MemoryStorage();
      const b = await open(w, B, storageB);
      const teamId = await a.createTeam("Ops");
      await join(a, b, B, teamId);
      await a.team(teamId)!.vault.saveItem(null, login("Secret"), null);
      await a.sync();
      await b.sync();
      const vault = b.team(teamId)!.vault;
      expect(names(vault.items())).toEqual(["Secret"]);

      w.server.removeMember(teamId, B);
      const seen: boolean[] = [];
      const check = () => seen.push(storageB.snapshot(B, teamId) === null && !b.teams().some((t) => t.id === teamId));
      b.subscribe(check);
      vault.subscribe(check);
      await b.sync();
      expect(b.teams()).toEqual([]);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(Boolean)).toBe(true);
      expect(vault.isClosed()).toBe(true);
      expect(() => vault.items()).toThrow(VaultLockedError);
      expect(await storageB.listSpaces(B)).toEqual(["personal"]);
      expect(storageB.teamsSnapshot(B)!.sealedKeys.filter((k) => k.teamId === teamId)).toEqual([]);
    });

    it("on the first sync after loading a cache that still holds the team, it is wiped before any listener fires (Review Focus 3)", async () => {
      const w = world();
      const a = await open(w, A);
      const storageB = new MemoryStorage();
      const b = await open(w, B, storageB);
      const teamId = await a.createTeam("Ops");
      await join(a, b, B, teamId);
      await a.team(teamId)!.vault.saveItem(null, login("Secret"), null);
      await a.sync();
      await b.sync();
      b.lock();

      // Removed while this device was away.
      w.server.removeMember(teamId, B);
      const b2 = await open(w, B, storageB);
      // Offline, the cache still shows it.
      const vault = b2.team(teamId)!.vault;
      expect(names(vault.items())).toEqual(["Secret"]);

      let answered = false;
      w.server.user(B).personal.syncGate = async () => {
        answered = true;
      };
      const seen: { slot: boolean; listed: boolean; sealed: boolean }[] = [];
      const check = () => {
        if (!answered) return;
        seen.push({
          slot: storageB.snapshot(B, teamId) !== null,
          listed: b2.teams().some((t) => t.id === teamId),
          sealed: storageB.teamsSnapshot(B)!.sealedKeys.some((k) => k.teamId === teamId),
        });
      };
      b2.subscribe(check);
      b2.personal.subscribe(check);
      vault.subscribe(check);
      await b2.sync();

      expect(seen.length).toBeGreaterThan(0);
      expect(seen).toEqual(seen.map(() => ({ slot: false, listed: false, sealed: false })));
      expect(b2.teams()).toEqual([]);
      expect(() => vault.items()).toThrow(VaultLockedError);
      expect(await storageB.listSpaces(B)).toEqual(["personal"]);
    });
  });

  describe("rotation", () => {
    /** A (admin) with B and C confirmed, and items "One" (live) and "Two" (trashed) and a folder. */
    async function team3() {
      const w = world();
      const storageA = new MemoryStorage();
      const a = await open(w, A, storageA);
      const b = await open(w, B);
      const storageC = new MemoryStorage();
      const c = await open(w, C, storageC);
      const teamId = await a.createTeam("Ops");
      await join(a, b, B, teamId);
      await join(a, c, C, teamId);
      const v = a.team(teamId)!.vault;
      const folder = await v.saveFolder(null, "Folder", null);
      const one = await v.saveItem(null, login("One"), folder);
      const two = await v.saveItem(null, login("Two"), null);
      await v.deleteItem(two);
      await a.sync();
      await c.sync();
      return { w, a, b, c, storageA, storageC, teamId, one, two };
    }

    it("an admin's sync with rotationPending rotates: new key for the rest, notes list every item, trash too", async () => {
      const { w, a, b, c, teamId, one, two } = await team3();
      const before = w.server.team(teamId).space.itemRows.get(one)!.wrappedItemKey;
      w.server.removeMember(teamId, B);
      await a.sync();

      const t = w.server.team(teamId);
      expect(t.space.keyVersion).toBe(2);
      expect(t.rotationPending).toBe(false);
      expect(t.space.itemRows.get(one)!.wrappedItemKey).not.toBe(before);
      expect(a.team(teamId)!.rotationPending).toBe(false);
      expect(a.team(teamId)!.lastError).toBeNull();
      expect(names(a.team(teamId)!.vault.items())).toEqual(["One", "Two"]);
      expect(a.team(teamId)!.vault.folders().map((f) => f.name)).toEqual(["Folder"]);
      expect(a.team(teamId)!.name).toBe("Ops");
      const notes = await a.notes(teamId);
      expect(notes.removals).toEqual([{ email: EMAIL[B], at: expect.any(String), itemIds: [one, two].sort(), done: [] }]);

      // The remaining member gets the new key; the removed one loses the team.
      await c.sync();
      expect(c.team(teamId)!.vault.status().lastError).toBeNull();
      expect(names(c.team(teamId)!.vault.items())).toEqual(["One", "Two"]);
      await b.sync();
      expect(b.teams()).toEqual([]);

      // The new key opens the rows; it was sealed to C.
      const sealed = t.members.get(C)!.wrappedTeamKey!;
      const cKeys = await openUserKeys(w.keys[C]!, w.server.user(C).keys!);
      const key2 = await openTeamKey(cKeys, sealed, { teamId, keyVersion: 2 }, C);
      const row = t.space.itemRows.get(one)!;
      const p = await decryptTeamItem(key2, { teamId, keyVersion: 2 }, one, row.wrappedItemKey, row.payloadEnc);
      expect(p.name).toBe("One");
    });

    it("after the rotation, a server serving an item's pre-rotation row can't roll it back on a member's device", async () => {
      const { w, a, c, teamId, one } = await team3();
      const space = w.server.team(teamId).space;
      const before = structuredClone(space.itemRows.get(one)!);
      w.server.removeMember(teamId, B);
      await a.sync();
      await c.sync();
      expect(space.keyVersion).toBe(2);
      expect(names(c.team(teamId)!.vault.items())).toEqual(["One", "Two"]);
      // The server puts back the row from before the rotation (opens only under key 1, which C still keeps).
      const current = c.team(teamId)!.vault.items().find((i) => i.id === one)!.version;
      space.itemRows.set(one, { ...before, revision: ++space.revision });
      await c.sync();
      // C keeps the copy it has under the current key.
      expect(names(c.team(teamId)!.vault.items())).toEqual(["One", "Two"]);
      expect(c.team(teamId)!.vault.items().find((i) => i.id === one)!.version).toBe(current);
    });

    it("a later rotation never re-encrypts a pre-rotation row the server put back", async () => {
      const { w, a, c, teamId, one } = await team3();
      const space = w.server.team(teamId).space;
      const before = structuredClone(space.itemRows.get(one)!);
      w.server.removeMember(teamId, B);
      await a.sync();
      await c.sync();
      space.itemRows.set(one, { ...before, revision: ++space.revision });
      // C goes too: the admin's own current copy moves to the new key, never the stale row.
      const reread = vi.spyOn(a.team(teamId)!.vault, "serverRows");
      w.server.removeMember(teamId, C);
      await a.sync();
      expect(space.keyVersion).toBe(3);
      expect(reread.mock.results.length).toBeGreaterThan(0);
      for (const r of reread.mock.results) {
        expect((r.value as ReturnType<typeof a.personal.serverRows>).items.map((i) => i.payloadEnc)).not.toContain(before.payloadEnc);
      }
      expect(names(a.team(teamId)!.vault.items())).toEqual(["One", "Two"]);
      expect(a.team(teamId)!.lastError).toBeNull();
    });

    it("a server that loses a row after serving its pre-rotation copy can't get it uploaded again as current", async () => {
      for (const restart of [false, true]) {
        const { w, a, c, storageC, teamId, one } = await team3();
        const space = w.server.team(teamId).space;
        const before = structuredClone(space.itemRows.get(one)!);
        w.server.removeMember(teamId, B);
        await a.sync();
        await c.sync();
        const current = space.itemRows.get(one)!.payloadEnc;
        space.itemRows.set(one, { ...before, revision: ++space.revision });
        await c.sync();
        await c.team(teamId)!.vault.idle();
        let device = c;
        if (restart) {
          c.close();
          device = await open(w, C, storageC);
        }
        space.itemRows.delete(one);
        space.epoch = "epoch-other";
        await device.sync();
        await device.sync();
        // What goes back is the copy this device holds under the current key.
        expect(space.itemRows.get(one)!.payloadEnc).toBe(current);
        expect(current).not.toBe(before.payloadEnc);
        expect(names(device.team(teamId)!.vault.items())).toEqual(["One", "Two"]);
        device.close();
      }
    });

    it("rows the server says it lost from before a key change wait for the user instead of going out under the new key", async () => {
      const { w, a, c, teamId, one } = await team3();
      const space = w.server.team(teamId).space;
      w.server.removeMember(teamId, B);
      await a.sync();
      expect(space.keyVersion).toBe(2);
      // C last pulled under key 1. The server "loses" a row and claims a restore.
      space.itemRows.delete(one);
      space.epoch = "epoch-other";
      await c.sync();
      await c.sync();
      const vault = c.team(teamId)!.vault;
      expect(space.itemRows.has(one)).toBe(false);
      expect(vault.rejected().map((r) => [r.id, r.message])).toEqual([[one, OLDER_KEY_RESTORE_MESSAGE]]);
      c.close();
    });

    it("a team pull answered after the key changed counts for nothing", async () => {
      const { w, a, c, teamId, two } = await team3();
      const vault = c.team(teamId)!.vault;
      // A copy of the trashed item under the old key, back from the trash: what a removed member could make.
      const old = { ...structuredClone(w.server.team(teamId).space.itemRows.get(two)!), deletedAt: null, revision: 1_000 };
      const api = (vault as unknown as { api: { sync: (...a: unknown[]) => Promise<{ items: unknown[] }> } }).api;
      const real = api.sync.bind(api);
      let first = true;
      api.sync = async (...args: unknown[]) => {
        if (!first) return real(...args);
        first = false;
        const res = await real(...args);
        // The answer is held until the device has the next key.
        w.server.removeMember(teamId, B);
        await a.sync();
        await (c as unknown as { refreshTeams(): Promise<unknown> }).refreshTeams();
        return { ...res, items: [...res.items, old] };
      };
      const live = () => names(vault.items().filter((i) => i.deletedAt === null));
      await vault.sync();
      expect(live()).toEqual(["One"]);
      await vault.sync();
      expect(live()).toEqual(["One"]);
      c.close();
    });

    it("a lock while the rows are re-encrypted stops the rotation, and no row is sent as unreadable", async () => {
      const { w, a, storageA, teamId } = await team3();
      const space = w.server.team(teamId).space;
      w.server.removeMember(teamId, B);
      const vault = a.team(teamId)!.vault;
      const real = vault.serverRows.bind(vault);
      let locked = false;
      vault.serverRows = () => {
        const rows = real();
        if (!locked) {
          locked = true;
          a.lock();
        }
        return rows;
      };
      await a.sync().catch(() => undefined);
      expect(locked).toBe(true);
      expect(space.keyVersion).toBe(1);
      const again = await open(w, A, storageA);
      await again.sync();
      expect(space.keyVersion).toBe(2);
      expect(names(again.team(teamId)!.vault.items())).toEqual(["One", "Two"]);
    });

    it("a row nobody can open doesn't stop the rotation", async () => {
      const { w, a, teamId, one } = await team3();
      const space = w.server.team(teamId).space;
      const row = space.itemRows.get(one)!;
      const never = "0190a0a0-0000-7000-8000-00000000dead";
      space.itemRows.set(never, { ...row, id: never, payloadEnc: row.wrappedItemKey, revision: ++space.revision });
      w.server.removeMember(teamId, B);
      await a.sync();
      expect(space.keyVersion).toBe(2);
      expect(names(a.team(teamId)!.vault.items())).toEqual(["One", "Two"]);
    });

    it("an item purged from the trash on the server doesn't keep the team from rotating", async () => {
      const { w, a, teamId, two } = await team3();
      const space = w.server.team(teamId).space;
      // Purged: this device synced past it, so no sync tells it.
      space.purgedRevision = space.itemRows.get(two)!.revision;
      space.itemRows.delete(two);
      w.server.removeMember(teamId, B);
      await a.sync();
      expect(a.team(teamId)!.lastError).toBeNull();
      expect(space.keyVersion).toBe(2);
      expect(names(a.team(teamId)!.vault.items())).toEqual(["One"]);
    });

    it("a rotation that gets one 409 resyncs, retries and keeps the edit that raced it", async () => {
      const { w, a, b, c, teamId, one } = await team3();
      void b;
      w.server.removeMember(teamId, B);
      w.server.rotateGate = async () => {
        w.server.rotateGate = null;
        // A member's edit lands between the admin's sync and the rotate call.
        const cv = c.team(teamId)!.vault;
        await cv.saveItem(one, login("One edited"), cv.items().find((i) => i.id === one)!.folderId);
        await cv.sync();
      };
      await a.sync();
      expect(rotateCalls(w, A)).toBe(2);
      expect(w.server.team(teamId).space.keyVersion).toBe(2);
      expect(a.team(teamId)!.vault.items().find((i) => i.id === one)!.payload.name).toBe("One edited");
      await c.sync();
      expect(c.team(teamId)!.vault.items().find((i) => i.id === one)!.payload.name).toBe("One edited");
    });

    it("after five 409s it gives up with a SyncError and leaves the team pending; a later sync rotates", async () => {
      const { w, a, teamId } = await team3();
      w.server.removeMember(teamId, B);
      w.server.failRotations = 100;
      await a.sync();
      expect(rotateCalls(w, A)).toBe(5);
      expect(w.server.team(teamId).space.keyVersion).toBe(1);
      expect(w.server.team(teamId).rotationPending).toBe(true);
      expect(a.team(teamId)!.rotationPending).toBe(true);
      expect(a.team(teamId)!.lastError?.code).toBe("conflict");

      w.server.failRotations = 0;
      await a.sync();
      expect(w.server.team(teamId).space.keyVersion).toBe(2);
      expect(a.team(teamId)!.lastError).toBeNull();
    });

    it("a rename takes only the name from the server's answer, never an older key version", async () => {
      const { w, a, teamId } = await team3();
      w.server.removeMember(teamId, B);
      await a.sync();
      expect(a.team(teamId)!.keyVersion).toBe(2);
      w.server.renameAnswer = (dto) => ({ ...dto, keyVersion: 1, nameEnc: "v1.x.y" });
      await a.rename(teamId, "Renamed");
      expect(a.team(teamId)).toMatchObject({ name: "Renamed", keyVersion: 2 });
      await a.team(teamId)!.vault.saveItem(null, login("After"), null);
      await a.sync();
      expect(a.team(teamId)!.vault.rejected()).toEqual([]);
    });

    it("rows that were asked for before a new key arrived don't count as rows under that key", async () => {
      const ref = (keyVersion: number) => ({ teamId: T, keyVersion });
      let during: (() => Promise<void>) | null = null;
      const api = {
        ...spaceApi(new FakeServer().client(A), T),
        sync: async () => {
          await during?.();
          return { revision: 1, epoch: "e", reset: false, items: [], folders: [] };
        },
      };
      const vault = await Vault.open({ api, storage: new MemoryStorage(), crypto: teamCrypto(createTeamKey(), ref(1)), spaceId: T, userId: A });
      during = () => vault.unlock(teamCrypto(createTeamKey(), ref(2)));
      await vault.sync();
      expect(() => vault.serverRows()).toThrow(StaleKeyError);
      during = null;
      await vault.sync();
      expect(vault.serverRows().items).toEqual([]);
    });

    it("the passwords to change never outgrow the team's items, however many people leave", () => {
      const ids = ["i1", "i2", "i3"];
      let notes: TeamNotes = { removals: [] };
      for (let n = 0; n < 50; n++) notes = addRemovals(notes, [{ email: `u${n}@example.com`, at: `t${n}` }], ids.slice(0, 2), ids);
      // Each item once, for the last one who could see it.
      expect(notes.removals).toEqual([{ email: "u49@example.com", at: "t49", itemIds: ["i1", "i2"], done: [] }]);
      // An item only an earlier removal lists (now in the trash) stays with it; ticked-off and purged ones go.
      const before = { removals: [{ email: "x", at: "t", itemIds: ["i1", "i2", "i3", "gone"], done: ["i2"] }] };
      expect(addRemovals(before, [{ email: "y", at: "u" }], ["i1"], ids).removals).toEqual([
        { email: "x", at: "t", itemIds: ["i3"], done: [] },
        { email: "y", at: "u", itemIds: ["i1"], done: [] },
      ]);
    });

    it("an admin empties the team's trash for good", async () => {
      const { w, a, c, teamId, one, two } = await team3();
      await a.sync();
      expect(w.server.team(teamId).space.itemRows.has(two)).toBe(true);
      expect(await a.emptyTrash(teamId)).toBe(1);
      expect([...w.server.team(teamId).space.itemRows.keys()]).toEqual([one]);
      expect(a.team(teamId)!.vault.items().map((i) => i.id)).toEqual([one]);
      await c.sync();
      expect(c.team(teamId)!.vault.items().map((i) => i.id)).toEqual([one]);
      await expect(c.emptyTrash(teamId)).rejects.toMatchObject({ code: "not_found" });
    });

    it("two triggers at once rotate a team only once", async () => {
      const { w, a, teamId } = await team3();
      w.server.removeMember(teamId, B);
      await a.personal.sync(); // sees rotationPending
      await Promise.all([a.rotate(teamId), a.rotate(teamId), a.sync()]);
      expect(rotateCalls(w, A)).toBe(1);
      expect(w.server.team(teamId).space.keyVersion).toBe(2);
      expect(a.team(teamId)!.lastError).toBeNull();
    });

    it("a ticked-off item is listed again for the next person who leaves, and only for them", async () => {
      const { w, a, teamId, one, two } = await team3();
      w.server.removeMember(teamId, B);
      await a.sync();
      const first = await a.notes(teamId);
      await a.saveNotes(teamId, { removals: first.removals.map((r) => ({ ...r, done: [one] })) });

      w.server.removeMember(teamId, C);
      await a.sync();
      expect(w.server.team(teamId).space.keyVersion).toBe(3);
      const notes = await a.notes(teamId);
      expect(notes.removals).toEqual([
        { email: EMAIL[C], at: expect.any(String), itemIds: [one, two].sort(), done: [] },
      ]);
    });

    it("notes the server leaves out are kept, and never overwritten by a device that has none (security review 2026-12-23)", async () => {
      const { w, a, teamId } = await team3();
      w.server.removeMember(teamId, B);
      await a.sync();
      const { removals } = await a.notes(teamId);
      expect(removals).toHaveLength(1);
      const t = w.server.team(teamId);
      t.notesLeftOut = true;
      await a.sync();
      expect((await a.notes(teamId)).removals).toEqual(removals);
      // A device that never had them says so, and neither saves nor changes the key over them.
      const fresh = await open(w, A);
      await fresh.sync();
      await expect(fresh.notes(teamId)).rejects.toMatchObject({ code: "notes_unavailable" });
      await expect(fresh.saveNotes(teamId, { removals: [] })).rejects.toMatchObject({ code: "notes_unavailable" });
      const stored = t.notesEnc;
      w.server.removeMember(teamId, C);
      await fresh.sync();
      expect(t.space.keyVersion).toBe(2);
      expect(t.notesEnc).toBe(stored);
      t.notesLeftOut = false;
      await fresh.sync();
      expect(t.space.keyVersion).toBe(3);
      // The items B could see are listed under C now, who left later.
      expect((await fresh.notes(teamId)).removals.map((r) => r.email)).toEqual([EMAIL[C]]);
    });

    it("an edit queued under the old key survives a lock and a reload across the rotation (cached sealed keys)", async () => {
      const { w, a, c, storageC, teamId, one } = await team3();
      const cv = c.team(teamId)!.vault;
      await cv.saveItem(one, login("C offline edit"), cv.items().find((i) => i.id === one)!.folderId);
      expect(cv.status().pending).toBe(1);
      c.lock();

      w.server.removeMember(teamId, B);
      await a.sync();
      expect(w.server.team(teamId).space.keyVersion).toBe(2);

      const c2 = await open(w, C, storageC);
      await c2.sync();
      const v2 = c2.team(teamId)!.vault;
      expect(v2.rejected()).toEqual([]);
      expect(v2.status().pending).toBe(0);
      expect(v2.items().find((i) => i.id === one)!.payload.name).toBe("C offline edit");
      await a.sync();
      expect(a.team(teamId)!.vault.items().find((i) => i.id === one)!.payload.name).toBe("C offline edit");
    });
  });

  describe("hostile server: rotation seals only to the confirmed keys (roster)", () => {
    async function team3() {
      const w = world();
      const storageA = new MemoryStorage();
      const a = await open(w, A, storageA);
      const b = await open(w, B);
      const c = await open(w, C);
      const teamId = await a.createTeam("Ops");
      await join(a, b, B, teamId);
      await join(a, c, C, teamId);
      await a.team(teamId)!.vault.saveItem(null, login("One"), null);
      await a.sync();
      return { w, a, b, c, teamId, storageA };
    }

    it("confirm writes the exact key whose fingerprint was shown into the roster", async () => {
      const { w, teamId } = await team3();
      const key = await serverKey(w, teamId, A, 1);
      const roster = await decryptTeamRoster(key, { teamId, keyVersion: 1 }, w.server.team(teamId).rosterEnc!);
      expect(roster.members).toEqual([
        { userId: A, publicKey: w.server.user(A).keys!.publicKey },
        { userId: B, publicKey: w.server.user(B).keys!.publicKey },
        { userId: C, publicKey: w.server.user(C).keys!.publicKey },
      ]);
    });

    it("two admins confirming at once both end up in the roster (the stale one reloads and retries)", async () => {
      const { w, a, c, teamId } = await team3();
      await a.setRole(teamId, C, "admin");
      await c.sync();
      const d = await open(w, D);
      await a.invite(teamId, EMAIL[D]!);
      await d.acceptInvite((await d.invites())[0]!.id);
      const e = "0190a0a0-0000-7000-8000-0000000000e5";
      w.server.addUser(e, "e@example.com");
      w.keys[e] = generateKey();
      const eAcct = await open(w, e);
      await a.invite(teamId, "e@example.com");
      await eAcct.acceptInvite((await eAcct.invites())[0]!.id);
      const confirms = () => w.server.calls.filter((x) => x === `${A} confirmMember ${teamId}`).length;
      const byA = await a.confirm(teamId, D);
      await (await c.confirm(teamId, e)).commit();
      const before = confirms();
      await byA.commit(); // built on the roster before C's confirm: 409, then rebuilt
      expect(confirms() - before).toBe(2);
      const roster = await decryptTeamRoster(await serverKey(w, teamId, A, 1), { teamId, keyVersion: 1 }, w.server.team(teamId).rosterEnc!);
      expect(roster.members.map((m) => m.userId).sort()).toEqual([A, B, C, D, e].sort());
    });

    it("a member who changes keys during the check is not confirmed with the old key (security review 2026-12-21, finding 6)", async () => {
      const { w, a, teamId } = await team3();
      const d = await open(w, D);
      await a.invite(teamId, EMAIL[D]!);
      await d.acceptInvite((await d.invites())[0]!.id);
      const byA = await a.confirm(teamId, D);
      w.server.user(D).keys = { ...w.server.user(D).keys!, publicKey: toB64url(generateKeyPair().publicKey) };
      await expect(byA.commit()).rejects.toMatchObject({ code: "member_key_changed" });
      expect(w.server.team(teamId).members.get(D)!.status).toBe("accepted");
    });

    it("a public key the server substituted stops the rotation: no rotate call, a SyncError, still pending", async () => {
      const { w, a, teamId } = await team3();
      w.server.memberKeyOverride.set(C, toB64url(generateKeyPair().publicKey));
      w.server.removeMember(teamId, B);
      await a.sync();
      expect(rotateCalls(w, A)).toBe(0);
      expect(a.team(teamId)!.lastError).toMatchObject({ code: "member_key_mismatch", message: MISMATCH });
      expect(a.team(teamId)!.rotationPending).toBe(true);
      expect(w.server.team(teamId).rotationPending).toBe(true);
      expect(w.server.team(teamId).space.keyVersion).toBe(1);
    });

    it("a confirmed member the server injected stops the rotation", async () => {
      const { w, a, teamId } = await team3();
      await open(w, D); // D has a keypair, but no admin ever confirmed them
      w.server.team(teamId).members.set(D, { role: "member", status: "confirmed", wrappedTeamKey: null });
      w.server.removeMember(teamId, B);
      await a.sync();
      expect(rotateCalls(w, A)).toBe(0);
      expect(a.team(teamId)!.lastError).toMatchObject({ code: "member_key_mismatch", message: MISMATCH });
      expect(w.server.team(teamId).space.keyVersion).toBe(1);
    });

    it("a team without a roster refuses to rotate and asks to re-confirm", async () => {
      const { w, a, teamId } = await team3();
      w.server.team(teamId).rosterEnc = null;
      w.server.removeMember(teamId, B);
      await a.sync();
      expect(rotateCalls(w, A)).toBe(0);
      expect(a.team(teamId)!.lastError?.code).toBe("roster_missing");
      expect(a.team(teamId)!.lastError?.message).toMatch(/confirm/i);
    });

    it("a rotation that would leave the admin out of their own team is refused before anything is sent", async () => {
      const { w, a, teamId } = await team3();
      w.server.hideFromMembers.add(A);
      w.server.removeMember(teamId, B);
      await a.sync();
      expect(rotateCalls(w, A)).toBe(0);
      expect(a.team(teamId)!.lastError?.code).toBe("self_not_in_rotation");
      expect(a.team(teamId)!.rotationPending).toBe(true);
      expect(w.server.team(teamId).space.keyVersion).toBe(1);
    });

    it("after a rotation the admin keeps the sealed key it built, not the one the server answers with", async () => {
      const { w, a, teamId, storageA } = await team3();
      // The server hands back some other sealed key (here: C's), which A could never open.
      w.server.rotateGate = async () => {
        w.server.rotateGate = null;
        w.server.rotateResponseKey = w.server.team(teamId).members.get(C)!.wrappedTeamKey;
      };
      w.server.removeMember(teamId, B);
      await a.sync();
      expect(w.server.team(teamId).space.keyVersion).toBe(2);
      const built = w.server.team(teamId).members.get(A)!.wrappedTeamKey!;
      const cached = storageA.teamsSnapshot(A)!.sealedKeys.find((k) => k.teamId === teamId && k.keyVersion === 2);
      expect(cached?.wrappedTeamKey).toBe(built);
      expect(cached?.wrappedTeamKey).not.toBe(w.server.rotateResponseKey);
      // A lock and unlock opens the admin's own sealed key from the cache.
      a.lock();
      await a.unlock(w.keys[A]!, w.server.user(A).keys);
      expect(a.team(teamId)!.keyVersion).toBe(2);
      expect(a.team(teamId)!.lastError).toBeNull();
      expect(names(a.team(teamId)!.vault.items())).toEqual(["One"]);
    });

    /** The server drops the member but never marks the team rotation pending. */
    const hidePending = (w: World) => {
      w.server.removeMember = (teamId: string, userId: string) => {
        const t = w.server.team(teamId);
        t.members.delete(userId);
        t.space.revision++;
      };
    };

    it("removing a member rotates without them even when the server says no rotation is pending", async () => {
      const { w, a, teamId } = await team3();
      hidePending(w);
      await a.remove(teamId, B);
      expect(w.server.team(teamId).rotationPending).toBe(false);
      expect(rotateCalls(w, A)).toBe(1);
      expect(a.team(teamId)!.lastError).toBeNull();
      const key2 = await serverKey(w, teamId, C, 2);
      const roster = await decryptTeamRoster(key2, { teamId, keyVersion: 2 }, w.server.team(teamId).rosterEnc!);
      expect(roster.members.map((m) => m.userId).sort()).toEqual([A, C].sort());
      // Done: a later sync does not rotate again.
      await a.sync();
      expect(rotateCalls(w, A)).toBe(1);
    });

    it("a server that keeps a removed member listed stops the rotation: they never get the new key", async () => {
      const { w, a, teamId } = await team3();
      w.server.removeMember = () => undefined;
      await a.remove(teamId, B);
      expect(rotateCalls(w, A)).toBe(0);
      expect(a.team(teamId)!.lastError?.code).toBe("removed_member_listed");
      expect(w.server.team(teamId).space.keyVersion).toBe(1);
      // Still owed: every later sync stops the same way.
      await a.sync();
      expect(rotateCalls(w, A)).toBe(0);
      expect(a.team(teamId)!.lastError?.code).toBe("removed_member_listed");
    });

    it("a removal whose rotation failed is remembered across a reload and rotated on the next sync", async () => {
      const { w, a, teamId, storageA } = await team3();
      hidePending(w);
      w.server.rotateGate = async () => {
        throw new Error("offline");
      };
      await a.remove(teamId, B);
      expect(w.server.team(teamId).space.keyVersion).toBe(1);
      w.server.rotateGate = null;
      a.lock();
      const a2 = await open(w, A, storageA);
      await a2.sync();
      expect(w.server.team(teamId).space.keyVersion).toBe(2);
      const key2 = await serverKey(w, teamId, C, 2);
      const roster = await decryptTeamRoster(key2, { teamId, keyVersion: 2 }, w.server.team(teamId).rosterEnc!);
      expect(roster.members.map((m) => m.userId).sort()).toEqual([A, C].sort());
    });

    it("the honest rotation seals to the roster's keys and its new roster drops the removed member", async () => {
      const { w, a, teamId } = await team3();
      w.server.removeMember(teamId, B);
      await a.sync();
      expect(rotateCalls(w, A)).toBe(1);
      expect(a.team(teamId)!.lastError).toBeNull();
      const key2 = await serverKey(w, teamId, C, 2);
      const roster = await decryptTeamRoster(key2, { teamId, keyVersion: 2 }, w.server.team(teamId).rosterEnc!);
      expect(roster.members.map((m) => m.userId).sort()).toEqual([A, C].sort());
      expect(roster.members.find((m) => m.userId === C)!.publicKey).toBe(w.server.user(C).keys!.publicKey);
    });
  });

  describe("hostile server: a member only takes a new team key it can verify", () => {
    /** A (admin) and C (member) in a team with one item, both synced at key version 1. */
    async function pair() {
      const w = world();
      const a = await open(w, A);
      const storageC = new MemoryStorage();
      const c = await open(w, C, storageC);
      const teamId = await a.createTeam("Ops");
      await join(a, c, C, teamId);
      await a.team(teamId)!.vault.saveItem(null, login("One"), null);
      await a.sync();
      await c.sync();
      expect(names(c.team(teamId)!.vault.items())).toEqual(["One"]);
      return { w, a, c, storageC, teamId };
    }

    it("a key the server sealed at N+1 without a valid chain link is refused; the old key stays", async () => {
      const { w, c, storageC, teamId } = await pair();
      await forgeKey(w, teamId, 2);
      await c.sync();
      expect(c.team(teamId)!.keyVersion).toBe(1);
      expect(c.team(teamId)!.lastError?.code).toBe("team_key_untrusted");
      expect(sealedVersions(storageC, C, teamId)).toEqual([1]);
      expect(names(c.team(teamId)!.vault.items())).toEqual(["One"]);
      // A link made with some other key does not help either.
      const forged = await forgeKey(w, teamId, 2);
      w.server.team(teamId).keyLinks.set(2, await wrapTeamKeyLink(forged, createTeamKey(), { teamId, keyVersion: 2 }));
      await c.sync();
      expect(c.team(teamId)!.keyVersion).toBe(1);
      expect(c.team(teamId)!.lastError?.code).toBe("team_key_untrusted");
      expect(sealedVersions(storageC, C, teamId)).toEqual([1]);
    });

    it("the honest rotation is accepted through its chain link", async () => {
      const { w, a, c, storageC, teamId } = await pair();
      w.server.team(teamId).rotationPending = true;
      await a.sync();
      expect(w.server.team(teamId).space.keyVersion).toBe(2);
      await c.sync();
      expect(w.server.calls).toContain(`${C} teamKeyLinks ${teamId}`);
      expect(c.team(teamId)!.keyVersion).toBe(2);
      expect(c.team(teamId)!.lastError).toBeNull();
      expect(sealedVersions(storageC, C, teamId)).toEqual([1, 2]);
      expect(names(c.team(teamId)!.vault.items())).toEqual(["One"]);
    });

    it("a member offline across two rotations walks both links", async () => {
      const { w, a, c, teamId } = await pair();
      for (const v of [2, 3]) {
        w.server.team(teamId).rotationPending = true;
        await a.sync();
        expect(w.server.team(teamId).space.keyVersion).toBe(v);
      }
      await c.sync();
      expect(c.team(teamId)!.keyVersion).toBe(3);
      expect(c.team(teamId)!.lastError).toBeNull();
      expect(names(c.team(teamId)!.vault.items())).toEqual(["One"]);
    });

    it("a key version lower than one already seen is refused", async () => {
      const { w, a, c, teamId } = await pair();
      const v1 = w.server.team(teamId).members.get(C)!.wrappedTeamKey;
      w.server.team(teamId).rotationPending = true;
      await a.sync();
      await c.sync();
      expect(c.team(teamId)!.keyVersion).toBe(2);
      // The server rolls the team back to version 1, with C's genuine old sealed key.
      w.server.team(teamId).space.keyVersion = 1;
      w.server.team(teamId).members.get(C)!.wrappedTeamKey = v1;
      await c.sync();
      expect(c.team(teamId)!.keyVersion).toBe(2);
      expect(c.team(teamId)!.lastError?.code).toBe("team_key_untrusted");
    });

    it("a different sealed key for a version already held is refused; the cached one stays", async () => {
      const { w, c, storageC, teamId } = await pair();
      const mine = storageC.teamsSnapshot(C)!.sealedKeys.find((k) => k.teamId === teamId)!.wrappedTeamKey;
      w.server.team(teamId).members.get(C)!.wrappedTeamKey = await sealTeamKey(
        createTeamKey(),
        fromB64url(w.server.user(C).keys!.publicKey),
        { teamId, keyVersion: 1 },
        C,
      );
      await c.sync();
      expect(c.team(teamId)!.lastError?.code).toBe("team_key_untrusted");
      const cached = storageC.teamsSnapshot(C)!.sealedKeys.filter((k) => k.teamId === teamId);
      expect(cached.map((k) => k.wrappedTeamKey)).toEqual([mine]);
      // Still the real key, across a lock and a reload too.
      c.lock();
      const c2 = await open(w, C, storageC);
      await c2.sync();
      expect(names(c2.team(teamId)!.vault.items())).toEqual(["One"]);
    });
  });

  describe("hostile server: a dropped team can't come back on trust", () => {
    /** A (admin) and C (member) with one item; C synced, then dropped from the team by the server. */
    async function dropped() {
      const w = world();
      const a = await open(w, A);
      const storageC = new MemoryStorage();
      const c = await open(w, C, storageC);
      const teamId = await a.createTeam("Ops");
      await join(a, c, C, teamId);
      await a.team(teamId)!.vault.saveItem(null, login("One"), null);
      await a.sync();
      await c.sync();
      return { w, a, c, storageC, teamId };
    }

    it("missing, then accepted, then confirmed with a server-made key: unverified, no key, no space, no move target", async () => {
      const { w, c, storageC, teamId } = await dropped();
      const t = w.server.team(teamId);
      const real = t.members.get(C)!;
      // 1. The server leaves the team out of C's list: C drops it.
      t.members.delete(C);
      await c.sync();
      expect(c.team(teamId)).toBeUndefined();
      // 2. It lists C as accepted (no invite was seen on this device).
      t.members.set(C, { role: "member", status: "accepted", wrappedTeamKey: null });
      await c.sync();
      expect(c.waitingTeams()).toEqual([teamId]);
      // 3. And as confirmed, with a key of its own sealed to C, at version 1 and at a fresh one.
      for (const version of [1, 7]) {
        t.space.keyVersion = version;
        t.members.set(C, { ...real, wrappedTeamKey: null });
        const forged = createTeamKey();
        t.members.get(C)!.wrappedTeamKey = await sealTeamKey(forged, fromB64url(w.server.user(C).keys!.publicKey), { teamId, keyVersion: version }, C);
        await c.sync();
        // No vault (so no writes under that key), nothing to switch to or move into.
        expect(c.team(teamId)).toBeUndefined();
        expect(c.rejoinedTeams()).toEqual([teamId]);
        expect(sealedVersions(storageC, C, teamId)).toEqual([]);
        const item = await c.personal.saveItem(null, login("Mine " + version), null);
        await expect(c.moveToTeam(item, teamId, null)).rejects.toThrow();
        expect(w.server.calls.some((x) => x.startsWith(`${C} moveItemToTeam`))).toBe(false);
      }
      // A reload on this device remembers it.
      c.lock();
      const c2 = await open(w, C, storageC);
      await c2.sync();
      expect(c2.team(teamId)).toBeUndefined();
      expect(c2.rejoinedTeams()).toEqual([teamId]);
    });

    it("a rejoined member doesn't take a key older than the one it held before the drop (seventh review)", async () => {
      const { w, a, c, storageC, teamId } = await dropped();
      const t = w.server.team(teamId);
      const atOne = structuredClone(t.members.get(C)!);
      t.rotationPending = true;
      await a.sync();
      await a.rotate(teamId);
      await c.sync();
      expect(c.team(teamId)!.keyVersion).toBe(2);
      // Dropped, then listed again with the version-1 key it really held once.
      const real = t.members.get(C)!;
      t.members.delete(C);
      await c.sync();
      expect(c.team(teamId)).toBeUndefined();
      t.members.set(C, atOne);
      t.space.keyVersion = 1;
      await c.sync();
      await c.acknowledgeTeam(teamId);
      expect(c.team(teamId)?.keyVersion).not.toBe(1);
      // After a reload too.
      c.lock();
      const c2 = await open(w, C, storageC);
      await c2.sync();
      expect(c2.team(teamId)?.keyVersion).not.toBe(1);
      // The real current key is taken.
      t.members.set(C, real);
      t.space.keyVersion = 2;
      await c2.sync();
      expect(c2.team(teamId)!.keyVersion).toBe(2);
    });

    it("a genuine re-invite after a removal works once the user acknowledges the team", async () => {
      const { w, a, c, teamId } = await dropped();
      await a.remove(teamId, C);
      await c.sync();
      expect(c.team(teamId)).toBeUndefined();
      await a.invite(teamId, EMAIL[C]!);
      const invite = (await c.invites()).find((i) => i.teamId === teamId)!;
      await c.acceptInvite(invite.id);
      await (await a.confirm(teamId, C)).commit();
      await c.sync();
      // Seen before on this device: not taken on trust, even through a real invite.
      expect(c.team(teamId)).toBeUndefined();
      expect(c.rejoinedTeams()).toEqual([teamId]);
      await c.acknowledgeTeam(teamId);
      expect(c.rejoinedTeams()).toEqual([]);
      const view = c.team(teamId)!;
      expect(view.unverified).toBe(false);
      expect(view.keyVersion).toBe(w.server.team(teamId).space.keyVersion);
      expect(names(view.vault.items())).toEqual(["One"]);
      const item = await c.personal.saveItem(null, login("Mine"), null);
      await c.moveToTeam(item, teamId, null);
      expect(names(c.team(teamId)!.vault.items())).toEqual(["Mine", "One"]);
    });
  });

  describe("hostile server: teams this device never saw an invite for", () => {
    it("a team that shows up confirmed without an accepted invite is unverified until acknowledged", async () => {
      const w = world();
      const storageC = new MemoryStorage();
      const c = await open(w, C, storageC);
      // The server makes a team with a key of its own and lists C as a confirmed member.
      const teamId = "0190a0a0-0000-7000-8000-00000000eeee";
      const ref = { teamId, keyVersion: 1 };
      const key = createTeamKey();
      const space = new FakeApi();
      space.teamId = teamId;
      const sealed = await sealTeamKey(key, fromB64url(w.server.user(C).keys!.publicKey), ref, C);
      w.server.teams.set(teamId, {
        id: teamId,
        nameEnc: await encryptTeamName(key, ref, "Totally legit"),
        rotationPending: false,
        notesEnc: null,
        rosterEnc: null,
        rosterSeq: null,
        rosters: [],
        confirmingAdmins: new Map(),
        confirmingLists: new Map(),
        keyLinks: new Map(),
        pendingRemovals: [],
        members: new Map([[C, { role: "member", status: "confirmed", wrappedTeamKey: sealed }]]),
        space,
      });
      const item = await c.personal.saveItem(null, login("Mine"), null);
      await c.sync();
      expect(c.team(teamId)?.unverified).toBe(true);
      await expect(c.moveToTeam(item, teamId, null)).rejects.toMatchObject({ code: "team_unverified" });
      expect(w.server.calls.some((x) => x.startsWith(`${C} moveItemToTeam`))).toBe(false);

      await c.acknowledgeTeam(teamId);
      expect(c.team(teamId)?.unverified).toBe(false);
      // Remembered on this device.
      c.lock();
      const c2 = await open(w, C, storageC);
      expect(c2.team(teamId)?.unverified).toBe(false);
    });

    it("a team the server first lists as accepted (no invite accepted here) is still unverified once confirmed", async () => {
      const w = world();
      const c = await open(w, C);
      const teamId = "0190a0a0-0000-7000-8000-00000000eeef";
      const ref = { teamId, keyVersion: 1 };
      const key = createTeamKey();
      const space = new FakeApi();
      space.teamId = teamId;
      w.server.teams.set(teamId, {
        id: teamId,
        nameEnc: await encryptTeamName(key, ref, "Family"),
        rotationPending: false,
        notesEnc: null,
        rosterEnc: null,
        rosterSeq: null,
        rosters: [],
        confirmingAdmins: new Map(),
        confirmingLists: new Map(),
        keyLinks: new Map(),
        pendingRemovals: [],
        members: new Map([[C, { role: "member", status: "accepted", wrappedTeamKey: null }]]),
        space,
      });
      await c.sync();
      expect(c.waitingTeams()).toEqual([teamId]);
      const sealed = await sealTeamKey(key, fromB64url(w.server.user(C).keys!.publicKey), ref, C);
      w.server.team(teamId).members.set(C, { role: "member", status: "confirmed", wrappedTeamKey: sealed });
      await c.sync();
      expect(c.team(teamId)?.unverified).toBe(true);
      const item = await c.personal.saveItem(null, login("Mine"), null);
      await expect(c.moveToTeam(item, teamId, null)).rejects.toMatchObject({ code: "team_unverified" });
    });

    it("teams created here or joined through an invite accepted here are verified; another device of the creator's doesn't open it (without the synced space list)", async () => {
      const w = world();
      const a = await open(w, A);
      const c = await open(w, C);
      const teamId = await a.createTeam("Ops");
      expect(a.team(teamId)!.unverified).toBe(false);
      await join(a, c, C, teamId);
      expect(c.team(teamId)!.unverified).toBe(false);
      // Without the space list nothing carries the trust to the other device (see space-list.test.ts): it takes no key.
      w.server.spaceLists = false;
      const a2 = await open(w, A);
      await a2.sync();
      expect(a2.team(teamId)).toBeUndefined();
    });
  });

  describe("hostile server: a new device checks a team's first key against the anchor", () => {
    // Writing off for every device here: each test writes the anchors it means (`anchor`), and "no
    // anchor" must really mean none (writing is on by default since release B).
    const open = (w: World, userId: string, storage = new MemoryStorage()) => openAccount(w, userId, storage, false);

    /** A creates a team with one item, with no anchor; `anchor` then writes the one a test needs. */
    async function anchored() {
      const w = world();
      const a = await open(w, A);
      await a.sync();
      const teamId = await a.createTeam("Ops");
      await a.team(teamId)!.vault.saveItem(null, login("One"), null);
      await a.sync();
      return { w, a, teamId };
    }

    /** Writes the anchor of A's key `version` into A's space list on the server (as another device of A's would). */
    async function anchor(w: World, teamId: string, version: number, key?: Uint8Array): Promise<void> {
      const u = w.server.user(A);
      const list = await decryptSpaceList(w.keys[A]!, A, u.spaceList!.enc);
      const e = list.entries[teamId]!;
      const h = await teamKeyAnchor(key ?? (await serverKey(w, teamId, A, version)), { teamId, keyVersion: version });
      list.entries[teamId] = { ...e, anchor: { v: version, h, at: e.at } };
      const enc = await encryptSpaceList(w.keys[A]!, A, { ...list, version: list.version + 1 });
      u.spaceList = { enc, revision: u.spaceList!.revision + 1 };
    }

    /** A second device of A's, synced once. */
    async function newDevice(w: World) {
      const storage = new MemoryStorage();
      const b = await open(w, A, storage);
      await b.sync();
      return { b, storage };
    }

    const space = (acct: VaultAccount, teamId: string) =>
      (acct as unknown as { spaces: Map<string, TeamSpace> }).spaces.get(teamId)!;

    /** The team is closed on this device: no view, no key in memory, no sealed key stored. */
    function closed(acct: VaultAccount, storage: MemoryStorage, teamId: string): TeamSpace {
      expect(acct.team(teamId)).toBeUndefined();
      const s = space(acct, teamId);
      expect(s.keys.size).toBe(0);
      expect(s.sealed.size).toBe(0);
      expect(sealedVersions(storage, A, teamId)).toEqual([]);
      return s;
    }

    it("a new device takes the team key that matches the anchor", async () => {
      const { w, teamId } = await anchored();
      await anchor(w, teamId, 1);
      const { b, storage } = await newDevice(w);
      expect(b.team(teamId)!.keyVersion).toBe(1);
      expect(b.team(teamId)!.lastError).toBeNull();
      expect(names(b.team(teamId)!.vault.items())).toEqual(["One"]);
      expect(space(b, teamId).anchorMismatch).toBe(false);
      expect(sealedVersions(storage, A, teamId)).toEqual([1]);
    });

    it("a new device refuses a forged key at the anchored version", async () => {
      const { w, teamId } = await anchored();
      await anchor(w, teamId, 1);
      await forgeKey(w, teamId, 1);
      const { b, storage } = await newDevice(w);
      const s = closed(b, storage, teamId);
      expect(s.anchorMismatch).toBe(true);
      expect(s.lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
      // Checked again on every sync, and still refused.
      await b.sync();
      expect(closed(b, storage, teamId).lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
    });

    it("a new device takes a rotated key by walking down to the anchor", async () => {
      const { w, a, teamId } = await anchored();
      await anchor(w, teamId, 1);
      for (const v of [2, 3]) {
        w.server.team(teamId).rotationPending = true;
        await a.sync();
        expect(w.server.team(teamId).space.keyVersion).toBe(v);
      }
      const { b, storage } = await newDevice(w);
      expect(w.server.calls).toContain(`${A} teamKeyLinks ${teamId}`);
      expect(b.team(teamId)!.keyVersion).toBe(3);
      expect(b.team(teamId)!.lastError).toBeNull();
      expect(names(b.team(teamId)!.vault.items())).toEqual(["One"]);
      // The keys passed on the way are kept (the vault's `previous`), also after a restart.
      expect(sealedVersions(storage, A, teamId)).toEqual([1, 2, 3]);
      expect([...space(b, teamId).keys.keys()].sort()).toEqual([1, 2, 3]);
    });

    it("a forged newer key with forged links is refused", async () => {
      const { w, teamId } = await anchored();
      await anchor(w, teamId, 1);
      // No link at all.
      const forged = await forgeKey(w, teamId, 2);
      const { b, storage } = await newDevice(w);
      expect(closed(b, storage, teamId).lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
      // A link the server made: it leads to a key of its own, not the anchored one.
      w.server.team(teamId).keyLinks.set(2, await wrapTeamKeyLink(forged, createTeamKey(), { teamId, keyVersion: 2 }));
      await b.sync();
      const s = closed(b, storage, teamId);
      expect(s.anchorMismatch).toBe(true);
      expect(s.lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
    });

    it("an offered version below the anchor is refused", async () => {
      const { w, a, teamId } = await anchored();
      const v1 = w.server.team(teamId).members.get(A)!.wrappedTeamKey;
      w.server.team(teamId).rotationPending = true;
      await a.sync();
      await anchor(w, teamId, 2);
      // The server offers the new device the genuine version 1 key.
      w.server.team(teamId).space.keyVersion = 1;
      w.server.team(teamId).members.get(A)!.wrappedTeamKey = v1;
      const { b, storage } = await newDevice(w);
      const s = closed(b, storage, teamId);
      expect(s.anchorMismatch).toBe(true);
      expect(s.lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
    });

    it("no anchor: the first key is still taken on trust", async () => {
      const { w, teamId } = await anchored();
      // Really no anchor on the server: the key below is taken on trust, not by a match.
      const list = await decryptSpaceList(w.keys[A]!, A, w.server.user(A).spaceList!.enc);
      expect(list.entries[teamId]).toMatchObject({ state: "known" });
      expect(list.entries[teamId]?.anchor).toBeUndefined();
      const { b, storage } = await newDevice(w);
      expect(b.team(teamId)!.keyVersion).toBe(1);
      expect(names(b.team(teamId)!.vault.items())).toEqual(["One"]);
      expect(sealedVersions(storage, A, teamId)).toEqual([1]);
      expect(w.server.calls).not.toContain(`${A} teamKeyLinks ${teamId}`);
      expect(space(b, teamId).anchorMismatch).toBe(false);
    });

    it("links unreachable: the team stays closed and is checked on the next sync", async () => {
      const { w, a, teamId } = await anchored();
      await anchor(w, teamId, 1);
      w.server.team(teamId).rotationPending = true;
      await a.sync();
      w.server.failKeyLinks = 1;
      const { b, storage } = await newDevice(w);
      const s = closed(b, storage, teamId);
      expect(s.anchorMismatch).toBe(false);
      expect(s.lastError?.code).toBe("network");
      await b.sync();
      expect(b.team(teamId)!.keyVersion).toBe(2);
      expect(b.team(teamId)!.lastError).toBeNull();
      expect(names(b.team(teamId)!.vault.items())).toEqual(["One"]);
      expect(sealedVersions(storage, A, teamId)).toEqual([1, 2]);
    });

    it("locked during the check: nothing is stored", async () => {
      const { w, a, teamId } = await anchored();
      await anchor(w, teamId, 1);
      w.server.team(teamId).rotationPending = true;
      await a.sync();
      const storage = new MemoryStorage();
      const b = await open(w, A, storage);
      w.server.keyLinksGate = async () => b.lock();
      await b.sync().catch(() => undefined);
      w.server.keyLinksGate = null;
      const s = closed(b, storage, teamId);
      expect(s.anchorMismatch).toBe(false);
      expect(s.lastError).toBeNull();
    });

    it("a mismatch survives a reload (no key taken by it), and is checked again on the next sync", async () => {
      const { w, teamId } = await anchored();
      await anchor(w, teamId, 1);
      await forgeKey(w, teamId, 1);
      const { b, storage } = await newDevice(w);
      expect(b.mismatchedTeams()).toEqual([teamId]);
      b.lock();
      const b2 = await open(w, A, storage);
      expect(b2.mismatchedTeams()).toEqual([teamId]);
      expect(closed(b2, storage, teamId).lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
      await b2.sync();
      expect(b2.mismatchedTeams()).toEqual([teamId]);
      expect(closed(b2, storage, teamId).lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
    });

    it("a newly offered key that won't open clears the mismatch and reports the open failure", async () => {
      const { w, teamId } = await anchored();
      await anchor(w, teamId, 1);
      await forgeKey(w, teamId, 1);
      const { b, storage } = await newDevice(w);
      expect(b.mismatchedTeams()).toEqual([teamId]);
      // A key sealed to someone else's public key: it doesn't open here.
      const other = generateKeyPair();
      w.server.team(teamId).members.get(A)!.wrappedTeamKey = await sealTeamKey(createTeamKey(), other.publicKey, { teamId, keyVersion: 1 }, A);
      await b.sync();
      const s = closed(b, storage, teamId);
      expect(s.anchorMismatch).toBe(false);
      expect(b.mismatchedTeams()).toEqual([]);
      expect(s.lastError?.code).toBe("team_key");
    });

    it("a device that holds keys reports a current key that won't open, even with a newer key pending", async () => {
      const { w, a, teamId } = await anchored();
      await anchor(w, teamId, 1);
      const { b, storage } = await newDevice(w);
      expect(b.team(teamId)!.keyVersion).toBe(1);
      b.lock();
      // The sealed key cached on this device is damaged: it no longer opens.
      const other = generateKeyPair();
      const cached = storage.teamsSnapshot(A)!;
      cached.sealedKeys = await Promise.all(
        cached.sealedKeys.map(async (k) =>
          k.teamId === teamId ? { ...k, wrappedTeamKey: await sealTeamKey(createTeamKey(), other.publicKey, { teamId, keyVersion: 1 }, A) } : k,
        ),
      );
      await storage.saveTeams(A, cached);
      w.server.team(teamId).rotationPending = true;
      await a.sync();
      expect(w.server.team(teamId).space.keyVersion).toBe(2);
      w.server.failKeyLinks = 1;
      const b2 = await open(w, A, storage);
      await b2.sync();
      expect(space(b2, teamId).lastError?.code).toBe("team_key");
    });

    it("acknowledgeTeam does not open a team whose key fails the anchor", async () => {
      const { w, teamId } = await anchored();
      await anchor(w, teamId, 1);
      await forgeKey(w, teamId, 1);
      const { b, storage } = await newDevice(w);
      closed(b, storage, teamId);
      await b.acknowledgeTeam(teamId);
      expect(closed(b, storage, teamId).lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
      await b.sync();
      expect(closed(b, storage, teamId).anchorMismatch).toBe(true);
    });

    it("a re-joined team is checked against the anchor its dropped entry keeps, not taken on acknowledgement", async () => {
      const { w, teamId } = await anchored();
      await anchor(w, teamId, 1);
      const storage = new MemoryStorage();
      const b = await open(w, A, storage);
      await b.sync();
      expect(b.team(teamId)!.keyVersion).toBe(1);
      // The server drops A from the team (B drops it), then lists A again with a key of its own.
      const t = w.server.team(teamId);
      const real = t.members.get(A)!;
      t.members.delete(A);
      await b.sync();
      expect(b.team(teamId)).toBeUndefined();
      t.members.set(A, { ...real });
      await forgeKey(w, teamId, 1);
      await b.sync();
      expect(b.rejoinedTeams()).toEqual([teamId]);
      await b.acknowledgeTeam(teamId);
      const s = closed(b, storage, teamId);
      expect(s.anchorMismatch).toBe(true);
      expect(s.lastError?.code).toBe(TEAM_KEY_ANCHOR_MISMATCH);
    });
  });

  describe("move", () => {
    it("moveToTeam makes the item leave personal and appear in the team, under a fresh item key", async () => {
      const w = world();
      const a = await open(w, A);
      const teamId = await a.createTeam("Ops");
      const id = await a.personal.saveItem(null, login("Mine", { username: "me" }), null);
      await a.sync();
      const personalKey = w.server.user(A).personal.itemRows.get(id)!.wrappedItemKey;

      await a.moveToTeam(id, teamId, null);
      expect(a.personal.items().some((i) => i.id === id)).toBe(false);
      const moved = a.team(teamId)!.vault.items().find((i) => i.id === id);
      expect(moved?.payload.name).toBe("Mine");
      expect(moved?.payload.username).toBe("me");
      expect(w.server.user(A).personal.itemRows.has(id)).toBe(false);
      expect(w.server.team(teamId).space.itemRows.get(id)!.wrappedItemKey).not.toBe(personalKey);
    });

    it("a move to a team leaves the password history behind; a move to a personal vault keeps it", async () => {
      const w = world();
      const a = await open(w, A);
      const teamId = await a.createTeam("Ops");
      const vaultId = await a.createVault("Mine too");
      const changed = async (name: string) => {
        const id = await a.personal.saveItem(null, login(name, { password: "old-private" }), null);
        await a.personal.saveItem(id, login(name, { password: "current" }), null);
        return id;
      };
      const toTeam = await changed("Shared");
      const toVault = await changed("Kept");
      await a.sync();

      await a.moveToTeam(toTeam, teamId, null);
      const shared = a.team(teamId)!.vault.items().find((i) => i.id === toTeam)!.payload;
      expect(shared.password).toBe("current");
      expect(shared.passwordHistory).toEqual([]);
      expect(JSON.stringify(shared)).not.toContain("old-private");

      await a.moveToTeam(toVault, vaultId, null);
      const kept = a.team(vaultId)!.vault.items().find((i) => i.id === toVault)!.payload;
      expect(kept.passwordHistory.map((h) => h.password)).toEqual(["old-private"]);
    });

    it("a move that a lock, a dropped team or a new key overtakes never sends the item under a wiped or old key", async () => {
      const w = world();
      const a = await open(w, A);
      const teamId = await a.createTeam("Ops");
      const id = await a.personal.saveItem(null, login("Mine"), null);
      await a.sync();
      const moves = () => w.server.calls.filter((c) => c.includes("moveItemToTeam")).length;

      const moving = a.moveToTeam(id, teamId, null);
      a.lock();
      const unlocking = a.unlock(w.keys[A]!, w.server.user(A).keys);
      await expect(moving).rejects.toThrow(VaultLockedError);
      await unlocking;
      expect(moves()).toBe(0);

      // The sync a move starts with (a queued edit) tells this device it is out of the team.
      await a.personal.saveItem(id, login("Mine 2"), null);
      w.server.team(teamId).members.delete(A);
      await expect(a.moveToTeam(id, teamId, null)).rejects.toMatchObject({ code: "not_found" });
      expect(moves()).toBe(0);
      expect(names(a.personal.items())).toEqual(["Mine 2"]);
    });

    it("another device drops its personal copy of a moved item, keeping a queued edit as a conflict copy", async () => {
      const w = world();
      const a1 = await open(w, A);
      const teamId = await a1.createTeam("Ops");
      const id = await a1.personal.saveItem(null, login("Mine"), null);
      await a1.sync();
      const a2 = await open(w, A);
      await a2.sync();
      expect(a2.team(teamId)).toBeDefined();

      await a1.moveToTeam(id, teamId, null);
      await a2.personal.saveItem(id, login("Edited offline"), null);
      // The edit can't be pushed (server error), but the pull still runs and lists the move.
      w.server.user(A).personal.writesFail = true;
      await a2.sync();
      const items = a2.personal.items();
      expect(items.some((i) => i.id === id)).toBe(false);
      const copy = items.find((i) => i.conflictOf === id);
      expect(copy?.payload.name).toMatch(/^Edited offline \(conflict /);
      expect(copy?.payload.fields.find((f) => f.name === CONFLICT_FIELD)?.value).toBe(id);
      expect(a2.personal.pendingWrites().map((p) => p.id)).toEqual([copy!.id]);

      w.server.user(A).personal.writesFail = false;
      await a2.sync();
      expect(w.server.user(A).personal.itemRows.has(copy!.id)).toBe(true);
      expect(names(a2.team(teamId)!.vault.items())).toEqual(["Mine"]);
    });

    it("a team that can't be reached confirms no move: the personal copy stays (eighth review)", async () => {
      const w = world();
      const a1 = await open(w, A);
      const teamId = await a1.createTeam("Ops");
      const id = await a1.personal.saveItem(null, login("Mine"), null);
      await a1.sync();
      let down = false;
      const real = w.server.client(A);
      const api = Object.assign({ ...real }, {
        teamSync: (...args: Parameters<typeof real.teamSync>) => (down ? Promise.reject(new TypeError("offline")) : real.teamSync(...args)),
      });
      const a2 = await VaultAccount.open({ signedRosters: false, api, storage: new MemoryStorage(), userId: A, accountKey: w.keys[A]!, userKeys: w.server.user(A).keys });
      await a2.sync();
      expect(a2.team(teamId)).toBeDefined();
      await a1.moveToTeam(id, teamId, null);
      // The team cache here has the item; the team then can't be reached: a cached copy confirms nothing.
      await a2.team(teamId)!.vault.sync();
      expect(a2.team(teamId)!.vault.items().some((i) => i.id === id)).toBe(true);
      down = true;
      await a2.personal.sync();
      expect(a2.personal.items().some((i) => i.id === id)).toBe(true);
      expect(a2.personal.status().lastError?.code).toBe("moved_unconfirmed");
    });

    it("an edit of a moved item pushed before the move is seen becomes a conflict copy", async () => {
      const w = world();
      const a1 = await open(w, A);
      const teamId = await a1.createTeam("Ops");
      const id = await a1.personal.saveItem(null, login("Mine"), null);
      await a1.sync();
      const a2 = await open(w, A);
      await a2.sync();
      await a1.moveToTeam(id, teamId, null);
      const teamRow = { ...w.server.team(teamId).space.itemRows.get(id)! };
      await a2.personal.saveItem(id, login("Edited"), null);
      await a2.sync();
      const items = a2.personal.items();
      expect(items.some((i) => i.id === id)).toBe(false);
      expect(items).toHaveLength(1);
      expect(items[0]!.conflictOf).toBe(id);
      expect(items[0]!.payload.name).toMatch(/^Edited \(conflict /);
      expect(items[0]!.payload.fields.find((f) => f.name === CONFLICT_FIELD)?.value).toBe(id);
      expect(a2.personal.pendingWrites()).toEqual([]);
      expect(w.server.user(A).personal.itemRows.has(items[0]!.id)).toBe(true);
      // The team copy is untouched.
      expect(w.server.team(teamId).space.itemRows.get(id)).toEqual(teamRow);
      expect(names(a2.team(teamId)!.vault.items())).toEqual(["Mine"]);
      // Later syncs (the move listed in `moved`, or not) keep it that way.
      await a2.sync();
      expect(a2.personal.items().map((i) => i.id)).toEqual([items[0]!.id]);
    });

    it("a refused edit of a moved item is kept as a conflict copy too", async () => {
      const w = world();
      const a1 = await open(w, A);
      const teamId = await a1.createTeam("Ops");
      const id = await a1.personal.saveItem(null, login("Mine"), null);
      await a1.sync();
      const a2 = await open(w, A);
      await a2.sync();

      // The edit is refused (over quota) and stays local; then another device moves the item.
      w.server.user(A).personal.quotaChars = 2000;
      await a2.personal.saveItem(id, login("Big edit", { notes: "x".repeat(3000) }), null);
      await a2.sync();
      expect(a2.personal.rejected().map((r) => r.id)).toEqual([id]);
      w.server.user(A).personal.quotaChars = Number.POSITIVE_INFINITY;
      await a1.moveToTeam(id, teamId, null);

      w.server.user(A).personal.quotaChars = 2000;
      await a2.sync();
      const items = a2.personal.items();
      expect(items.some((i) => i.id === id)).toBe(false);
      const copy = items.find((i) => i.conflictOf === id);
      expect(copy?.payload.notes).toBe("x".repeat(3000));
      expect(a2.personal.rejected().map((r) => r.id)).toEqual([copy!.id]);
    });

    describe("a teammate and the server together (security review 2026-12-23)", () => {
      /** A's personal item, on a device in a team with B. `take`: the server drops it and calls it moved. */
      async function shared() {
        const w = world();
        const a = await open(w, A);
        const b = await open(w, B);
        const teamId = await a.createTeam("Ops");
        await join(a, b, B, teamId);
        const id = await a.personal.saveItem(null, login("Bank", { password: "mine" }), null);
        await a.sync();
        const take = () => {
          const me = w.server.user(A);
          me.personal.itemRows.delete(id);
          me.personal.foreignIds.add(id);
          me.moves.push({ id, revision: ++me.personal.revision });
        };
        /** B's client writes a team item under any id, with any save count. */
        const plant = async (payload: ItemPayload) => {
          const enc = await encryptTeamItem(await serverKey(w, teamId, B, 1), { teamId, keyVersion: 1 }, id, payload);
          w.server.team(teamId).space.seedItem({ id, folderId: null, deletedAt: null, wrappedItemKey: enc.wrappedItemKey, payloadEnc: enc.payloadEnc });
        };
        // Under its own id, or under a new one once it was sent again (security review 2026-12-26, tenth round).
        const mine = () => a.personal.items().map((i) => i.payload.password).join();
        return { w, a, b, teamId, id, take, plant, mine };
      }

      it("can't make a personal item go with a team item that only has its id and a high save count", async () => {
        const { a, take, plant, mine } = await shared();
        await plant(login("Lunch", { password: "theirs", editSeq: 1000 }));
        take();
        await a.sync();
        expect(mine()).toBe("mine");
        expect(a.personal.status().lastError?.code).toBe("moved_changed");
        expect(a.personal.status().lastError?.message).toContain('"Bank"');
        await a.sync();
        expect(mine()).toBe("mine");
      });

      it("nor with the same name and another password", async () => {
        const { a, take, plant, mine } = await shared();
        await plant(login("Bank", { password: "theirs", editSeq: 2 }));
        take();
        await a.sync();
        expect(mine()).toBe("mine");
        expect(a.personal.status().lastError?.code).toBe("moved_changed");
      });

      it("a real move still takes the copy on another device, also with a password history", async () => {
        const { w, a, teamId, id } = await shared();
        await a.personal.saveItem(id, login("Bank", { password: "newer" }), null);
        await a.sync();
        const a2 = await open(w, A);
        await a2.sync();
        expect(a2.personal.items().find((i) => i.id === id)?.payload.passwordHistory).toHaveLength(1);
        await a.moveToTeam(id, teamId, null);
        expect(a.personal.status().lastError).toBeNull();
        await a2.sync();
        expect(a2.personal.items()).toEqual([]);
        expect(a2.personal.status().lastError).toBeNull();
      });

      it("a real move a teammate edited before this device synced: the copy stays, told, and can be deleted", async () => {
        const { w, a, b, teamId, id } = await shared();
        const a2 = await open(w, A);
        await a2.sync();
        await a.moveToTeam(id, teamId, null);
        await b.sync();
        await b.team(teamId)!.vault.saveItem(id, login("Bank", { password: "changed" }), null);
        await b.sync();
        await a2.sync();
        expect(a2.personal.items().map((i) => i.payload.password)).toEqual(["mine"]);
        expect(a2.personal.status().lastError?.code).toBe("moved_changed");
        await a2.personal.deleteItem(id);
        await a2.sync();
        await a2.sync();
        expect(a2.personal.items().filter((i) => i.deletedAt === null)).toEqual([]);
        expect(a2.team(teamId)!.vault.items().map((i) => i.payload.password)).toEqual(["changed"]);
      });
    });

    it("copyToPersonal saves a team item as a new personal item", async () => {
      const w = world();
      const a = await open(w, A);
      const teamId = await a.createTeam("Ops");
      const teamItem = await a.team(teamId)!.vault.saveItem(null, login("Shared", { password: "pw" }), null);
      const id = await a.copyToPersonal(teamItem, teamId);
      expect(id).not.toBe(teamItem);
      expect(a.personal.items().find((i) => i.id === id)?.payload.password).toBe("pw");
    });
  });

  describe("lock", () => {
    it("lock and unlock work across all spaces", async () => {
      const w = world();
      const a = await open(w, A);
      const teamId = await a.createTeam("Ops");
      await a.personal.saveItem(null, login("Mine"), null);
      await a.team(teamId)!.vault.saveItem(null, login("Shared"), null);
      await a.sync();
      a.lock();
      expect(() => a.personal.items()).toThrow(VaultLockedError);
      expect(() => a.team(teamId)!.vault.items()).toThrow(VaultLockedError);
      await expect(a.createTeam("Other")).rejects.toThrow(VaultLockedError);

      await a.unlock(w.keys[A]!, w.server.user(A).keys);
      expect(names(a.personal.items())).toEqual(["Mine"]);
      expect(names(a.team(teamId)!.vault.items())).toEqual(["Shared"]);
      expect(a.team(teamId)!.name).toBe("Ops");
    });

    it("a lock that lands while unlock opens the keys wins", async () => {
      const w = world();
      const a = await open(w, A);
      const teamId = await a.createTeam("Ops");
      a.lock();
      const unlocking = a.unlock(w.keys[A]!, w.server.user(A).keys);
      a.lock();
      await expect(unlocking).rejects.toThrow(VaultLockedError);
      expect(() => a.personal.items()).toThrow(VaultLockedError);
      expect(() => a.team(teamId)!.vault.items()).toThrow(VaultLockedError);
      await expect(a.createTeam("Other")).rejects.toThrow(VaultLockedError);
    });
  });
  describe("signed member lists (signedRosters on)", () => {
    const openSigned = (w: World, userId: string, storage = new MemoryStorage()): Promise<VaultAccount> =>
      VaultAccount.open({
        signedRosters: true,
        api: w.server.client(userId),
        storage,
        userId,
        accountKey: w.keys[userId]!,
        userKeys: w.server.user(userId).keys,
      });

    /** `member` accepts an invite; both sides pass the safety-number check; `admin` confirms; both sync. */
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

    const spaceOf = (acct: VaultAccount, teamId: string): TeamSpace =>
      (acct as unknown as { spaces: Map<string, TeamSpace> }).spaces.get(teamId)!;
    /** The list `acct` trusts for the team (null: none). */
    const trusted = (acct: VaultAccount, teamId: string): SignedRoster | null => spaceOf(acct, teamId)?.roster?.current() ?? null;

    /** The list of `seq` on the server, opened with `key`. */
    async function serverList(w: World, teamId: string, seq: number, key: Uint8Array): Promise<SignedRoster> {
      const r = w.server.team(teamId).rosters.find((x) => x.seq === seq)!;
      return (await decryptAnyRoster(key, { teamId, keyVersion: r.keyVersion }, r.rosterEnc)) as SignedRoster;
    }

    /** The team trust `userId`'s account holds on the server. */
    async function serverTrust(w: World, userId: string, teamId: string) {
      const enc = w.server.user(userId).spaceList!.enc;
      return (await decryptSpaceList(w.keys[userId]!, userId, enc)).entries[teamId]?.trust;
    }

    /** A admin; B and C members, joined through the check; one item; everyone synced at key version 1. */
    async function team3() {
      const w = world();
      const storageA = new MemoryStorage();
      const a = await openSigned(w, A, storageA);
      const b = await openSigned(w, B);
      const storageC = new MemoryStorage();
      const c = await openSigned(w, C, storageC);
      const teamId = await a.createTeam("Ops");
      await joinSigned(a, b, B, teamId);
      await joinSigned(a, c, C, teamId);
      await a.team(teamId)!.vault.saveItem(null, login("One"), null);
      await a.sync();
      await b.sync();
      await c.sync();
      return { w, a, b, c, storageA, storageC, teamId };
    }

    const FAST = { alg: "argon2id" as const, memoryKiB: 1024, iterations: 1, parallelism: 1 };
    /** `userId` re-encrypts their vault (with a new keypair); returns their old keys. */
    async function reencrypt(w: World, userId: string) {
      const before = w.server.user(userId).keys!;
      const old = await openUserKeys(w.keys[userId]!, before);
      const r = await rotateAccountKey({
        api: w.server.client(userId),
        userId,
        email: EMAIL[userId]!,
        accountKey: w.keys[userId]!,
        accountKeyVersion: w.server.user(userId).accountKeyVersion,
        askAgainMs: 0,
        password: "correct horse battery staple",
        kdf: FAST,
        currentAuthKey: "x".repeat(43),
        userKeys: before,
      });
      expect(r.newKeypair).toBe(true);
      expect(r.userKeys.publicKey).not.toBe(before.publicKey);
      expect(r.userKeys.signPublicKey).toBe(before.signPublicKey);
      w.keys[userId] = r.accountKey;
      return { old, r };
    }

    describe("account-key change: a new keypair (account-key new keypair design)", () => {
      const listed = (list: SignedRoster | null, userId: string) => list?.body.members.find((m) => m.userId === userId);

      it("a member's change: their team keeps working on their devices, and the admin's next key change takes the new key", async () => {
        const { w, a, teamId } = await team3();
        const { old, r } = await reencrypt(w, B);
        expect(w.server.team(teamId).rotationPending).toBe(true);
        // B's new device: the team opens with the key sealed again, and B's own former key in the list is no alarm.
        const b2 = await openSigned(w, B);
        await b2.sync();
        expect(b2.team(teamId)).toBeDefined();
        expect(b2.team(teamId)!.lastError).toBeNull();
        expect(b2.team(teamId)!.vault.items().map((i) => i.payload.name)).toContain("One");
        // A's next sync changes the key, sealed to B's new key and listing it.
        await a.sync();
        expect(a.team(teamId)!.lastError).toBeNull();
        expect(w.server.team(teamId).space.keyVersion).toBe(2);
        expect(listed(trusted(a, teamId), B)?.publicKey).toBe(r.userKeys.publicKey);
        const sealedToB = w.server.team(teamId).members.get(B)!.wrappedTeamKey!;
        await expect(openTeamKey(old, sealedToB, { teamId, keyVersion: 2 }, B)).rejects.toThrow();
        await b2.sync();
        expect(b2.team(teamId)!.keyVersion).toBe(2);
        expect(b2.team(teamId)!.vault.items().map((i) => i.payload.name)).toContain("One");
        expect(listed(trusted(b2, teamId), B)?.publicKey).toBe(r.userKeys.publicKey);
      });

      it("a member added by a confirm (with its check) needs no new check: another admin device, after an earlier key change, takes the new key", async () => {
        const { w, a, teamId } = await team3();
        // A key change first, so the list that added B is under an older key version than the current one.
        await a.remove(teamId, C);
        expect(w.server.team(teamId).space.keyVersion).toBe(2);
        const { r } = await reencrypt(w, B);
        // A device of A that did no check in this app run: the lists show B came in through a confirm.
        const a2 = await openSigned(w, A);
        await a2.sync();
        expect(a2.team(teamId)!.lastError).toBeNull();
        expect(w.server.team(teamId).space.keyVersion).toBe(3);
        expect(listed(trusted(a2, teamId), B)?.publicKey).toBe(r.userKeys.publicKey);
      });

      it("a member added by a confirm whose earlier lists the server holds back is treated as unchecked", async () => {
        const { w, a, teamId } = await team3();
        await reencrypt(w, B);
        const t = w.server.team(teamId);
        // The server drops the lists before the newest one: the chain back to the confirm can't be followed.
        t.rosters = t.rosters.filter((x) => x.seq === t.rosterSeq);
        const a2 = await openSigned(w, A);
        await a2.sync();
        expect(a2.team(teamId)!.trustState).toBe("trusted");
        expect(a2.team(teamId)!.lastError?.code).toBe(MEMBER_CHECK_NEEDED);
        expect(t.space.keyVersion).toBe(1);
        void a;
      });

      it("a new key the member's own signing key didn't vouch for still stops the key change", async () => {
        const { w, a, teamId } = await team3();
        const forgedPair = generateKeyPair();
        const other = await createSignKeys(generateKey());
        const keys = w.server.user(B).keys!;
        w.server.user(B).keys = { ...keys, publicKey: toB64url(forgedPair.publicKey), keySig: signEncryptionKey(other.keys, B, forgedPair.publicKey) };
        w.server.team(teamId).rotationPending = true;
        await a.sync();
        expect(a.team(teamId)!.lastError?.code).toBe("member_key_mismatch");
        expect(w.server.team(teamId).space.keyVersion).toBe(1);
      });

      describe("rotateSignKey on: a changed key of a member is taken only through a re-confirm", () => {
        /** A's second device with the flag on (A administers the team). */
        const flagged = (w: World) => VaultAccount.open({
          signedRosters: true,
          rotateSignKey: true,
          api: w.server.client(A),
          storage: new MemoryStorage(),
          userId: A,
          accountKey: w.keys[A]!,
          userKeys: w.server.user(A).keys,
        });

        it("a forged encryption key under the member's old (listed) signing key is never sealed to", async () => {
          const { w, b, teamId } = await team3();
          const a = await flagged(w);
          await a.sync();
          const forgedPair = generateKeyPair();
          const keys = w.server.user(B).keys!;
          w.server.user(B).keys = { ...keys, publicKey: toB64url(forgedPair.publicKey), keySig: signEncryptionKey(b.signKeys(), B, forgedPair.publicKey) };
          w.server.team(teamId).rotationPending = true;
          const from = w.server.calls.length;
          await a.sync();
          expect(a.team(teamId)!.lastError?.code).toBe(MEMBER_REKEY_NEEDED);
          expect(callsSince(w, A, from).filter((x) => x.includes("rotateTeam"))).toEqual([]);
          expect(w.server.team(teamId).space.keyVersion).toBe(1);
        });

        it("a new encryption key under the unchanged signing key asks the member to re-encrypt", async () => {
          const { w, teamId } = await team3();
          const a = await flagged(w);
          await a.sync();
          await reencrypt(w, B);
          await a.sync();
          expect(a.team(teamId)!.lastError).toMatchObject({ code: MEMBER_REKEY_NEEDED, message: expect.stringContaining(EMAIL[B]!) });
          expect(a.team(teamId)!.lastError!.message).toContain("re-encrypt");
          expect(w.server.team(teamId).space.keyVersion).toBe(1);
        });

        it("a new signing key in the members view asks for a re-confirm", async () => {
          const { w, teamId } = await team3();
          const a = await flagged(w);
          await a.sync();
          const fresh = await createSignKeys(generateKey());
          const pair = generateKeyPair();
          const keys = w.server.user(B).keys!;
          w.server.user(B).keys = {
            ...keys,
            publicKey: toB64url(pair.publicKey),
            signPublicKey: fresh.upload.signPublicKey,
            keySig: signEncryptionKey(fresh.keys, B, pair.publicKey),
          };
          w.server.team(teamId).rotationPending = true;
          const from = w.server.calls.length;
          await a.sync();
          expect(a.team(teamId)!.lastError).toMatchObject({ code: RECONFIRM_NEEDED, message: expect.stringContaining(EMAIL[B]!) });
          expect(callsSince(w, A, from).filter((x) => x.includes("rotateTeam"))).toEqual([]);
          expect(w.server.team(teamId).space.keyVersion).toBe(1);
          expect(await a.membersAwaitingMyCheck(teamId)).toContain(B);
        });
      });

      it("a device of the account that was open before the change keeps its teams after signing in again", async () => {
        const { w, b, teamId } = await team3();
        const storageB = (b as unknown as { storage: MemoryStorage }).storage;
        b.close();
        await reencrypt(w, B);
        // The same device, same storage: its held copies of the team key were sealed to B's former key.
        const again = await openSigned(w, B, storageB);
        await again.sync();
        expect(again.team(teamId)).toBeDefined();
        expect(again.team(teamId)!.lastError).toBeNull();
        expect(again.team(teamId)!.vault.items().map((i) => i.payload.name)).toContain("One");
      });

      it("an admin's change: their teams get a new key at once, which their old key can't open", async () => {
        const { w, teamId } = await team3();
        const { old, r } = await reencrypt(w, A);
        const a2 = await openSigned(w, A);
        await a2.sync();
        expect(a2.team(teamId)!.lastError).toBeNull();
        expect(w.server.team(teamId).space.keyVersion).toBe(2);
        expect(listed(trusted(a2, teamId), A)?.publicKey).toBe(r.userKeys.publicKey);
        const sealedToA = w.server.team(teamId).members.get(A)!.wrappedTeamKey!;
        await expect(openTeamKey(old, sealedToA, { teamId, keyVersion: 2 }, A)).rejects.toThrow();
        expect(a2.team(teamId)!.vault.items().map((i) => i.payload.name)).toContain("One");
      });
    });

    /** The calls `userId` made since `from` (an index into the server's call log). */
    const callsSince = (w: World, userId: string, from: number) => w.server.calls.slice(from).filter((x) => x.startsWith(`${userId} `));

    /** A list like the one of `seq` after `prev`, signed by B (a plain member: refused with not_admin). */
    async function forgedByB(w: World, b: VaultAccount, teamId: string, prev: SignedRoster, key: Uint8Array) {
      const list = await signRoster(
        { teamId, seq: prev.body.seq + 1, keyVersion: 1, prevHash: await rosterHash(prev), members: prev.body.members, signer: B },
        key,
        b.signKeys(),
      );
      return { seq: list.body.seq, keyVersion: 1, rosterEnc: await encryptSignedRoster(key, { teamId, keyVersion: 1 }, list) };
    }

    /**
     * A list the server makes under a key of its own (`forgeKey`): it opens under that offered key, but the
     * signature is its own. `prev` gives the members and `prevHash`.
     */
    async function forgedUnder(teamId: string, prev: SignedRoster, seq: number, keyVersion: number, key: Uint8Array) {
      const keys = await createSignKeys(generateKey());
      const list = await signRoster(
        { teamId, seq, keyVersion, prevHash: await rosterHash(prev), members: prev.body.members, signer: A },
        key,
        keys.keys,
      );
      return { seq, keyVersion, rosterEnc: await encryptSignedRoster(key, { teamId, keyVersion }, list) };
    }

    it("create signs seq 1 with the creator as admin, and the creator's account trusts it", async () => {
      const w = world();
      const a = await openSigned(w, A);
      const teamId = await a.createTeam("Ops");
      await a.sync();
      const t = w.server.team(teamId);
      expect(t.rosterSeq).toBe(1);
      const first = await serverList(w, teamId, 1, await serverKey(w, teamId, A, 1));
      expect(first.body).toMatchObject({ seq: 1, keyVersion: 1, prevHash: null, signer: A });
      expect(first.body.members).toEqual([
        {
          userId: A,
          publicKey: w.server.user(A).keys!.publicKey,
          signPublicKey: w.server.user(A).keys!.signPublicKey,
          keySig: w.server.user(A).keys!.keySig,
          role: "admin",
        },
      ]);
      expect(a.team(teamId)!.trustState).toBe("trusted");
      expect(await serverTrust(w, A, teamId)).toMatchObject({
        a: A,
        k: await signKeyHash(fromB64url(w.server.user(A).keys!.signPublicKey!)),
        s: 1,
        h: await rosterHash(first),
      });
    });

    it("the member takes the key only from the list that adds them, signed by the checked admin", async () => {
      const { w, b, teamId } = await team3();
      expect(b.team(teamId)!.trustState).toBe("trusted");
      expect(names(b.team(teamId)!.vault.items())).toEqual(["One"]);
      expect(trusted(b, teamId)!.body.seq).toBe(3);
      const t = await serverTrust(w, B, teamId);
      expect(t).toMatchObject({ a: A, s: 3, h: await rosterHash(await serverList(w, teamId, 3, await serverKey(w, teamId, B, 1))) });
    });

    it("a confirmed member without a check waits: no key, no space", async () => {
      const w = world();
      const a = await openSigned(w, A);
      const b = await openSigned(w, B);
      const teamId = await a.createTeam("Ops");
      await a.invite(teamId, EMAIL[B]!);
      await b.acceptInvite((await b.invites())[0]!.id);
      // The admin checks and confirms; the member's device never did its side.
      const check = await a.confirm(teamId, B);
      expect(await check.submitQr(await qrOf(w, B, A))).toBe(true);
      await check.commit();
      await b.sync();
      expect(b.team(teamId)).toBeUndefined();
      // The admin to check with: who signed the list that adds them (design §5.4).
      expect(b.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "waiting_check", admin: A, adminEmail: EMAIL[A] }]);
    });

    describe("switching an existing team over (design §5.6)", () => {
      /**
       * A team made and joined with signed lists off (A admin, B and C members, one item), then everyone's
       * app updated: the same storage opened with signed lists on and synced. `swapB`: the server handed A a
       * key of its own for B under the old optional check (it is in the old member list).
       */
      async function legacyTeam(o: { swapB?: boolean; bAdmin?: boolean } = {}) {
        const w = world();
        const sA = new MemoryStorage();
        const sB = new MemoryStorage();
        const sC = new MemoryStorage();
        const a0 = await open(w, A, sA);
        const b0 = await open(w, B, sB);
        const c0 = await open(w, C, sC);
        const teamId = await a0.createTeam("Ops");
        if (o.swapB) {
          await a0.invite(teamId, EMAIL[B]!);
          await b0.acceptInvite((await b0.invites())[0]!.id);
          const real = w.server.user(B).keys!;
          w.server.user(B).keys = { ...real, publicKey: toB64url(generateKeyPair().publicKey) };
          await (await a0.confirm(teamId, B)).commit();
          w.server.user(B).keys = real;
        } else {
          await join(a0, b0, B, teamId);
        }
        if (o.bAdmin) await a0.setRole(teamId, B, "admin");
        await join(a0, c0, C, teamId);
        await a0.team(teamId)!.vault.saveItem(null, login("One"), null);
        for (const x of [a0, b0, c0]) await x.sync();
        for (const x of [a0, b0, c0]) x.lock();
        const a = await openSigned(w, A, sA);
        const b = await openSigned(w, B, sB);
        const c = await openSigned(w, C, sC);
        for (const x of [a, b, c]) await x.sync();
        return { w, a, b, c, sA, sB, sC, teamId };
      }

      const signPub = (w: World, userId: string) => fromB64url(w.server.user(userId).keys!.signPublicKey!);
      /** A check that passes on this side only (as if the other person read the right digits out). */
      const pass = async (w: World, s: CheckSession, me: string, them: string) => expect(await s.submitQr(await qrOf(w, them, me))).toBe(true);
      /** `member` and `admin` both do their side of the check, each typing what the other one shows. */
      async function checkBoth(admin: VaultAccount, member: VaultAccount, teamId: string, memberId: string) {
        const mine = await member.checkWithAdmin(teamId);
        const theirs = await admin.checkMember(teamId, memberId);
        expect(theirs.qr).not.toBe(mine.qr);
        expect(await mine.submit(mine.ask.map((i) => theirs.groups[i]!))).toBe(true);
        expect(await theirs.submit(theirs.ask.map((i) => mine.groups[i]!))).toBe(true);
      }

      it("the admin signs seq 1 from the old list's keys and the server's roles, and trusts it at once", async () => {
        const { w, a, b, teamId } = await legacyTeam();
        expect(a.team(teamId)!.trustState).toBe("legacy");
        const draft = await a.firstListDraft(teamId);
        expect(draft.blocked).toEqual([]);
        const entry = (u: string, role: "admin" | "member") => {
          const k = w.server.user(u).keys!;
          return { userId: u, publicKey: k.publicKey, signPublicKey: k.signPublicKey, keySig: k.keySig, role };
        };
        expect(draft.members).toEqual([entry(A, "admin"), entry(B, "member"), entry(C, "member")]);

        await a.signFirstList(teamId, draft);
        const t = w.server.team(teamId);
        expect(t.rosterSeq).toBe(1);
        const first = await serverList(w, teamId, 1, await serverKey(w, teamId, A, 1));
        expect(first.body).toMatchObject({ seq: 1, keyVersion: 1, prevHash: null, signer: A, members: draft.members });
        expect(a.team(teamId)!.trustState).toBe("trusted");
        expect(a.team(teamId)!.role).toBe("admin");
        expect(await serverTrust(w, A, teamId)).toMatchObject({ a: A, k: await signKeyHash(signPub(w, A)), s: 1, h: await rosterHash(first) });
        // Signed once: a second time (or a draft) is refused.
        await expect(a.signFirstList(teamId, draft)).rejects.toMatchObject({ code: ROSTER_INVALID });
        await expect(a.firstListDraft(teamId)).rejects.toMatchObject({ code: ROSTER_INVALID });
        // The admin's other devices open the team without a prompt.
        const again = await openSigned(w, A);
        await again.sync();
        expect(again.team(teamId)!.trustState).toBe("trusted");
        expect(names(again.team(teamId)!.vault.items())).toEqual(["One"]);
        // A plain member can't draft one.
        await expect(b.firstListDraft(teamId)).rejects.toMatchObject({ code: ROSTER_INVALID });
      });

      it("a member listed with keys that aren't theirs (a key swapped before the switch-over) is told to tell an admin", async () => {
        const { w, a, b, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        // What a server that swapped B's key earlier, and made a signing key to vouch for it, gets into seq 1.
        const key = await serverKey(w, teamId, A, 1);
        const first = await serverList(w, teamId, 1, key);
        const forged = await createSignKeys(generateKey());
        const swapped = generateKeyPair().publicKey;
        const members = first.body.members.map((m) =>
          m.userId === B ? { ...m, publicKey: toB64url(swapped), signPublicKey: forged.upload.signPublicKey, keySig: signEncryptionKey(forged.keys, B, swapped) } : m,
        );
        const list = { ...first, body: { ...first.body, members } };
        w.server.team(teamId).rosters[0]!.rosterEnc = await encryptSignedRoster(key, { teamId, keyVersion: 1 }, list);
        await b.sync();
        expect(b.team(teamId)!.lastError?.message).toContain("has a key for you that isn't yours");
        expect(b.team(teamId)!.trustState).not.toBe("trusted");
      });

      it("a stored publicKey without a valid keySig blocks seq 1", async () => {
        const { w, a, teamId } = await legacyTeam({ swapB: true });
        // C hasn't updated and unlocked yet: no signing key on the server.
        const { signPublicKey: _s, signPrivateKeyEnc: _e, keySig: _k, ...noSign } = w.server.user(C).keys!;
        w.server.user(C).keys = noSign;
        const draft = await a.firstListDraft(teamId);
        expect(draft.blocked).toEqual([
          { userId: B, email: EMAIL[B], reason: "key_unsigned" },
          { userId: C, email: EMAIL[C], reason: "no_sign_key" },
        ]);
        expect(draft.members.map((m) => m.userId)).toEqual([A]);
        const from = w.server.calls.length;
        await expect(a.signFirstList(teamId, draft)).rejects.toMatchObject({ code: FIRST_LIST_BLOCKED });
        expect(callsSince(w, A, from).filter((x) => /setMemberRole|confirmMember|rotateTeam/.test(x))).toEqual([]);
        expect(w.server.team(teamId).rosterSeq).toBeNull();
        expect(a.team(teamId)!.trustState).toBe("legacy");
        // Once C has a signing key, B's swapped key still blocks it (signFirstList works out the draft itself).
        w.server.user(C).keys = { ...noSign, signPublicKey: _s, keySig: _k, signPrivateKeyEnc: _e };
        expect((await a.firstListDraft(teamId)).blocked).toEqual([{ userId: B, email: EMAIL[B], reason: "key_unsigned" }]);
        await expect(a.signFirstList(teamId, await a.firstListDraft(teamId))).rejects.toMatchObject({ code: FIRST_LIST_BLOCKED });
        expect(w.server.team(teamId).rosterSeq).toBeNull();
      });

      it("signFirstList signs only the draft the admin reviewed: a change on the server since is refused, nothing sent (R36)", async () => {
        const { w, a, teamId } = await legacyTeam();
        const draft = await a.firstListDraft(teamId);
        const refused = { code: ROSTER_INVALID, message: "The member list changed — review it again." };
        // The server makes C an admin between the review and the signing.
        w.server.team(teamId).members.get(C)!.role = "admin";
        const from = w.server.calls.length;
        await expect(a.signFirstList(teamId, draft)).rejects.toMatchObject(refused);
        expect(callsSince(w, A, from).filter((x) => x.includes("setMemberRole"))).toEqual([]);
        expect(w.server.team(teamId).rosterSeq).toBeNull();
        expect(a.team(teamId)!.trustState).toBe("legacy");
        // A reviewed draft missing a member (or with another key) is refused the same way.
        const again = await a.firstListDraft(teamId);
        expect(again.listed.find((m) => m.userId === C)!.adminOnServer).toBe(true);
        await expect(a.signFirstList(teamId, { ...again, members: again.members.filter((m) => m.userId !== C) })).rejects.toMatchObject(refused);
        const otherKey = again.members.map((m) => (m.userId === B ? { ...m, keySig: again.members[0]!.keySig } : m));
        await expect(a.signFirstList(teamId, { ...again, members: otherKey })).rejects.toMatchObject(refused);
        expect(w.server.team(teamId).rosterSeq).toBeNull();
        // Reviewed again as it is now, it signs.
        await a.signFirstList(teamId, again);
        expect(w.server.team(teamId).rosterSeq).toBe(1);
      });

      it("seq 1 committed but its reply lost: the next sync roots on the list this account signed, and the admin keeps its role (R37)", async () => {
        const { w, a, teamId } = await legacyTeam();
        const api = (a as unknown as { api: AccountApi }).api;
        const setMemberRole = api.setMemberRole;
        api.setMemberRole = async (...args) => {
          await setMemberRole(...args);
          throw new ApiError("network", "offline");
        };
        await expect(a.signFirstList(teamId, await a.firstListDraft(teamId))).rejects.toMatchObject({ code: "network" });
        api.setMemberRole = setMemberRole;
        expect(w.server.team(teamId).rosterSeq).toBe(1);
        expect(await serverTrust(w, A, teamId)).toBeUndefined();

        await a.sync();
        expect(a.team(teamId)!.trustState).toBe("trusted");
        // Nobody was checked: it never outranks a real check made on another device.
        expect((await serverTrust(w, A, teamId))!.at).toBe("1970-01-01T00:00:00.000Z");
        expect(a.team(teamId)!.checkAdmin).toBeUndefined();
        expect(a.team(teamId)!.role).toBe("admin");
        expect(a.teamsAwaitingCheck()).toEqual([]);
        const first = await serverList(w, teamId, 1, await serverKey(w, teamId, A, 1));
        expect(await serverTrust(w, A, teamId)).toMatchObject({ a: A, k: await signKeyHash(signPub(w, A)), s: 1, h: await rosterHash(first) });
        // It can confirm someone (a signed seq 2).
        const d = await openSigned(w, D);
        await joinSigned(a, d, D, teamId);
        expect(w.server.team(teamId).rosterSeq).toBe(2);
        expect(d.team(teamId)!.trustState).toBe("trusted");
        // The account's other devices open it without a prompt.
        const again = await openSigned(w, A);
        await again.sync();
        expect(again.team(teamId)!.trustState).toBe("trusted");
        expect(again.team(teamId)!.role).toBe("admin");
      });

      it("a member's check before the admin opened the confirmation says so (R40b)", async () => {
        const { w, a, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        const d = await openSigned(w, D);
        await a.invite(teamId, EMAIL[D]!);
        await d.acceptInvite((await d.invites()).find((i) => i.teamId === teamId)!.id);
        await expect(d.checkWithAdmin(teamId)).rejects.toMatchObject({
          code: CONFIRM_NOT_STARTED,
          message: "Your admin hasn't opened your confirmation yet — ask them to start it, then try again.",
        });
        // Once the admin opened it, the check starts.
        await a.confirm(teamId, D);
        expect((await d.checkWithAdmin(teamId)).admin.userId).toBe(A);
        // An admin whose app has no signing key yet is a different answer, with its own line.
        const keys = w.server.user(A).keys!;
        const sign = keys.signPublicKey;
        keys.signPublicKey = undefined as unknown as string;
        await expect(d.checkWithAdmin(teamId)).rejects.toMatchObject({
          code: ADMIN_CANT_CHECK,
          message: "Your admin's app can't run the check yet — ask them to update and unlock it, then try again.",
        });
        keys.signPublicKey = sign;
      });

      it("a waiting member sees the admin to check with by email, open or closed (R38)", async () => {
        const { a, b, c, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        expect(b.team(teamId)).toMatchObject({ trustState: "waiting_check", checkAdmin: A, checkAdminEmail: EMAIL[A] });
        // A rotation closes the team for C (who hasn't checked): still named by email.
        await c.sync();
        await a.remove(teamId, B);
        await c.sync();
        expect(c.team(teamId)).toBeUndefined();
        expect(c.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "waiting_check", admin: A, adminEmail: EMAIL[A] }]);
        expect((await c.checkWithAdmin(teamId)).admin).toEqual({ userId: A, email: EMAIL[A] });
      });

      it("the admin is offered the check only with members whose first list it signed (R38)", async () => {
        const { w, a, b, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        expect(await a.membersAwaitingMyCheck(teamId)).toEqual([B, C]);
        // D joins through A's check: the list that adds D is A's.
        const d = await openSigned(w, D);
        await joinSigned(a, d, D, teamId);
        expect(await a.membersAwaitingMyCheck(teamId)).toEqual([B, C, D]);
        // B, checked and made an admin, confirms nobody yet; a plain member is offered nothing.
        await b.sync();
        await checkBoth(a, b, teamId, B);
        await a.setRole(teamId, B, "admin");
        await b.sync();
        expect(await b.membersAwaitingMyCheck(teamId)).toEqual([]);
        expect(await d.membersAwaitingMyCheck(teamId)).toEqual([]);
        // A member B confirms is B's to check with, not A's.
        const E = "0190a0a0-0000-7000-8000-0000000000e5";
        EMAIL[E] = "e@example.com";
        w.server.addUser(E, EMAIL[E]);
        w.keys[E] = generateKey();
        const e = await openSigned(w, E);
        await joinSigned(b, e, E, teamId);
        await a.sync();
        expect(await b.membersAwaitingMyCheck(teamId)).toEqual([E]);
        expect(await a.membersAwaitingMyCheck(teamId)).toEqual([B, C, D]);
      });

      it("a server that stops listing the team's signed list can't put an unchecked member back on the old rules, also after a reload (R39)", async () => {
        const { w, a, b, sB, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        expect(b.team(teamId)!.trustState).toBe("waiting_check");
        // The server says the team has no signed list (no rosterSeq, no lists) ...
        const t = w.server.team(teamId);
        t.rosterSeq = null;
        t.rosters = [];
        await b.sync();
        expect(b.team(teamId)!.trustState).toBe("waiting_check");
        // ... and then offers a key of its own (it holds K1 through a removed member), linked down to K1: the old
        // rules would take it.
        const k1 = await serverKey(w, teamId, A, 1);
        const forged = await forgeKey(w, teamId, 2);
        t.keyLinks.set(2, await wrapTeamKeyLink(forged, k1, { teamId, keyVersion: 2 }));
        await b.sync();
        expect(b.team(teamId)).toBeUndefined();
        expect(sealedVersions(sB, B, teamId)).toEqual([1]);
        // A fresh start of the app on this device remembers it too.
        b.lock();
        const again = await openSigned(w, B, sB);
        await again.sync();
        expect(again.team(teamId)).toBeUndefined();
        expect(sealedVersions(sB, B, teamId)).toEqual([1]);
        expect(again.teamsAwaitingCheck().map((x) => x.trustState)).toEqual(["waiting_check"]);
      });

      it("a signed team this device dropped is still a signed one when it comes back, also after a reload", async () => {
        const { w, a, b, sB, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        expect(b.team(teamId)!.trustState).toBe("waiting_check");
        await b.leave(teamId);
        expect(sB.teamsSnapshot(B)!.teams).toEqual([]);
        expect(sB.teamsSnapshot(B)!.signedTeams).toEqual([teamId]);
        b.lock();
        const again = await openSigned(w, B, sB);
        await again.sync();
        expect(sB.teamsSnapshot(B)!.signedTeams).toEqual([teamId]);
      });

      it("a check with someone who isn't the admin trusted before says so", async () => {
        const { a, b, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        const first = await b.checkWithAdmin(teamId);
        expect(first).toMatchObject({ admin: { userId: A }, warning: null });
        await checkBoth(a, b, teamId, B);
        await a.setRole(teamId, B, "admin");
        await b.sync();
        const warn = (b as unknown as { adminCheckWarning(t: string, u: string): string | null }).adminCheckWarning.bind(b);
        expect(warn(teamId, A)).toBeNull();
        expect(warn(teamId, B)).toBe("other_admin");
        expect(warn(teamId, C)).toBe("not_admin_before");
        expect(warn(teamId, D)).toBe("not_admin_before");
      });

      it("a check on a list past the verified one, with nothing rooted here, warns: the admin may have been removed since (security review 2026-12-21, finding 10)", async () => {
        const { a, b, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        await checkBoth(a, b, teamId, B);
        const { s: verified, h } = (b as unknown as { teamTrust(t: string): { s: number; h: string } }).teamTrust(teamId);
        const warn = (b as unknown as { adminCheckWarning(t: string, u: string, list?: { seq: number; h: string }): string | null }).adminCheckWarning.bind(b);
        const other = "X".repeat(43);
        // Rooted here: the walk from the verified list already showed A is still an admin.
        expect(warn(teamId, A, { seq: verified + 1, h: other })).toBeNull();
        // Nothing rooted on this device (the server withheld the verified list): nothing shows the chain from it.
        (b as unknown as { spaces: Map<string, { roster?: { clear(): void } }> }).spaces.get(teamId)!.roster!.clear();
        expect(warn(teamId, A, { seq: verified + 1, h: other })).toBe("admin_unconfirmed");
        expect(warn(teamId, A, { seq: verified, h })).toBeNull();
        // Another list with the verified one's number is another history (review 4).
        expect(warn(teamId, A, { seq: verified, h: other })).toBe("admin_unconfirmed");
        // The server names the admin, with no list at all (review 4).
        expect(warn(teamId, A)).toBe("admin_unconfirmed");
      });

      it("a list fetch that fails once still marks the team signed when the retry opens under a held key (R43)", async () => {
        const { w, a, b, sB, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        const api = (b as unknown as { api: AccountApi }).api;
        const real = api.teamRosters.bind(api);
        let calls = 0;
        api.teamRosters = async (id, since) => {
          if (id === teamId && calls++ === 0) throw new ApiError("internal", "Internal error", 500);
          return real(id, since);
        };
        await b.sync();
        expect(calls).toBeGreaterThanOrEqual(2);
        expect(b.team(teamId)!.trustState).toBe("waiting_check");
        expect(sB.teamsSnapshot(B)!.signedTeams).toContain(teamId);
        // The server then drops the list and offers a key of its own linked down to K1.
        const t = w.server.team(teamId);
        t.rosterSeq = null;
        t.rosters = [];
        await b.sync();
        expect(b.team(teamId)!.trustState).toBe("waiting_check");
        const k1 = await serverKey(w, teamId, A, 1);
        const forged = await forgeKey(w, teamId, 2);
        t.keyLinks.set(2, await wrapTeamKeyLink(forged, k1, { teamId, keyVersion: 2 }));
        await b.sync();
        expect(b.team(teamId)).toBeUndefined();
        expect(sealedVersions(sB, B, teamId)).toEqual([1]);
        b.lock();
        const again = await openSigned(w, B, sB);
        await again.sync();
        expect(again.team(teamId)).toBeUndefined();
        expect(sealedVersions(sB, B, teamId)).toEqual([1]);
      });

      it("a new device takes no first key on the server's word: a server hiding the list, the space list and rosterSeq can't make it trust a key of its own", async () => {
        const { w, a, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        // The server hides every sign that the team is signed, and B's space list (with its anchor) ...
        const t = w.server.team(teamId);
        t.rosterSeq = null;
        t.rosters = [];
        w.server.user(B).spaceList = null;
        // ... and seals a team key of its own to B's real public key.
        await forgeKey(w, teamId, 2);
        t.keyLinks.clear();
        const fresh = await openSigned(w, B);
        await fresh.sync();
        expect(fresh.team(teamId)).toBeUndefined();
        expect(fresh.teamsAwaitingCheck().map((x) => x.id)).toEqual([teamId]);
      });

      it("after a reload too, a server dropping the signed list doesn't put the team back on the old rules (R39)", async () => {
        const { w, a, b, sB, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        const t = w.server.team(teamId);
        t.rosterSeq = null;
        t.rosters = [];
        b.lock();
        const again = await openSigned(w, B, sB);
        await again.sync();
        expect(again.team(teamId)!.trustState).toBe("waiting_check");
      });

      /** A signs seq 1, makes B admin (seq 2), then member again (seq 3); a reloaded device of A follows. */
      async function demotedB() {
        const { w, a, b, c, sA, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        await checkBoth(a, b, teamId, B);
        await a.setRole(teamId, B, "admin");
        await a.setRole(teamId, B, "member");
        await a.sync();
        const t = w.server.team(teamId);
        expect(t.rosterSeq).toBe(3);
        a.lock();
        return { w, a, b, c, sA, teamId, t };
      }

      it("a reloaded creator's device with seq s withheld trusts no stale list: no signed change is possible (R41)", async () => {
        const { w, sA, teamId, t } = await demotedB();
        const all = [...t.rosters];
        t.rosters = all.filter((r) => r.seq !== 3);
        const a2 = await openSigned(w, A, sA);
        await a2.sync();
        // Not on seq 2 (where B is still an admin): no list here, and the lists are reported unavailable.
        expect(a2.listedRoles(teamId)).toBeNull();
        expect(a2.team(teamId)!.lastError?.code).toBe(ROSTER_UNTRUSTED);
        expect(a2.team(teamId)!.trustState).not.toBe("conflict");
        const before = w.server.calls.length;
        await expect(a2.setRole(teamId, B, "admin")).rejects.toBeInstanceOf(Error);
        await expect(a2.setRole(teamId, C, "admin")).rejects.toBeInstanceOf(Error);
        expect(w.server.calls.slice(before).filter((x) => x.includes("setMemberRole"))).toEqual([]);
        // Served again: the device takes seq 3, B a member.
        t.rosters = all;
        await a2.sync();
        expect(a2.listedRoles(teamId)?.get(B)).toBe("member");
        expect(a2.team(teamId)!.lastError).toBeNull();
      });

      it("a reloaded creator's device with garbage at seq s stores no conflict and isn't sent to check with itself (R41)", async () => {
        const { w, sA, teamId, t } = await demotedB();
        const all = [...t.rosters];
        const two = all.find((r) => r.seq === 2)!;
        t.rosters = all.map((r) => (r.seq === 3 ? { ...r, rosterEnc: two.rosterEnc } : r));
        const a2 = await openSigned(w, A, sA);
        await a2.sync();
        await a2.sync();
        expect(a2.team(teamId)!.trustState).not.toBe("conflict");
        expect(a2.team(teamId)!.lastError?.code).toBe(ROSTER_UNTRUSTED);
        expect(a2.teamsAwaitingCheck()).toEqual([]);
        expect(a2.team(teamId)!.checkAdmin).toBeUndefined();
        expect(a2.listedRoles(teamId)).toBeNull();
        expect(sA.teamsSnapshot(A)!.trustConflicts ?? []).toEqual([]);
        // Nothing stuck: the real list served again is taken.
        t.rosters = all;
        await a2.sync();
        expect(a2.team(teamId)!.trustState).toBe("trusted");
        expect(a2.listedRoles(teamId)?.get(B)).toBe("member");
      });

      it("a list under a key the server offered is no conflict evidence at s after a reload (R44)", async () => {
        const { w, sA, teamId, t } = await demotedB();
        const k1 = await serverKey(w, teamId, A, 1);
        const two = await serverList(w, teamId, 2, k1);
        // The server seals a key of its own as the next version and puts a list under it at s.
        const forged = await forgeKey(w, teamId, 2);
        t.rosters = [...t.rosters.filter((r) => r.seq !== 3), await forgedUnder(teamId, two, 3, 2, forged)];
        const a2 = await openSigned(w, A, sA);
        await a2.sync();
        await a2.sync();
        expect(a2.team(teamId)!.trustState).not.toBe("conflict");
        expect(a2.team(teamId)!.lastError?.code).toBe(ROSTER_UNTRUSTED);
        expect(a2.teamsAwaitingCheck()).toEqual([]);
        expect(a2.listedRoles(teamId)).toBeNull();
        expect(sA.teamsSnapshot(A)!.trustConflicts ?? []).toEqual([]);
      });

      it("a fork at s under a key held here is a conflict, shown as unverifiable for a sole admin; a self-root that reaches s clears it (R44)", async () => {
        const { w, b, sA, teamId, t } = await demotedB();
        const all = [...t.rosters];
        const k1 = await serverKey(w, teamId, A, 1);
        const two = await serverList(w, teamId, 2, k1);
        // Another seq 3 under the real key, signed by B (an admin in seq 2): opens here, another hash than s.
        t.rosters = [...all.filter((r) => r.seq !== 3), await forgedByB(w, b, teamId, two, k1)];
        const a2 = await openSigned(w, A, sA);
        await a2.sync();
        expect(a2.team(teamId)).toBeUndefined();
        expect(a2.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "unverifiable" }]);
        expect(sA.teamsSnapshot(A)!.trustConflicts!.map((x) => x.teamId)).toEqual([teamId]);
        // The real seq 3 again: a list this account signed roots and reaches s, which clears the conflict.
        t.rosters = all;
        await a2.sync();
        expect(a2.team(teamId)!.trustState).toBe("trusted");
        expect(a2.listedRoles(teamId)?.get(B)).toBe("member");
        expect(a2.teamsAwaitingCheck()).toEqual([]);
        expect(sA.teamsSnapshot(A)!.trustConflicts ?? []).toEqual([]);
      });

      it("a device left on a list below the account's s signs nothing from it (R44)", async () => {
        const { w, a, b, c, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        const a2 = await openSigned(w, A);
        await a2.sync();
        expect(a2.listedRoles(teamId)?.get(A)).toBe("admin");
        await b.sync();
        await checkBoth(a, b, teamId, B);
        await a.setRole(teamId, B, "admin");
        await a.setRole(teamId, B, "member");
        await a.sync();
        void c;
        // To a2 the server serves garbage at seq 2: a2 stays on seq 1 while the account verified seq 3.
        const t = w.server.team(teamId);
        const all = [...t.rosters];
        t.rosters = all.map((r) => (r.seq === 2 ? { ...r, rosterEnc: all[0]!.rosterEnc } : r));
        await a2.sync();
        expect(a2.team(teamId)!.trustState).toBe("trusted");
        await expect(a2.remove(teamId, C)).rejects.toMatchObject({ code: ROSTER_INVALID });
        expect(rotateCalls(w, A)).toBe(0);
        expect(w.server.calls.filter((x) => x.startsWith(`${A} removeMember`))).toEqual([]);
      });

      it("a fake rosterSeq with no list this device can open doesn't mark the team signed (R42)", async () => {
        const { w, a, sA, teamId } = await legacyTeam();
        const t = w.server.team(teamId);
        // A server without the team key names a signed list it can't make: garbage at seq 5.
        t.rosterSeq = 5;
        t.rosters = [{ seq: 5, keyVersion: 1, rosterEnc: "v1.AAAAAAAAAAAAAAAA.xxxxxxxxxxxxxxxxxxxxxxxx" }];
        await a.sync();
        expect(sA.teamsSnapshot(A)!.signedTeams ?? []).not.toContain(teamId);
        t.rosterSeq = null;
        t.rosters = [];
        await a.sync();
        expect(a.team(teamId)!.trustState).toBe("legacy");
        a.lock();
        const a2 = await openSigned(w, A, sA);
        await a2.sync();
        expect(a2.team(teamId)!.trustState).toBe("legacy");
        expect((await a2.firstListDraft(teamId)).blocked).toEqual([]);
        await a2.signFirstList(teamId, await a2.firstListDraft(teamId));
        expect(t.rosterSeq).toBe(1);
      });

      it("the escalation after a miss survives a reload, on both sides (R39)", async () => {
        const { w, a, b, sA, sB, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        const theirs = await a.checkMember(teamId, B);
        expect(theirs.ask).toHaveLength(4);
        expect(await theirs.submit(theirs.ask.map(() => "00000"))).toBe(false);
        const mine = await b.checkWithAdmin(teamId);
        expect(await mine.submit(mine.ask.map(() => "00000"))).toBe(false);
        a.lock();
        b.lock();
        const a2 = await openSigned(w, A, sA);
        const b2 = await openSigned(w, B, sB);
        await a2.sync();
        await b2.sync();
        const theirs2 = await a2.checkMember(teamId, B);
        const mine2 = await b2.checkWithAdmin(teamId);
        expect(theirs2.ask).toHaveLength(6);
        expect(mine2.ask).toHaveLength(6);
        // A pass resets it, also after a reload.
        expect(await mine2.submit(mine2.ask.map((i) => theirs2.groups[i]!))).toBe(true);
        expect(await theirs2.submit(theirs2.ask.map((i) => mine2.groups[i]!))).toBe(true);
        a2.lock();
        const a3 = await openSigned(w, A, sA);
        await a3.sync();
        expect((await a3.checkMember(teamId, B)).ask).toHaveLength(4);
      });

      it("seq 1 names only the signing admin as admin: another admin on the server goes in as a member, marked (R35)", async () => {
        const { w, a, b, teamId } = await legacyTeam({ bAdmin: true });
        expect(w.server.team(teamId).members.get(B)!.role).toBe("admin");
        const draft = await a.firstListDraft(teamId);
        expect(draft.blocked).toEqual([]);
        expect(draft.members.map((m) => [m.userId, m.role])).toEqual([
          [A, "admin"],
          [B, "member"],
          [C, "member"],
        ]);
        expect(draft.listed).toEqual([
          { userId: A, email: EMAIL[A], role: "admin", adminOnServer: false },
          { userId: B, email: EMAIL[B], role: "member", adminOnServer: true },
          { userId: C, email: EMAIL[C], role: "member", adminOnServer: false },
        ]);
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        const first = await serverList(w, teamId, 1, await serverKey(w, teamId, A, 1));
        expect(first.body.members.find((m) => m.userId === B)!.role).toBe("member");
        // B checks with A: B's own device acts as a member (the list says so), whatever the server says.
        await b.sync();
        await checkBoth(a, b, teamId, B);
        await b.sync();
        expect(b.team(teamId)!.trustState).toBe("trusted");
        expect(b.team(teamId)!.role).toBe("member");
      });

      it("making someone an admin of a signed team needs a passed check with them in this app run (R35)", async () => {
        const { w, a, b, teamId } = await legacyTeam({ bAdmin: true });
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        const from = w.server.calls.length;
        await expect(a.setRole(teamId, B, "admin")).rejects.toMatchObject({ code: CHECK_REQUIRED });
        expect(callsSince(w, A, from).filter((x) => x.includes("setMemberRole"))).toEqual([]);
        expect(w.server.team(teamId).rosterSeq).toBe(1);
        // A check that hasn't passed yet doesn't count.
        const pending = await a.checkMember(teamId, B);
        expect(await pending.submit(pending.ask.map(() => "00000"))).toBe(false);
        await expect(a.setRole(teamId, B, "admin")).rejects.toMatchObject({ code: CHECK_REQUIRED });
        // Making someone a member needs no check.
        await a.setRole(teamId, C, "member");
        expect(w.server.team(teamId).rosterSeq).toBe(2);

        await checkBoth(a, b, teamId, B);
        await a.setRole(teamId, B, "admin");
        expect(w.server.team(teamId).rosterSeq).toBe(3);
        const third = await serverList(w, teamId, 3, await serverKey(w, teamId, A, 1));
        expect(third.body.members.find((m) => m.userId === B)!.role).toBe("admin");
        await b.sync();
        expect(b.team(teamId)!.role).toBe("admin");
        // Another of A's devices didn't do that check: it can't make C an admin until it does.
        const a2 = await openSigned(w, A);
        await a2.sync();
        await expect(a2.setRole(teamId, C, "admin")).rejects.toMatchObject({ code: CHECK_REQUIRED });
        await pass(w, await a2.checkMember(teamId, C), A, C);
        await a2.setRole(teamId, C, "admin");
        expect(w.server.team(teamId).members.get(C)!.role).toBe("admin");
      });

      it("hostile server: a signing key it planted for an admin in the members view never signs a list members accept (R35)", async () => {
        const { w, a, b, c, teamId } = await legacyTeam({ bAdmin: true });
        // The server makes a signing key of its own for B, and a keySig with it over B's real X25519 key.
        const forged = await createSignKeys(generateKey());
        const forgedSig = signEncryptionKey(forged.keys, B, fromB64url(w.server.user(B).keys!.publicKey));
        w.server.signKeyOverride.set(B, { signPublicKey: forged.upload.signPublicKey, keySig: forgedSig });
        const draft = await a.firstListDraft(teamId);
        // The keySig vouches for B's real key, so B isn't blocked; but B goes in as a member.
        expect(draft.blocked).toEqual([]);
        expect(draft.members.find((m) => m.userId === B)).toMatchObject({ role: "member", signPublicKey: forged.upload.signPublicKey });
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        const t = w.server.team(teamId);
        const k1 = await serverKey(w, teamId, A, 1);
        const first = await serverList(w, teamId, 1, k1);
        expect(first.body.members.filter((m) => m.role === "admin").map((m) => m.userId)).toEqual([A]);

        // C checks with A and trusts seq 1.
        await c.sync();
        await checkBoth(a, c, teamId, C);
        await c.sync();
        expect(c.team(teamId)!.trustState).toBe("trusted");
        expect(trusted(c, teamId)!.body.seq).toBe(1);

        // A can't make B an admin without a check, and B's real device never matches the planted key's number.
        await expect(a.setRole(teamId, B, "admin")).rejects.toMatchObject({ code: CHECK_REQUIRED });
        const theirs = await a.checkMember(teamId, B);
        await b.sync();
        // B's own device refuses a starting list that holds a signing key that isn't B's.
        await expect(b.checkWithAdmin(teamId)).rejects.toMatchObject({ code: ROSTER_INVALID });
        // B's real device's QR never passes A's check of the planted key.
        expect(await theirs.submitQr(await qrOf(w, B, A))).toBe(false);

        // The server (with a removed member's K1) signs seq 2 "as B" with the planted key, for a team key of its own.
        const forgedKey = createTeamKey();
        const ref2 = { teamId, keyVersion: 2 };
        const list = await signRoster(
          { teamId, seq: 2, keyVersion: 2, prevHash: await rosterHash(first), members: first.body.members, signer: B },
          forgedKey,
          forged.keys,
        );
        expect(await verifyRosterStep(first, list, forgedKey)).toEqual({ ok: false, reason: "not_admin" });
        const rosterEnc = await encryptSignedRoster(forgedKey, ref2, list);
        t.keyLinks.set(2, await wrapTeamKeyLink(forgedKey, k1, ref2));
        t.members.get(C)!.wrappedTeamKey = await sealTeamKey(forgedKey, fromB64url(w.server.user(C).keys!.publicKey), ref2, C);
        t.rosters.push({ seq: 2, keyVersion: 2, rosterEnc });
        t.rosterSeq = 2;
        t.rosterEnc = rosterEnc;
        t.space.keyVersion = 2;
        await c.sync();
        expect(c.team(teamId)!.keyVersion).toBe(1);
        expect(trusted(c, teamId)!.body.seq).toBe(1);
        expect(c.team(teamId)!.lastError?.code).toBe(TEAM_KEY_UNTRUSTED);
      });

      it("an unchecked member reads and writes with the held key after seq 1, and takes no new list", async () => {
        const { w, a, b, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        const view = b.team(teamId)!;
        expect(view.trustState).toBe("waiting_check");
        expect(view.checkAdmin).toBe(A);
        expect(view.role).toBe("member");
        expect(b.teamsAwaitingCheck()).toEqual([]);
        expect(names(view.vault.items())).toEqual(["One"]);
        await view.vault.saveItem(null, login("Two"), null);
        await b.sync();
        await a.sync();
        expect(names(a.team(teamId)!.vault.items())).toEqual(["One", "Two"]);
        // A later list (same key) isn't taken before the check.
        await pass(w, await a.checkMember(teamId, C), A, C);
        await a.setRole(teamId, C, "admin");
        await b.sync();
        expect(trusted(b, teamId)).toBeNull();
        expect(b.team(teamId)!.trustState).toBe("waiting_check");
        expect(names(b.team(teamId)!.vault.items())).toEqual(["One", "Two"]);
      });

      it("a rotation before their check closes the team for them until they check; after the check they take the new key", async () => {
        const { w, a, b, sB, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        const first = await serverList(w, teamId, 1, await serverKey(w, teamId, A, 1));
        await b.sync();
        await a.remove(teamId, C);
        expect(w.server.team(teamId).space.keyVersion).toBe(2);
        await b.sync();
        expect(b.team(teamId)).toBeUndefined();
        expect(b.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "waiting_check", admin: A, adminEmail: EMAIL[A] }]);
        expect(sealedVersions(sB, B, teamId)).toEqual([1]);

        // The check: B with the admin who signed seq 1; A with B's keys in the signed list.
        const mine = await b.checkWithAdmin(teamId);
        expect(mine.admin).toEqual({ userId: A, email: EMAIL[A] });
        const theirs = await a.checkMember(teamId, B);
        expect(theirs.qr).not.toBe(mine.qr);
        expect(await mine.submit(mine.ask.map((i) => theirs.groups[i]!))).toBe(true);
        const from = w.server.calls.length;
        expect(await theirs.submit(theirs.ask.map((i) => mine.groups[i]!))).toBe(true);
        // The admin's pass signs and sends nothing.
        expect(callsSince(w, A, from)).toEqual([]);

        await b.sync();
        const view = b.team(teamId)!;
        expect(view.trustState).toBe("trusted");
        expect(view.keyVersion).toBe(2);
        expect(names(view.vault.items())).toEqual(["One"]);
        expect(sealedVersions(sB, B, teamId)).toEqual([1, 2]);
        expect(trusted(b, teamId)!.body.seq).toBe(2);
        expect(await serverTrust(w, B, teamId)).toMatchObject({ a: A, k: await signKeyHash(signPub(w, A)), s: 2 });
        expect(first.body.signer).toBe(A);
        // The account's other devices open it without a prompt.
        const again = await openSigned(w, B);
        await again.sync();
        expect(again.team(teamId)!.trustState).toBe("trusted");
        expect(again.team(teamId)!.keyVersion).toBe(2);
      });

      it("the admin's check of a confirmed member shows the number from the member's keys in the signed list, not the members view", async () => {
        const { w, a, b, teamId } = await legacyTeam();
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        await b.sync();
        // The server swaps B's signing key in the members view (and anywhere else it serves it).
        const forged = await createSignKeys(generateKey());
        w.server.signKeyOverride.set(B, { signPublicKey: forged.upload.signPublicKey });
        const theirs = await a.checkMember(teamId, B);
        const mine = await b.checkWithAdmin(teamId);
        // A miss asks more groups in the admin's next session for that member.
        expect(theirs.ask).toHaveLength(4);
        expect(await theirs.submit(theirs.ask.map(() => "00000"))).toBe(false);
        const next = await a.checkMember(teamId, B);
        expect(next.ask).toHaveLength(6);
        // The admin's number uses B's real key, not the swapped one: B's own device's QR passes it.
        expect(await next.submitQr(mine.qr)).toBe(true);
        expect(await mine.submit(mine.ask.map((i) => theirs.groups[i]!))).toBe(true);
        await b.sync();
        expect(b.team(teamId)!.trustState).toBe("trusted");
        expect(b.team(teamId)!.checkAdmin).toBeUndefined();
        // Only someone in the list, checked by an admin of it.
        await expect(a.checkMember(teamId, D)).rejects.toMatchObject({ code: ROSTER_INVALID });
        await expect(b.checkMember(teamId, A)).rejects.toMatchObject({ code: ROSTER_INVALID });
      });

      it("signFirstList after an unsigned rotation landed (not yet taken here) is refused and stores nothing; after a sync it signs seq 1 at the new version (R27)", async () => {
        const { w, a, b, teamId } = await legacyTeam();
        // A's older app (signed lists off) rotates the still-unsigned team.
        const old = await open(w, A);
        await old.sync();
        w.server.team(teamId).rotationPending = true;
        await old.sync();
        expect(w.server.team(teamId).space.keyVersion).toBe(2);
        await b.sync(); // B takes version 2 by the old rules: the team has no signed list yet.
        // This device can't check the new key yet (its links don't come), so it still drafts at version 1.
        w.server.failKeyLinks = 1000;
        const from = w.server.calls.length;
        await expect(a.signFirstList(teamId, await a.firstListDraft(teamId))).rejects.toMatchObject({ code: ROSTER_INVALID, message: expect.stringContaining("sync and try again") });
        expect(callsSince(w, A, from).filter((x) => x.includes("setMemberRole"))).toHaveLength(1);
        const t = w.server.team(teamId);
        expect(t.rosterSeq).toBeNull();
        expect(t.rosters).toEqual([]);
        expect(await serverTrust(w, A, teamId)).toBeUndefined();
        expect(trusted(a, teamId)).toBeNull();
        expect(a.team(teamId)!.trustState).toBe("legacy");
        // Once the new key is taken here, the same call signs seq 1 at version 2.
        w.server.failKeyLinks = 0;
        await a.sync();
        expect(a.team(teamId)!.keyVersion).toBe(2);
        await a.signFirstList(teamId, await a.firstListDraft(teamId));
        expect(t.rosters.map((r) => [r.seq, r.keyVersion])).toEqual([[1, 2]]);
        const first = await serverList(w, teamId, 1, await serverKey(w, teamId, A, 2));
        expect(first.body).toMatchObject({ seq: 1, keyVersion: 2, signer: A });
        expect(a.team(teamId)!.trustState).toBe("trusted");
        // B (unchecked, holding version 2 from before seq 1) keeps reading.
        await b.sync();
        expect(names(b.team(teamId)!.vault.items())).toEqual(["One"]);
      });

      describe("an unchecked member's key change needs an admin's check first", () => {
        /** Before seq 1 the server made a signing key of its own for B and vouched for B's real old key with it. */
        async function forgedSignKeyInFirstList() {
          const t = await legacyTeam();
          const { w, a, teamId } = t;
          const real = w.server.user(B).keys!;
          const forged = await createSignKeys(generateKey());
          w.server.user(B).keys = { ...real, signPublicKey: forged.upload.signPublicKey, keySig: signEncryptionKey(forged.keys, B, fromB64url(real.publicKey)) };
          const draft = await a.firstListDraft(teamId);
          expect(draft.blocked).toEqual([]);
          await a.signFirstList(teamId, draft);
          return { ...t, forged };
        }

        it("a new key vouched for by a signing key nobody checked is not sealed to: the key change stops, naming the member", async () => {
          const { w, a, teamId, forged } = await forgedSignKeyInFirstList();
          const serverPair = generateKeyPair();
          w.server.user(B).keys = { ...w.server.user(B).keys!, publicKey: toB64url(serverPair.publicKey), keySig: signEncryptionKey(forged.keys, B, serverPair.publicKey) };
          w.server.team(teamId).rotationPending = true;
          const from = w.server.calls.length;
          await a.sync();
          expect(a.team(teamId)!.lastError).toMatchObject({ code: MEMBER_CHECK_NEEDED, message: expect.stringContaining(EMAIL[B]!) });
          expect(callsSince(w, A, from).filter((x) => x.includes("rotateTeam"))).toEqual([]);
          expect(w.server.team(teamId).space.keyVersion).toBe(1);
          expect(await a.membersAwaitingMyCheck(teamId)).toContain(B);
        });

        it("the key it was listed with keeps being used while it is what the server reports: the key change goes on without a check", async () => {
          const { w, a, teamId } = await forgedSignKeyInFirstList();
          w.server.team(teamId).rotationPending = true;
          await a.sync();
          expect(a.team(teamId)!.lastError).toBeNull();
          expect(w.server.team(teamId).space.keyVersion).toBe(2);
        });

        it("a switched-over member's own account-key change is taken once an admin checked them", async () => {
          const { w, a, teamId } = await legacyTeam();
          await a.signFirstList(teamId, await a.firstListDraft(teamId));
          const { r } = await reencrypt(w, B);
          await a.sync();
          expect(a.team(teamId)!.lastError?.code).toBe(MEMBER_CHECK_NEEDED);
          expect(w.server.team(teamId).space.keyVersion).toBe(1);
          const b2 = await openSigned(w, B);
          await b2.sync();
          await checkBoth(a, b2, teamId, B);
          await a.sync();
          expect(a.team(teamId)!.lastError).toBeNull();
          expect(w.server.team(teamId).space.keyVersion).toBe(2);
          expect(trusted(a, teamId)!.body.members.find((m) => m.userId === B)!.publicKey).toBe(r.userKeys.publicKey);
        });

        it("another admin device that didn't do the check stops too (the check isn't taken from the list)", async () => {
          const { w, a, teamId } = await legacyTeam();
          await a.signFirstList(teamId, await a.firstListDraft(teamId));
          await reencrypt(w, B);
          const a2 = await openSigned(w, A);
          await a2.sync();
          expect(a2.team(teamId)!.lastError?.code).toBe(MEMBER_CHECK_NEEDED);
          expect(w.server.team(teamId).space.keyVersion).toBe(1);
          void a;
        });
      });

      it("with signed lists off there is no first list to sign", async () => {
        const w = world();
        const a = await open(w, A);
        const teamId = await a.createTeam("Ops");
        await expect(a.firstListDraft(teamId)).rejects.toMatchObject({ code: SIGNED_ROSTERS_OFF });
        await expect(a.signFirstList(teamId, { members: [], blocked: [], listed: [] })).rejects.toMatchObject({ code: SIGNED_ROSTERS_OFF });
        await expect(a.checkMember(teamId, A)).rejects.toMatchObject({ code: SIGNED_ROSTERS_OFF });
        expect(w.server.team(teamId).rosterSeq).toBeNull();
      });
    });

    describe("hostile server", () => {
      it("the H1 forgery is refused: a removed member and the server forge v+1 with a list the removed member signed", async () => {
        const { w, a, b, c, storageC, teamId } = await team3();
        const t = w.server.team(teamId);
        const k1 = await serverKey(w, teamId, B, 1);
        const before = await serverList(w, teamId, t.rosterSeq!, k1);
        const bSign = b.signKeys();
        await a.remove(teamId, B);
        expect(t.space.keyVersion).toBe(2);
        const seq = t.rosterSeq!;
        // The server hides A's rotation from C and, with B (who still holds K1), forges version 2.
        const forged = createTeamKey();
        const ref2 = { teamId, keyVersion: 2 };
        t.members.get(C)!.wrappedTeamKey = await sealTeamKey(forged, fromB64url(w.server.user(C).keys!.publicKey), ref2, C);
        t.keyLinks.set(2, await wrapTeamKeyLink(forged, k1, ref2));
        const list = await signRoster(
          { teamId, seq, keyVersion: 2, prevHash: await rosterHash(before), members: before.body.members.filter((m) => m.userId !== B), signer: B },
          forged,
          bSign,
        );
        const rosterEnc = await encryptSignedRoster(forged, ref2, list);
        t.rosters[t.rosters.length - 1] = { seq, keyVersion: 2, rosterEnc };
        t.rosterEnc = rosterEnc;
        const writes = t.space.writeSpaces.length;

        await c.sync();
        expect(c.team(teamId)!.keyVersion).toBe(1);
        expect(c.team(teamId)!.lastError?.code).toBe(TEAM_KEY_UNTRUSTED);
        expect(sealedVersions(storageC, C, teamId)).toEqual([1]);
        expect(trusted(c, teamId)!.body.seq).toBe(seq - 1);
        // Nothing is ever written under K′.
        await c.team(teamId)!.vault.saveItem(null, login("Two"), null);
        await c.sync();
        expect(t.space.writeSpaces.slice(writes).filter((x) => x.keyVersion === 2)).toEqual([]);
        expect(c.team(teamId)!.keyVersion).toBe(1);
      });

      it("createTeam committed but its reply lost: the team roots on the list this account signed, and opens once acknowledged (R37)", async () => {
        const w = world();
        const a = await openSigned(w, A);
        await a.sync();
        const api = (a as unknown as { api: AccountApi }).api;
        const createTeam = api.createTeam;
        let teamId = "";
        api.createTeam = async (b) => {
          teamId = (await createTeam(b)).id;
          throw new ApiError("network", "offline");
        };
        await expect(a.createTeam("Ops")).rejects.toMatchObject({ code: "network" });
        api.createTeam = createTeam;
        expect(w.server.team(teamId).rosterSeq).toBe(1);
        await a.sync();
        // Signed by this account's own key: not waiting for a check with itself. Shown as a team this device
        // didn't see made, until the user says they know it.
        expect(a.teamsAwaitingCheck()).toEqual([]);
        const view = a.team(teamId)!;
        expect(view.trustState).toBe("trusted");
        expect(view.role).toBe("admin");
        expect(view.unverified).toBe(true);
        await a.acknowledgeTeam(teamId);
        await a.sync();
        expect(await serverTrust(w, A, teamId)).toMatchObject({ a: A, s: 1 });
        const b = await openSigned(w, B);
        await joinSigned(a, b, B, teamId);
        expect(b.team(teamId)!.trustState).toBe("trusted");
      });

      it("a third device of the creator after the server forged its sealed key: unverifiable, never waiting for a check with itself (R37)", async () => {
        const w = world();
        const a = await openSigned(w, A);
        const teamId = await a.createTeam("Ops");
        await a.team(teamId)!.vault.saveItem(null, login("One"), null);
        await a.sync();
        const a2 = await openSigned(w, A);
        await a2.sync();
        expect(names(a2.team(teamId)!.vault.items())).toEqual(["One"]);
        // The server seals a key of its own to A for the current version.
        await forgeKey(w, teamId, 1);
        const a3 = await openSigned(w, A);
        await a3.sync();
        expect(a3.team(teamId)).toBeUndefined();
        expect(a3.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "unverifiable" }]);
        expect(a3.teams()).toEqual([]);
        await a3.sync();
        expect(a3.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "unverifiable" }]);
      });

      it("a server promoting someone to admin without a list is ignored; that person's signed list is refused (not_admin)", async () => {
        const { w, b, c, teamId } = await team3();
        const t = w.server.team(teamId);
        t.members.get(B)!.role = "admin";
        await b.sync();
        await c.sync();
        expect(b.team(teamId)!.role).toBe("member");
        // B's own device doesn't act as an admin: no rotation, no signed role change.
        t.rotationPending = true;
        await b.sync();
        expect(rotateCalls(w, B)).toBe(0);
        await expect(b.setRole(teamId, C, "admin")).rejects.toMatchObject({ code: ROSTER_INVALID });
        expect(w.server.calls).not.toContain(`${B} setMemberRole ${teamId}`);
        t.rotationPending = false;

        // A list B signs anyway (the server appends it) is refused by C.
        const k1 = await serverKey(w, teamId, C, 1);
        const cur = await serverList(w, teamId, t.rosterSeq!, k1);
        const list = await signRoster(
          {
            teamId,
            seq: cur.body.seq + 1,
            keyVersion: 1,
            prevHash: await rosterHash(cur),
            members: cur.body.members.map((m) => (m.userId === B ? { ...m, role: "admin" as const } : m)),
            signer: B,
          },
          k1,
          b.signKeys(),
        );
        const rosterEnc = await encryptSignedRoster(k1, { teamId, keyVersion: 1 }, list);
        t.rosters.push({ seq: list.body.seq, keyVersion: 1, rosterEnc });
        t.rosterSeq = list.body.seq;
        t.rosterEnc = rosterEnc;
        await c.sync();
        expect(c.team(teamId)!.lastError).toMatchObject({ code: ROSTER_UNTRUSTED, message: expect.stringContaining("not_admin") });
        expect(trusted(c, teamId)!.body.seq).toBe(cur.body.seq);
        expect((await serverTrust(w, C, teamId))!.s).toBe(cur.body.seq);
        // The team stays open on the list it trusts.
        expect(names(c.team(teamId)!.vault.items())).toEqual(["One"]);
      });

      it("walks five lists forward after being away (Review Focus 1)", async () => {
        const w = world();
        const a = await openSigned(w, A);
        const b = await openSigned(w, B);
        const storageC = new MemoryStorage();
        const c = await openSigned(w, C, storageC);
        const d = await openSigned(w, D);
        const teamId = await a.createTeam("Ops");
        await joinSigned(a, c, C, teamId);
        await a.team(teamId)!.vault.saveItem(null, login("One"), null);
        await a.sync();
        await c.sync();
        expect(trusted(c, teamId)!.body.seq).toBe(2);
        c.lock();

        await joinSigned(a, b, B, teamId); // seq 3
        await a.setRole(teamId, B, "admin"); // seq 4
        await b.sync();
        await joinSigned(b, d, D, teamId); // seq 5, signed by B
        await b.remove(teamId, D); // seq 6, key version 2, signed by B
        await a.sync();
        await a.setRole(teamId, B, "member"); // seq 7, signed by A
        expect(w.server.team(teamId).rosterSeq).toBe(7);

        await c.unlock(w.keys[C]!, w.server.user(C).keys);
        await c.sync();
        const list = trusted(c, teamId)!;
        expect(list.body.seq).toBe(7);
        expect(list.body.keyVersion).toBe(2);
        expect(c.team(teamId)!.keyVersion).toBe(2);
        expect(c.team(teamId)!.lastError).toBeNull();
        expect(c.team(teamId)!.trustState).toBe("trusted");
        expect(sealedVersions(storageC, C, teamId)).toEqual([1, 2]);
        expect(names(c.team(teamId)!.vault.items())).toEqual(["One"]);
        expect(await serverTrust(w, C, teamId)).toMatchObject({ s: 7, h: await rosterHash(list) });
      });

      it("a new device of a checked account opens the team without a prompt", async () => {
        const { w, a, teamId } = await team3();
        const b2 = await openSigned(w, B);
        await b2.sync();
        expect(b2.team(teamId)!.trustState).toBe("trusted");
        expect(b2.team(teamId)!.unverified).toBe(false);
        expect(names(b2.team(teamId)!.vault.items())).toEqual(["One"]);
        expect(b2.teamsAwaitingCheck()).toEqual([]);
        // The creator's new device too, and it can sign the next change at once.
        const a2 = await openSigned(w, A);
        await a2.sync();
        expect(a2.team(teamId)!.trustState).toBe("trusted");
        const check = await a2.checkMember(teamId, C);
        expect(await check.submitQr(await qrOf(w, C, A))).toBe(true);
        await a2.setRole(teamId, C, "admin");
        await a.sync();
        expect(trusted(a, teamId)!.body.seq).toBe(w.server.team(teamId).rosterSeq);
      });

      it("a new device opens the team from the check alone (no list verified yet), through the list that adds the member", async () => {
        const w = world();
        const a = await openSigned(w, A);
        const b = await openSigned(w, B);
        const teamId = await a.createTeam("Ops");
        await a.invite(teamId, EMAIL[B]!);
        await b.acceptInvite((await b.invites())[0]!.id);
        await b.sync(); // the space list is on the server, so the check goes up
        const check = await a.confirm(teamId, B);
        const mine = await b.checkWithAdmin(teamId);
        expect(await mine.submit(mine.ask.map((i) => check.groups[i]!))).toBe(true);
        expect(await check.submit(check.ask.map((i) => mine.groups[i]!))).toBe(true);
        await check.commit();
        expect((await serverTrust(w, B, teamId))!.s).toBeUndefined();
        const b2 = await openSigned(w, B);
        await b2.sync();
        expect(b2.team(teamId)!.trustState).toBe("trusted");
        expect(trusted(b2, teamId)!.body.seq).toBe(2);
      });

      it("a member the server lists as accepted again is warned when it names the admin checked with before (review 4)", async () => {
        const { w, a, c, teamId } = await team3();
        expect((await serverTrust(w, C, teamId))!.s).toBeDefined();
        await a.remove(teamId, C);
        await c.sync();
        expect(c.team(teamId)).toBeUndefined();
        await a.invite(teamId, EMAIL[C]!);
        await c.acceptInvite((await c.invites()).find((i) => i.teamId === teamId)!.id);
        const check = await a.confirm(teamId, C);
        // Nothing here shows A is still an admin in the lists after the one this account verified.
        const mine = await c.checkWithAdmin(teamId);
        expect(mine).toMatchObject({ admin: { userId: A }, warning: "admin_unconfirmed" });
        // Only a warning: a real re-invite still goes through.
        expect(await mine.submit(mine.ask.map((i) => check.groups[i]!))).toBe(true);
      });

      it("another device's s that the chain reaches with a different hash is a conflict; a new check clears it", async () => {
        const { w, a, c, teamId } = await team3();
        const seq = trusted(c, teamId)!.body.seq;
        await a.setRole(teamId, B, "admin"); // seq + 1, not seen by C yet
        // Another of C's devices claims it verified seq + 1 with some other hash (same check).
        const u = w.server.user(C);
        const list = await decryptSpaceList(w.keys[C]!, C, u.spaceList!.enc);
        const entry = list.entries[teamId]!;
        entry.trust = { ...entry.trust!, s: seq + 1, h: "X".repeat(43) };
        list.version++;
        u.spaceList = { enc: await encryptSpaceList(w.keys[C]!, C, list), revision: u.spaceList!.revision + 1 };

        await c.sync();
        expect(c.team(teamId)).toBeUndefined();
        expect(c.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "conflict", admin: A, adminEmail: EMAIL[A] }]);
        expect(spaceOf(c, teamId).lastError?.code).toBe(TEAM_TRUST_CONFLICT);
        // Still closed on the next sync.
        await c.sync();
        expect(c.team(teamId)).toBeUndefined();

        // A new check with the admin who signed the newest list clears it.
        const recheck = await c.checkWithAdmin(teamId);
        expect(recheck.admin.userId).toBe(A);
        // Two histories: the one offered may be from an admin removed in the other (review 4).
        expect(recheck.warning).toBe("admin_unconfirmed");
        expect(await recheck.submitQr(await qrOf(w, A, C, teamId))).toBe(true);
        expect(c.team(teamId)!.trustState).toBe("trusted");
        expect(c.teamsAwaitingCheck()).toEqual([]);
        await c.sync();
        expect(c.team(teamId)!.trustState).toBe("trusted");
        expect(names(c.team(teamId)!.vault.items())).toEqual(["One"]);
        const newest = await serverList(w, teamId, seq + 1, await serverKey(w, teamId, C, 1));
        expect(await serverTrust(w, C, teamId)).toMatchObject({ a: A, s: seq + 1, h: await rosterHash(newest) });
      });

      it("a gap below the account's s is unavailable, not a conflict: the team stays open and catches up once the list is back", async () => {
        const { w, a, c, teamId } = await team3();
        const t = w.server.team(teamId);
        const seq = t.rosterSeq!;
        await a.setRole(teamId, B, "admin");
        await a.setRole(teamId, B, "member");
        // C's other device verifies both lists: the account's s is seq + 2.
        const c2 = await openSigned(w, C);
        await c2.sync();
        expect((await serverTrust(w, C, teamId))!.s).toBe(seq + 2);
        // The server leaves seq + 1 out for this device.
        const i = t.rosters.findIndex((r) => r.seq === seq + 1);
        const [hidden] = t.rosters.splice(i, 1);
        await c.sync();
        expect(c.team(teamId)).toBeDefined();
        expect(c.team(teamId)!.lastError).toMatchObject({ code: ROSTER_UNTRUSTED, message: expect.stringContaining("unavailable") });
        expect(c.teamsAwaitingCheck()).toEqual([]);
        expect(trusted(c, teamId)!.body.seq).toBe(seq);
        expect(names(c.team(teamId)!.vault.items())).toEqual(["One"]);
        // Back again: the device walks on, nothing was recorded as a conflict.
        t.rosters.splice(i, 0, hidden!);
        await c.sync();
        expect(c.team(teamId)!.trustState).toBe("trusted");
        expect(c.team(teamId)!.lastError).toBeNull();
        expect(trusted(c, teamId)!.body.seq).toBe(seq + 2);
      });

      it("a list at the account's s that isn't there after a reload is unavailable: the team stays open on its held key", async () => {
        const { w, c, storageC, teamId } = await team3();
        const t = w.server.team(teamId);
        const seq = t.rosterSeq!;
        expect((await serverTrust(w, C, teamId))!.s).toBe(seq);
        c.lock();
        const i = t.rosters.findIndex((r) => r.seq === seq);
        const [hidden] = t.rosters.splice(i, 1);
        const again = await openSigned(w, C, storageC);
        await again.sync();
        expect(again.team(teamId)).toBeDefined();
        expect(again.team(teamId)!.lastError).toMatchObject({ code: ROSTER_UNTRUSTED, message: expect.stringContaining("unavailable") });
        expect(again.teamsAwaitingCheck()).toEqual([]);
        expect(names(again.team(teamId)!.vault.items())).toEqual(["One"]);
        t.rosters.splice(i, 0, hidden!);
        await again.sync();
        expect(again.team(teamId)!.trustState).toBe("trusted");
        expect(trusted(again, teamId)!.body.seq).toBe(seq);
      });

      it("a step that fails below the account's s is a conflict: another device verified a different history", async () => {
        const { w, a, b, c, teamId } = await team3();
        const t = w.server.team(teamId);
        const seq = t.rosterSeq!;
        const k1 = await serverKey(w, teamId, C, 1);
        const prev = await serverList(w, teamId, seq, k1);
        await a.setRole(teamId, B, "admin");
        await a.setRole(teamId, B, "member");
        const c2 = await openSigned(w, C);
        await c2.sync();
        expect((await serverTrust(w, C, teamId))!.s).toBe(seq + 2);
        // To this device the server shows another seq + 1 (B's, refused: not_admin).
        const i = t.rosters.findIndex((r) => r.seq === seq + 1);
        t.rosters[i] = await forgedByB(w, b, teamId, prev, k1);
        await c.sync();
        expect(c.team(teamId)).toBeUndefined();
        expect(c.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "conflict", admin: A, adminEmail: EMAIL[A] }]);
      });

      it("a list that doesn't open below the account's s is no conflict: the team stays on its list and tries again (R43)", async () => {
        const { w, a, c, storageC, teamId } = await team3();
        const t = w.server.team(teamId);
        const seq = t.rosterSeq!;
        await a.setRole(teamId, B, "admin");
        await a.setRole(teamId, B, "member");
        const c2 = await openSigned(w, C);
        await c2.sync();
        expect((await serverTrust(w, C, teamId))!.s).toBe(seq + 2);
        // To this device the server serves garbage at seq + 1 (another list's blob: no team key needed).
        const all = [...t.rosters];
        const other = all.find((r) => r.seq === seq)!;
        t.rosters = all.map((r) => (r.seq === seq + 1 ? { ...r, rosterEnc: other.rosterEnc } : r));
        await c.sync();
        await c.sync();
        expect(c.team(teamId)!.trustState).toBe("trusted");
        expect(c.team(teamId)!.lastError?.code).toBe(ROSTER_UNTRUSTED);
        expect(c.teamsAwaitingCheck()).toEqual([]);
        expect(storageC.teamsSnapshot(C)!.trustConflicts ?? []).toEqual([]);
        // Served again: the device walks on to seq + 2.
        t.rosters = all;
        await c.sync();
        expect(c.team(teamId)!.trustState).toBe("trusted");
        expect(c.team(teamId)!.lastError).toBeNull();
        expect(spaceOf(c, teamId).roster!.current()!.body.seq).toBe(seq + 2);
      });

      it("a list under a key the server offered is no conflict evidence below s in memory (R44)", async () => {
        const { w, a, c, storageC, teamId } = await team3();
        const t = w.server.team(teamId);
        const seq = t.rosterSeq!;
        await a.setRole(teamId, B, "admin");
        await a.setRole(teamId, B, "member");
        const c2 = await openSigned(w, C);
        await c2.sync();
        expect((await serverTrust(w, C, teamId))!.s).toBe(seq + 2);
        const k1 = await serverKey(w, teamId, C, 1);
        const cur = await serverList(w, teamId, seq, k1);
        const all = [...t.rosters];
        const forged = await forgeKey(w, teamId, 2);
        t.rosters = [...all.filter((r) => r.seq <= seq), await forgedUnder(teamId, cur, seq + 1, 2, forged)];
        await c.sync();
        await c.sync();
        // Not a conflict: the team stays open on its list and key; the offered key isn't taken.
        expect(c.team(teamId)!.trustState).toBe("trusted");
        expect(c.team(teamId)!.keyVersion).toBe(1);
        expect(c.team(teamId)!.lastError?.code).not.toBe(TEAM_TRUST_CONFLICT);
        expect(c.teamsAwaitingCheck()).toEqual([]);
        expect(storageC.teamsSnapshot(C)!.trustConflicts ?? []).toEqual([]);
      });

      it("two devices of the account with the same s and different h is a conflict", async () => {
        const { w, c, teamId } = await team3();
        const u = w.server.user(C);
        const list = await decryptSpaceList(w.keys[C]!, C, u.spaceList!.enc);
        const entry = list.entries[teamId]!;
        entry.trust = { ...entry.trust!, h: "X".repeat(43) };
        list.version++;
        u.spaceList = { enc: await encryptSpaceList(w.keys[C]!, C, list), revision: u.spaceList!.revision + 1 };
        await c.sync();
        expect(c.team(teamId)).toBeUndefined();
        expect(c.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "conflict", admin: A, adminEmail: EMAIL[A] }]);
      });
    });

    describe("admin changes", () => {
      it("a team closed on this device (its own check conflicts) takes no rename or notes either", async () => {
        const { a, teamId } = await team3();
        (spaceOf(a, teamId) as unknown as { selfConflict: boolean }).selfConflict = true;
        await expect(a.rename(teamId, "Renamed")).rejects.toMatchObject({ code: TEAM_TRUST_CONFLICT });
        await expect(a.saveNotes(teamId, { removals: [] })).rejects.toMatchObject({ code: TEAM_TRUST_CONFLICT });
      });

      it("remove while the lists can't be fetched after a reload: no DELETE, no rotation, roster_invalid", async () => {
        const { w, a, storageA, teamId } = await team3();
        a.lock();
        w.server.rostersFail = true;
        w.server.requireSignedRosters = false; // a server that would take a plain DELETE
        const again = await openSigned(w, A, storageA);
        await again.sync();
        expect(again.team(teamId)).toBeDefined();
        // Without the trusted list this device doesn't act as an admin.
        expect(again.team(teamId)!.role).toBe("member");
        const from = w.server.calls.length;
        await expect(again.remove(teamId, B)).rejects.toMatchObject({ code: ROSTER_INVALID });
        await expect(again.setRole(teamId, B, "admin")).rejects.toMatchObject({ code: ROSTER_INVALID });
        expect(callsSince(w, A, from).filter((x) => /removeMember|rotateTeam|setMemberRole/.test(x))).toEqual([]);
        expect(w.server.team(teamId).members.has(B)).toBe(true);
        // Once the lists come back it works.
        w.server.rostersFail = false;
        await again.sync();
        expect(again.team(teamId)!.role).toBe("admin");
        await again.remove(teamId, B);
        expect(w.server.team(teamId).members.has(B)).toBe(false);
        expect(w.server.team(teamId).space.keyVersion).toBe(2);
      });

      it("a member the server calls confirmed but who isn't in the trusted list is removed with a key change, never a plain DELETE (tenth review)", async () => {
        const { w, a, teamId } = await team3();
        const d = await openSigned(w, D);
        await a.invite(teamId, EMAIL[D]!);
        await d.acceptInvite((await d.invites())[0]!.id);
        // Given the key without being listed (an admin's unsigned confirm, or a list that leaves them out).
        w.server.team(teamId).members.get(D)!.status = "confirmed";
        w.server.requireSignedRosters = false;
        const from = w.server.calls.length;
        await a.remove(teamId, D);
        const calls = callsSince(w, A, from).filter((x) => /removeMember|rotateTeam/.test(x));
        expect(calls.some((x) => /rotateTeam/.test(x))).toBe(true);
        expect(calls.some((x) => /removeMember/.test(x))).toBe(false);
        expect(w.server.team(teamId).members.has(D)).toBe(false);
        expect(w.server.team(teamId).space.keyVersion).toBe(2);
        // The next key change isn't stopped by them any more.
        await a.remove(teamId, C);
        expect(w.server.team(teamId).space.keyVersion).toBe(3);
      });

      it("a plain member's remove is refused here: not an admin in the trusted list (roster_invalid)", async () => {
        const { w, b, teamId } = await team3();
        w.server.team(teamId).members.get(B)!.role = "admin";
        const from = w.server.calls.length;
        await expect(b.remove(teamId, C)).rejects.toMatchObject({ code: ROSTER_INVALID, message: expect.stringContaining("not an admin") });
        expect(callsSince(w, B, from).filter((x) => /removeMember|rotateTeam/.test(x))).toEqual([]);
      });

      it("a signed team never takes an unsigned change, even when its trust state was never worked out", async () => {
        const { w, a, teamId } = await team3();
        // As if activate had failed before it looked at the lists.
        spaceOf(a, teamId).trustState = "legacy";
        const from = w.server.calls.length;
        await expect(a.setRole(teamId, B, "admin")).rejects.toMatchObject({ code: ROSTER_INVALID });
        await expect(a.remove(teamId, B)).rejects.toMatchObject({ code: ROSTER_INVALID });
        expect(callsSince(w, A, from).filter((x) => /removeMember|rotateTeam|setMemberRole/.test(x))).toEqual([]);
      });

      it("someone who is being removed loses access first, also when they keep the rotation from finishing", async () => {
        const { w, a, b, teamId } = await team3();
        const t = w.server.team(teamId);
        // B writes to the team each time A's rotation is about to land.
        let refused = 0;
        w.server.rotateGate = async () => {
          const r = await w.server.client(B).putTeamNotes(teamId, { notesEnc: "v1.x.y", keyVersion: 1 }).catch((e: ApiError) => e);
          if (r instanceof ApiError && r.code === "not_found") refused++;
        };
        w.server.failRotations = 100;
        await expect(a.remove(teamId, B)).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("no longer open this team") });
        expect(refused).toBe(5);
        expect(t.members.get(B)!.suspended).toBe(true);
        expect((await a.members(teamId)).members.find((m) => m.userId === B)).toMatchObject({ suspended: true });
        await b.sync();
        expect(b.team(teamId)).toBeUndefined();

        // This device remembers the removal it started: the next sync finishes it.
        w.server.failRotations = 0;
        w.server.rotateGate = null;
        expect(a.team(teamId)!.rotationPending).toBe(true);
        await a.sync();
        expect(t.members.has(B)).toBe(false);
        expect(t.space.keyVersion).toBe(2);
        expect(a.team(teamId)!.rotationPending).toBe(false);
      });

      it("a removal that failed isn't forgotten when the server quietly gives access back and says nothing is owed", async () => {
        const { w, a, teamId } = await team3();
        const t = w.server.team(teamId);
        w.server.failRotations = 100;
        await expect(a.remove(teamId, B)).rejects.toMatchObject({ code: "conflict" });
        w.server.failRotations = 0;
        // The server lets B back in and drops the flag.
        t.members.get(B)!.suspended = false;
        t.rotationPending = false;
        await a.sync();
        expect(t.members.has(B)).toBe(false);
        expect(t.space.keyVersion).toBe(2);
      });

      it("giving access back calls off what this device remembered", async () => {
        const { w, a, teamId } = await team3();
        const t = w.server.team(teamId);
        w.server.failRotations = 100;
        await expect(a.remove(teamId, B)).rejects.toMatchObject({ code: "conflict" });
        w.server.failRotations = 0;
        await a.giveAccessBack(teamId, B);
        expect(a.team(teamId)!.rotationPending).toBe(false);
        await a.sync();
        expect(t.members.get(B)!.suspended).toBe(false);
        expect(t.space.keyVersion).toBe(1);
      });

      it("a removal this device still owes goes along with the next one, even when the server gave access back (seventh review)", async () => {
        const { w, a, teamId } = await team3();
        const t = w.server.team(teamId);
        w.server.failRotations = 100;
        await expect(a.remove(teamId, B)).rejects.toMatchObject({ code: "conflict" });
        w.server.failRotations = 0;
        // The server quietly lifts B's suspension; removing C still removes B, who doesn't get the new key.
        t.members.get(B)!.suspended = false;
        await a.remove(teamId, C);
        expect([t.members.has(B), t.members.has(C)]).toEqual([false, false]);
        expect(t.space.keyVersion).toBe(2);
      });

      it("two removals that aren't finished, started elsewhere, are finished in one step, as the admin says", async () => {
        const { w, a, teamId } = await team3();
        const t = w.server.team(teamId);
        // Suspended by another admin's device: nothing remembered here.
        t.members.get(B)!.suspended = true;
        t.members.get(C)!.suspended = true;
        await a.sync();
        // Each one's rotation stops at the other.
        await expect(a.remove(teamId, C)).rejects.toMatchObject({ code: REMOVAL_UNFINISHED });
        expect([t.members.get(B)!.suspended, t.members.get(C)!.suspended]).toEqual([true, true]);
        await a.remove(teamId, B, { alongWith: [C] });
        expect([t.members.has(B), t.members.has(C)]).toEqual([false, false]);
        expect(t.space.keyVersion).toBe(2);
        // Each item is listed once, under the last of the two.
        const notes = await a.notes(teamId);
        expect(notes.removals.flatMap((r) => r.itemIds).length).toBe(t.space.itemRows.size);
      });

      it("a member list nobody can open, stored by an admin, gives way to the rotation that removes them", async () => {
        const { w, a, c, teamId } = await team3();
        const t = w.server.team(teamId);
        t.members.get(B)!.role = "admin";
        await w.server.client(B).setMemberRole(teamId, B, { role: "admin", rosterSeq: t.rosterSeq! + 1, keyVersion: 1, rosterEnc: "v1.AAAAAAAAAAAAAAAA.AAAA" });
        await a.sync();
        await a.remove(teamId, B);
        expect(t.members.has(B)).toBe(false);
        expect(t.space.keyVersion).toBe(2);
        // The chain goes on from the list everyone trusts: the others take the new key and list.
        await c.sync();
        expect(c.team(teamId)!.keyVersion).toBe(2);
        expect(c.team(teamId)!.lastError).toBeNull();
      });

      it("removing someone who already left settles with their key change, without five failed tries", async () => {
        const { w, a, b, teamId } = await team3();
        await b.leave(teamId);
        const from = w.server.calls.length;
        await a.remove(teamId, B);
        expect(w.server.team(teamId).space.keyVersion).toBe(2);
        expect(callsSince(w, A, from).filter((x) => x.includes("rotateTeam")).length).toBe(1);
      });

      it("notes or a name no key opens don't keep the team from ever changing its key", async () => {
        const { w, a, teamId } = await team3();
        const t = w.server.team(teamId);
        t.notesEnc = "v1.AAAAAAAAAAAAAAAA.AAAA";
        await a.remove(teamId, B);
        expect(t.space.keyVersion).toBe(2);
        expect((await a.notes(teamId)).removals.map((r) => r.email)).toEqual([EMAIL[B]]);
      });

      it("a member whose access was stopped doesn't send their queued team writes over and over", async () => {
        const { w, b, teamId } = await team3();
        await w.server.client(A).suspendMember(teamId, B);
        const vault = b.team(teamId)!.vault;
        const from = w.server.calls.length;
        await vault.saveItem(null, login("Late"), null);
        await vault.sync();
        await vault.sync();
        expect(callsSince(w, B, from).filter((x) => x.includes("putItem")).length).toBe(1);
        expect(vault.rejected().map((r) => r.message)).toEqual([NO_TEAM_ACCESS_MESSAGE]);
      });

      it("an older server without the suspend step still removes in one request", async () => {
        const { w, a, teamId } = await team3();
        w.server.noSuspend = true;
        await a.remove(teamId, B);
        expect(w.server.team(teamId).members.has(B)).toBe(false);
      });

      it("a server that answers 404 and hides the member doesn't skip the key change, and they are listed for the passwords", async () => {
        const { w, a, teamId } = await team3();
        const t = w.server.team(teamId);
        w.server.noSuspend = true;
        w.server.hideFromMembers.add(B);
        await a.remove(teamId, B, { emails: new Map([[B, "bee@example.com"]]) });
        expect(t.space.keyVersion).toBe(2);
        expect(t.members.has(B)).toBe(false);
        const notes = await a.notes(teamId);
        expect(notes.removals.map((r) => r.email)).toContain("bee@example.com");
      });

      it("a lock while something is signed or sealed sends nothing, not even after a quick unlock", async () => {
        const { w, a, teamId } = await team3();
        const locked: string[] = [];
        for (const [call, run] of [
          ["renameTeam", () => a.rename(teamId, "New name")],
          ["setMemberRole", () => a.setRole(teamId, B, "member")],
          ["putTeamNotes", () => a.saveNotes(teamId, { removals: [] })],
        ] as const) {
          const from = w.server.calls.length;
          const doing = run();
          a.lock();
          const unlocking = a.unlock(w.keys[A]!, w.server.user(A).keys);
          await expect(doing, call).rejects.toThrow();
          await unlocking;
          if (callsSince(w, A, from).some((c) => c.includes(call))) locked.push(call);
        }
        expect(locked).toEqual([]);
        expect(a.team(teamId)!.name).toBe("Ops");
      });

      it("remove signs and rotates in one request; a failed request removes nobody", async () => {
        const { w, a, b, c, teamId } = await team3();
        const t = w.server.team(teamId);
        const seq = t.rosterSeq!;
        const k1 = await serverKey(w, teamId, C, 1);
        // A crash (or a refused request) between removing and rotating can't happen: it is one request.
        w.server.rotateGate = async () => {
          throw new Error("offline");
        };
        await expect(a.remove(teamId, B)).rejects.toThrow();
        expect(t.members.has(B)).toBe(true);
        expect(t.rosterSeq).toBe(seq);
        expect(t.space.keyVersion).toBe(1);
        w.server.rotateGate = null;

        const from = w.server.calls.length;
        await a.remove(teamId, B);
        const calls = w.server.calls.slice(from).filter((x) => x.startsWith(A));
        expect(calls.filter((x) => x.includes("removeMember"))).toEqual([]);
        expect(calls.filter((x) => x.includes("rotateTeam"))).toHaveLength(1);
        expect(t.members.has(B)).toBe(false);
        expect(t.space.keyVersion).toBe(2);
        expect(t.rosterSeq).toBe(seq + 1);
        const key2 = await serverKey(w, teamId, C, 2);
        const prev = await serverList(w, teamId, seq, k1);
        const next = await serverList(w, teamId, seq + 1, key2);
        expect(await verifyRosterStep(prev, next, key2)).toEqual({ ok: true });
        expect(next.body.members.map((m) => m.userId)).toEqual([A, C].sort());
        expect(next.body.signer).toBe(A);
        expect((await a.notes(teamId)).removals).toEqual([{ email: EMAIL[B], at: expect.any(String), itemIds: expect.any(Array), done: [] }]);
        expect(a.team(teamId)!.lastError).toBeNull();
        await c.sync();
        expect(c.team(teamId)!.keyVersion).toBe(2);
        expect(names(c.team(teamId)!.vault.items())).toEqual(["One"]);
        await b.sync();
        expect(b.teams()).toEqual([]);
      });

      it("removing an accepted member (never in the list) rotates nothing and signs nothing", async () => {
        const { w, a, teamId } = await team3();
        const d = await openSigned(w, D);
        await a.invite(teamId, EMAIL[D]!);
        await d.acceptInvite((await d.invites())[0]!.id);
        const seq = w.server.team(teamId).rosterSeq;
        await a.remove(teamId, D);
        expect(w.server.team(teamId).members.has(D)).toBe(false);
        expect(rotateCalls(w, A)).toBe(0);
        expect(w.server.team(teamId).rosterSeq).toBe(seq);
        expect(w.server.team(teamId).space.keyVersion).toBe(1);
        await a.sync();
        expect(rotateCalls(w, A)).toBe(0);
      });

      it("a member who left is left out of the next rotation's signed list once an admin confirms it", async () => {
        const { w, a, c, teamId } = await team3();
        const seq = w.server.team(teamId).rosterSeq!;
        await c.leave(teamId);
        await a.sync();
        // The departure is the server's word: the key change waits for the admin.
        const t = w.server.team(teamId);
        expect(t.space.keyVersion).toBe(1);
        expect(t.rosterSeq).toBe(seq);
        expect(a.team(teamId)!.lastError).toMatchObject({ code: DEPARTURE_UNCONFIRMED, message: expect.stringContaining(EMAIL[C]!) });
        const left = await a.departuresToConfirm(teamId);
        expect(left).toEqual([{ userId: C, email: EMAIL[C] }]);
        await a.confirmDepartures(teamId, left);
        expect(t.space.keyVersion).toBe(2);
        expect(t.rosterSeq).toBe(seq + 1);
        const next = await serverList(w, teamId, seq + 1, await serverKey(w, teamId, B, 2));
        expect(next.body.members.map((m) => m.userId)).toEqual([A, B].sort());
        expect(trusted(a, teamId)!.body.seq).toBe(seq + 1);
      });

      it("a server that hides a trusted member and makes up their departure can't get an admin's device to sign them out", async () => {
        const { w, a, teamId } = await team3();
        const seq = w.server.team(teamId).rosterSeq!;
        w.server.hideFromMembers.add(C);
        w.server.team(teamId).pendingRemovals.push({ email: EMAIL[C]!, userId: C, at: new Date(Date.UTC(2026, 11, 22)).toISOString() });
        w.server.team(teamId).rotationPending = true;
        await a.sync();
        const t = w.server.team(teamId);
        expect(t.rosterSeq).toBe(seq);
        expect(t.space.keyVersion).toBe(1);
        expect(rotateCalls(w, A)).toBe(0);
        expect(a.team(teamId)!.lastError?.code).toBe(DEPARTURE_UNCONFIRMED);
        // Removing someone else doesn't take them along either.
        await expect(a.remove(teamId, B)).rejects.toMatchObject({ code: DEPARTURE_UNCONFIRMED });
        expect(t.rosterSeq).toBe(seq);
        // It is only offered to the admin, who decides.
        expect(await a.departuresToConfirm(teamId)).toEqual([{ userId: C, email: EMAIL[C] }]);
      });

      describe("a hostile server that shows a member under another user id", () => {
        /** The members view with B's row under D's id and `status`; B themselves left out. */
        const relabel = (acct: VaultAccount, w: World, status: () => "accepted" | "confirmed") => {
          const api = (acct as unknown as { api: AccountApi }).api;
          const real = api.listMembers.bind(api);
          w.server.hideFromMembers.add(B);
          api.listMembers = async (id) => {
            const r = await real(id);
            return { ...r, members: [...r.members, { userId: D, email: EMAIL[B]!, role: "member" as const, status: status() }] } as typeof r;
          };
          api.removeMember = async () => ({});
        };

        it("can't turn their removal into one that changes nothing", async () => {
          const { w, a, teamId } = await team3();
          relabel(a, w, () => "accepted");
          await expect(a.remove(teamId, D)).rejects.toMatchObject({ code: TRUSTED_MEMBER_MISSING });
        });

        it("is shown to the admin as hiding them, and they can still be removed with a key change", async () => {
          const { w, a, b, teamId } = await team3();
          expect(await a.hiddenMembers(teamId)).toEqual([]);
          relabel(a, w, () => "confirmed");
          expect(await a.hiddenMembers(teamId)).toEqual([B]);
          (a as unknown as { api: AccountApi }).api.listMembers = w.server.client(A).listMembers;
          await a.confirmDepartures(teamId, [{ userId: B, email: "" }]);
          expect(w.server.team(teamId).space.keyVersion).toBe(2);
          expect(trusted(a, teamId)!.body.members.map((m) => m.userId)).toEqual([A, C].sort());
          expect(await a.hiddenMembers(teamId)).toEqual([]);
          await b.sync();
          expect(b.team(teamId)).toBeUndefined();
        });
      });

      describe("a hostile server that answers each members request differently (security review 2026-12-22, second round)", () => {
        it("can't turn the removal of a relabelled member into one that changes nothing: the view the admin saw counts", async () => {
          const { a, teamId } = await team3();
          const honest = await a.members(teamId);
          const seen = { ...honest, members: honest.members.map((m) => (m.userId === B ? { ...m, userId: D, status: "accepted" as const } : m)) };
          const plain = vi.spyOn((a as unknown as { api: AccountApi }).api, "removeMember");
          await expect(a.remove(teamId, D, { view: seen })).rejects.toMatchObject({ code: TRUSTED_MEMBER_MISSING });
          expect(plain).not.toHaveBeenCalled();
        });

        it("can't show a list without a member and answer the checks with one that has them", async () => {
          const { w, a, teamId } = await team3();
          const honest = await a.members(teamId);
          const seen = { ...honest, members: honest.members.filter((m) => m.userId !== B) };
          expect(await a.hiddenMembers(teamId)).toEqual([]);
          expect(await a.hiddenMembers(teamId, seen)).toEqual([B]);
          // A made-up departure in the view shown is named from it too.
          const left = { ...seen, pendingRemovals: [{ email: EMAIL[B]!, userId: B, at: new Date(Date.UTC(2026, 11, 22)).toISOString() }] };
          expect(await a.hiddenMembers(teamId, left)).toEqual([]);
          expect(await a.departuresToConfirm(teamId, left)).toEqual([{ userId: B, email: EMAIL[B] }]);
          await a.confirmDepartures(teamId, [{ userId: B, email: "" }]);
          expect(w.server.team(teamId).space.keyVersion).toBe(2);
          // Removed since that view was taken: no longer in the list, so no longer hidden.
          expect(await a.hiddenMembers(teamId, seen)).toEqual([]);
        });
      });

      it("a departure the server recorded, and a member shown as they are, are not called hidden", async () => {
        const { w, a, teamId } = await team3();
        w.server.hideFromMembers.add(C);
        w.server.team(teamId).pendingRemovals.push({ email: EMAIL[C]!, userId: C, at: new Date(Date.UTC(2026, 11, 22)).toISOString() });
        expect(await a.hiddenMembers(teamId)).toEqual([]);
      });

      it("a server hiding a trusted member who never left can't get them dropped from the next signed list", async () => {
        const { w, a, teamId } = await team3();
        const seq = w.server.team(teamId).rosterSeq!;
        w.server.hideFromMembers.add(C);
        await expect(a.remove(teamId, B)).rejects.toMatchObject({ code: TRUSTED_MEMBER_MISSING });
        const t = w.server.team(teamId);
        expect(t.rosterSeq).toBe(seq);
        expect(t.space.keyVersion).toBe(1);
      });

      it("setRole signs seq+1 with the role changed and sends its seq", async () => {
        const { w, a, c, teamId } = await team3();
        const seq = w.server.team(teamId).rosterSeq!;
        await a.setRole(teamId, C, "admin");
        const t = w.server.team(teamId);
        expect(t.rosterSeq).toBe(seq + 1);
        expect(t.members.get(C)!.role).toBe("admin");
        const k = await serverKey(w, teamId, C, 1);
        const next = await serverList(w, teamId, seq + 1, k);
        expect(await verifyRosterStep(await serverList(w, teamId, seq, k), next, k)).toEqual({ ok: true });
        expect(next.body.members.find((m) => m.userId === C)!.role).toBe("admin");
        await c.sync();
        expect(c.team(teamId)!.role).toBe("admin");
      });
    });

    describe("rollout switch (design §5.7): release A is off, release B on", () => {
      /** The plaintext JSON of the space list `userId`'s account holds on the server (padding trimmed). */
      async function serverListJson(w: World, userId: string): Promise<string> {
        const enc = w.server.user(userId).spaceList!.enc;
        return fromUtf8(await decrypt(w.keys[userId]!, enc, utf8(`space-list:${userId}`))).trimEnd();
      }

      it("release B is the default: an account opened without signedRosters has signed lists on", async () => {
        const w = world();
        const a = await VaultAccount.open({
          api: w.server.client(A),
          storage: new MemoryStorage(),
          userId: A,
          accountKey: w.keys[A]!,
          userKeys: w.server.user(A).keys,
        });
        expect(a.signedRosters).toBe(true);
      });

      it("release A (signedRosters false): no device writes trust or the trust dummy; a member takes the key on confirm, as before", async () => {
        const w = world();
        const a = await open(w, A);
        const b = await open(w, B);
        expect(a.signedRosters).toBe(false);
        const teamId = await a.createTeam("Ops");
        const vaultId = await b.createVault("Mine");
        await join(a, b, B, teamId);
        await a.team(teamId)!.vault.saveItem(null, login("One"), null);
        await a.sync();
        await b.sync();
        expect(w.server.team(teamId).rosterSeq).toBeNull();
        expect(b.team(teamId)!.trustState).toBe("legacy");
        expect(names(b.team(teamId)!.vault.items())).toEqual(["One"]);
        for (const u of [A, B]) {
          const json = await serverListJson(w, u);
          expect(json).toContain(teamId);
          expect(json).not.toContain('"trust"');
          expect(json).not.toContain('"dummy"');
        }
        expect(await serverListJson(w, B)).toContain(vaultId);
      });

      it("release A on a signed team: keeps and merges the trust a release-B device of the account wrote, writes none, and takes keys by the old rule", async () => {
        const w = world();
        const a = await openSigned(w, A);
        const b1 = await openSigned(w, B);
        const teamId = await a.createTeam("Ops");
        await joinSigned(a, b1, B, teamId);
        await a.team(teamId)!.vault.saveItem(null, login("One"), null);
        await a.sync();
        await b1.sync();
        const trust = await serverTrust(w, B, teamId);
        expect(trust).toMatchObject({ a: A, s: 2 });
        // B1's own personal vault: release B writes the dummy in its entry.
        const vault1 = await b1.createVault("Mine");
        await b1.sync();
        expect(await serverListJson(w, B)).toContain('"dummy"');

        // The same account on a release-A device (signed lists off), freshly installed.
        const from = w.server.calls.length;
        const b2 = await open(w, B);
        await b2.sync();
        expect(b2.signedRosters).toBe(false);
        expect(b2.team(teamId)!.trustState).toBe("legacy");
        expect(names(b2.team(teamId)!.vault.items())).toEqual(["One"]);
        // It reads the trust and keeps it, but doesn't fetch or verify any list.
        expect(callsSince(w, B, from).filter((c) => c.startsWith(`${B} teamRosters`))).toEqual([]);

        // A change of its own to the space list: B1's trust is merged in and kept; no trust or dummy of its own.
        const vault2 = await b2.createVault("Second");
        await b2.sync();
        expect(await serverTrust(w, B, teamId)).toEqual(trust);
        const json = await serverListJson(w, B);
        expect(json).toContain(vault1);
        expect(json).toContain(vault2);
        expect(json).not.toContain('"dummy"');
        expect((json.match(/"trust"/g) ?? []).length).toBe(1);

        // A new key (C joins and is removed: A rotates): the release-A device takes it by the old rule.
        const c = await openSigned(w, C);
        await joinSigned(a, c, C, teamId);
        await a.remove(teamId, C);
        await a.sync();
        await a.team(teamId)!.vault.saveItem(null, login("Two"), null);
        await a.sync();
        expect(w.server.team(teamId).space.keyVersion).toBe(2);
        const before = w.server.calls.length;
        await b2.sync();
        expect(names(b2.team(teamId)!.vault.items()).sort()).toEqual(["One", "Two"]);
        expect(callsSince(w, B, before).filter((c) => c.startsWith(`${B} teamRosters`))).toEqual([]);

        // The release-B device still trusts the team and its list (no conflict), the dummy back on its next write.
        await b1.sync();
        expect(b1.team(teamId)!.trustState).toBe("trusted");
        expect(b1.teamsAwaitingCheck()).toEqual([]);
        expect(names(b1.team(teamId)!.vault.items()).sort()).toEqual(["One", "Two"]);
        await b1.createVault("Third");
        await b1.sync();
        expect(await serverListJson(w, B)).toContain('"dummy"');
        expect((await serverTrust(w, B, teamId))!.s).toBeGreaterThanOrEqual(trust!.s!);
      });

      it("release B: a member confirmed while on a release-A device needs the check on a release-B device", async () => {
        const w = world();
        const a = await openSigned(w, A);
        const b0 = await open(w, B);
        const teamId = await a.createTeam("Ops");
        await a.invite(teamId, EMAIL[B]!);
        await b0.acceptInvite((await b0.invites())[0]!.id);
        // The admin's side of the check passes; B's release-A device can't do its side (signed lists off).
        const check = await a.confirm(teamId, B);
        expect(await check.submitQr(await qrOf(w, B, A))).toBe(true);
        await expect(b0.checkWithAdmin(teamId)).rejects.toMatchObject({ code: SIGNED_ROSTERS_OFF });
        await check.commit();
        await a.team(teamId)!.vault.saveItem(null, login("One"), null);
        await a.sync();
        await b0.sync();
        // Release A: the key on confirm, as before.
        expect(names(b0.team(teamId)!.vault.items())).toEqual(["One"]);
        expect(await serverTrust(w, B, teamId)).toBeUndefined();

        // The same account on a release-B device: closed until the check with the admin who signed the list.
        const b1 = await openSigned(w, B);
        await b1.sync();
        expect(b1.team(teamId)).toBeUndefined();
        expect(b1.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "waiting_check", admin: A, adminEmail: EMAIL[A] }]);
        const mine = await b1.checkWithAdmin(teamId);
        const admin = await a.checkMember(teamId, B);
        expect(await mine.submit(mine.ask.map((i) => admin.groups[i]!))).toBe(true);
        await b1.sync();
        expect(b1.team(teamId)!.trustState).toBe("trusted");
        expect(names(b1.team(teamId)!.vault.items())).toEqual(["One"]);
        expect(await serverTrust(w, B, teamId)).toMatchObject({ a: A });
      });
    });
  });
});

describe("VaultAccount: a team outside its IP allowlist", () => {
  it("stays listed with its name and the key this device holds, marked ipRestricted, with no key warning", async () => {
    const w = world();
    const a = await open(w, A);
    const b = await open(w, B);
    const teamId = await a.createTeam("Ops");
    await join(a, b, B, teamId);
    expect(b.team(teamId)!.ipRestricted).toBe(false);

    w.server.team(teamId).ipRestricted = true;
    await b.sync();
    const t = b.team(teamId)!;
    expect(t.ipRestricted).toBe(true);
    expect(t.name).toBe("Ops");
    expect(t.lastError).toBeNull();

    w.server.team(teamId).ipRestricted = false;
    await b.sync();
    expect(b.team(teamId)!.ipRestricted).toBe(false);
  });

  it("is marked ipRestricted when the key changed while this device was outside the list", async () => {
    const w = world();
    const a = await open(w, A);
    const b = await open(w, B);
    const teamId = await a.createTeam("Ops");
    await join(a, b, B, teamId);
    w.server.team(teamId).rotationPending = true;
    await a.sync();
    await a.rotate(teamId);
    expect(w.server.team(teamId).space.keyVersion).toBe(2);
    w.server.team(teamId).ipRestricted = true;
    await b.sync();
    expect(b.team(teamId)!.ipRestricted).toBe(true);

    w.server.team(teamId).ipRestricted = false;
    await b.sync();
    const t = b.team(teamId)!;
    expect(t.ipRestricted).toBe(false);
    expect(t.keyVersion).toBe(2);
    expect(t.lastError).toBeNull();
  });
});
