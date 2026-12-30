import {
  describe,
  expect,
  it,
  vi } from "vitest";
import {
  DecryptError,
  createSignKeys,
  createUserKeys,
  encryptSignedRoster,
  generateKeyPair,
  sealTeamKey,
  signEncryptionKey,
  decryptAnyRoster,
  fromB64url,
  openTeamKey,
  openUserKeys,
  safetyNumber,
  toB64url,
  utf8,
  verifyEncryptionKey,
  verifyRosterStep,
  wrapKey,
  decryptSpaceList,
  encryptSpaceList,
  generateKey,
  halfIndex,
  newItemPayload,
  recoverAccount,
  unlockAccount,
  type KdfParams,
  type SignKeys,
  type SignedRoster,
  openSignKeys,
} from "@vault/core";
import { ApiError } from "@vault/api-client";
import {
  HANDOVER_REFUSED,
  HandoverRefusedError,
  MemoryStorage,
  RECONFIRM_NEEDED,
  ROSTER_INVALID,
  ROTATION_REFUSED,
  ROTATION_UNCERTAIN,
  SIGNED_ROSTERS_OFF,
  SIGN_KEYS_UNAVAILABLE,
  SPACE_LIST_MISSING,
  VaultAccount,
  KEY_WENT_BACK,
  NEWER_KEY_COPY_MESSAGE,
  OLD_PASSWORD_NEEDED,
  accountKeyId,
  compareAccountKey,
  followKeyChange,
  keyChangeNotice,
  materialApplied,
  otherKeyRecords,
  rememberKeyId,
  withKeyId,
  wrapKeysForRecords,
  moveCacheToNewKey,
  rotateAccountKey,
  type NextAccountKeys,
} from "../src/index.js";
import { personalCrypto } from "../src/space.js";
import type { SpaceListSync } from "../src/space-list-sync.js";
import { nextRoster } from "../src/roster-trust.js";
import { LISTED_WITH_OTHER_KEYS, SENT_TO_OLD_KEY, TEAM_KEY_STILL_KNOWN, TEAM_KEY_UNTRUSTED, type TeamSpace } from "../src/team-space.js";
import { FakeServer } from "./fake-api.js";
import { newestList } from "./newest-list.js";

const A = "0190a0a0-0000-7000-8000-0000000000a1";
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const PASSWORD = "correct horse battery staple";

const names = (items: readonly { payload: { name: string } }[]) => items.map((i) => i.payload.name).sort();

function open(server: FakeServer, accountKey: Uint8Array, storage = new MemoryStorage()) {
  return VaultAccount.open({
    api: server.client(A),
    storage,
    userId: A,
    accountKey,
    accountKeyVersion: server.user(A).accountKeyVersion,
    userKeys: server.user(A).keys,
  });
}

/** An account with two live items (one in a folder), one in the trash, a folder and a team with an item. */
async function seeded() {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const oldKey = generateKey();
  const a = await open(server, oldKey);
  const folder = await a.personal.saveFolder(null, "Work", null);
  await a.personal.saveItem(null, newItemPayload({ name: "Bank", password: "p1" }), folder);
  await a.personal.saveItem(null, newItemPayload({ name: "Mail" }), null);
  const gone = await a.personal.saveItem(null, newItemPayload({ name: "Old" }), null);
  await a.personal.deleteItem(gone);
  const teamId = await a.createTeam("Ops");
  await a.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "Shared" }), null);
  await a.sync();
  return { server, oldKey, a, teamId };
}

const input = (server: FakeServer, accountKey: Uint8Array) => ({
  api: server.client(A),
  userId: A,
  email: "a@example.com",
  accountKey,
  accountKeyVersion: server.user(A).accountKeyVersion,
  askAgainMs: 0,
  password: PASSWORD,
  kdf: FAST,
  currentAuthKey: "x".repeat(43),
  userKeys: server.user(A).keys!,
});

describe("rotateAccountKey", () => {
  it("moves the whole account under the new key: items (trash too), folders, the space list, the keys; teams still open", async () => {
    const { server, oldKey, a, teamId } = await seeded();
    const before = server.user(A).personal.itemRows.size;
    const oldWraps = [...server.user(A).personal.itemRows.values()].map((r) => r.wrappedItemKey);
    a.close();

    const r = await rotateAccountKey(input(server, oldKey));
    expect(server.keyRotationCommits).toHaveLength(1);
    const body = server.keyRotationCommits[0]!.body;
    expect(body.signPrivateKeyEnc).not.toBeNull();
    // Same password, new salt: it unwraps the new key.
    const unlocked = await unlockAccount(PASSWORD, body.salt, FAST, body.wrappedAccountKey);
    expect(unlocked.accountKey).toEqual(r.accountKey);
    expect(unlocked.authKey).toBe(r.authKey);
    // The new recovery key opens the new key.
    expect(await recoverAccount(r.recoveryKey, body.newRecovery.wrappedAccountKeyRecovery)).toEqual(r.accountKey);
    expect(r.userKeys).toEqual(server.user(A).keys);

    const rows = [...server.user(A).personal.itemRows.values()];
    expect(rows).toHaveLength(before);
    for (const row of rows) expect(oldWraps).not.toContain(row.wrappedItemKey);
    const list = server.user(A).spaceList!;
    expect((await decryptSpaceList(r.accountKey, A, list.enc)).entries[teamId]).toBeDefined();
    await expect(decryptSpaceList(oldKey, A, list.enc)).rejects.toBeInstanceOf(DecryptError);

    // A fresh device with the new key sees everything; the old key opens nothing any more.
    const b = await open(server, r.accountKey);
    await b.sync();
    expect(names(b.personal.items())).toEqual(["Bank", "Mail", "Old"]);
    expect(b.personal.items().find((i) => i.payload.name === "Old")!.deletedAt).not.toBeNull();
    expect(b.personal.folders().map((f) => f.name)).toEqual(["Work"]);
    expect(b.personal.items().find((i) => i.payload.name === "Bank")!.folderId).toBe(b.personal.folders()[0]!.id);
    expect(names(b.team(teamId)!.vault.items())).toEqual(["Shared"]);
    await expect(open(server, oldKey)).rejects.toBeInstanceOf(DecryptError);
  });

  it("uploads in batches no larger than asked", async () => {
    const { server, oldKey, a } = await seeded();
    a.close();
    await rotateAccountKey({ ...input(server, oldKey), batchChars: 1 });
    // One row per batch: the folder and three items.
    expect(server.keyRotationBatches).toEqual([1, 1, 1, 1]);
  });

  it("starts again when the vault changed before the commit, and gives up after the last attempt", async () => {
    const { server, oldKey, a } = await seeded();
    let writes = 1;
    server.keyRotationGate = async () => {
      if (writes-- > 0) server.user(A).personal.revision++;
    };
    const r = await rotateAccountKey(input(server, oldKey));
    expect(server.calls.filter((c) => c === `${A} startKeyRotation`)).toHaveLength(2);
    expect(server.keyRotationCommits).toHaveLength(1);

    server.keyRotationGate = async () => {
      server.user(A).personal.revision++;
    };
    const err = await rotateAccountKey({ ...input(server, r.accountKey), attempts: 2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("conflict");
    expect(server.calls.filter((c) => c === `${A} startKeyRotation`)).toHaveLength(4);
    a.close();
  });

  it("a commit whose answer was lost counts when the server has the new salt; unknown stays unknown", async () => {
    const { server, oldKey, a } = await seeded();
    a.close();
    // Dropped: the rotation is ended first, so the commit can't land later, and then it is sure that nothing changed.
    server.keyRotationReplyLost = "dropped";
    await expect(rotateAccountKey(input(server, oldKey))).rejects.toMatchObject({ code: "network" });
    expect(server.keyRotationCommits).toHaveLength(0);

    server.keyRotationReplyLost = "applied";
    const r = await rotateAccountKey(input(server, oldKey));
    expect(r.accountKeyVersion).toBe(2);
    const b = await open(server, r.accountKey);
    await b.sync();
    expect(names(b.personal.items())).toEqual(["Bank", "Mail", "Old"]);
    b.close();

    server.keyRotationReplyLost = "applied";
    server.preloginFails = true;
    await expect(rotateAccountKey(input(server, r.accountKey))).rejects.toMatchObject({ code: ROTATION_UNCERTAIN });
  });

  it("refuses a server copy that lacks rows, or is older than this device's; beforeCommit can still stop it", async () => {
    const { server, oldKey, a } = await seeded();
    const go = () => rotateAccountKey({ ...input(server, oldKey), held: () => a.heldForRotation() });
    const rows = server.user(A).personal.itemRows;
    const id = a.personal.items().find((i) => i.payload.name === "Bank")!.id;
    const row = rows.get(id)!;

    rows.delete(id);
    await expect(go()).rejects.toMatchObject({ code: ROTATION_REFUSED });
    rows.set(id, { ...row, revision: row.revision - 1 });
    await expect(go()).rejects.toMatchObject({ code: ROTATION_REFUSED });
    rows.set(id, row);

    // An older space list, or none at all.
    const list = server.user(A).spaceList!;
    server.user(A).spaceList = { ...list, enc: await encryptSpaceList(oldKey, A, { version: 1, entries: {} }) };
    expect(a.heldForRotation().spaceListVersion).toBeGreaterThan(1);
    await expect(go()).rejects.toMatchObject({ code: ROTATION_REFUSED });
    server.user(A).spaceList = null;
    await expect(go()).rejects.toMatchObject({ code: ROTATION_REFUSED });
    server.user(A).spaceList = list;

    const stop = rotateAccountKey({
      ...input(server, oldKey),
      held: () => a.heldForRotation(),
      beforeCommit: () => {
        throw new Error("stopped");
      },
    });
    await expect(stop).rejects.toThrow("stopped");
    expect(server.keyRotationCommits).toHaveLength(0);
    expect((await go()).accountKeyVersion).toBe(2);
    a.close();
  });

  it("refuses an older save served at a higher revision, live or in the trash (eighth review)", async () => {
    const { server, oldKey, a } = await seeded();
    const go = () => rotateAccountKey({ ...input(server, oldKey), held: () => a.heldForRotation() });
    const p = server.user(A).personal;
    const item = a.personal.items().find((i) => i.payload.name === "Bank")!;
    const old = structuredClone(p.itemRows.get(item.id)!);
    await a.personal.saveItem(item.id, newItemPayload({ ...item.payload, notes: "newer" }), null);
    await a.sync();
    // Served to the rotation only: the older save, under a newer revision.
    p.itemRows.set(item.id, { ...old, revision: ++p.revision });
    await expect(go()).rejects.toMatchObject({ code: ROTATION_REFUSED });
    expect(server.keyRotationCommits).toHaveLength(0);
    // The same in the trash.
    p.itemRows.set(item.id, { ...old, deletedAt: new Date().toISOString(), revision: ++p.revision });
    await expect(go()).rejects.toMatchObject({ code: ROTATION_REFUSED });
    expect(server.keyRotationCommits).toHaveLength(0);
    a.close();
  });

  it("refuses another save with the same count, of an item or a folder name (security review 2026-12-23)", async () => {
    const { server, oldKey, a } = await seeded();
    const go = () => rotateAccountKey({ ...input(server, oldKey), held: () => a.heldForRotation() });
    const p = server.user(A).personal;
    const crypto = personalCrypto(oldKey);
    const item = a.personal.items().find((i) => i.payload.name === "Bank")!;
    const row = structuredClone(p.itemRows.get(item.id)!);
    const other = await crypto.encryptItem(item.id, { ...item.payload, password: "THE-OTHER" });
    p.itemRows.set(item.id, { ...row, ...other, revision: ++p.revision });
    await expect(go()).rejects.toMatchObject({ code: ROTATION_REFUSED });
    p.itemRows.set(item.id, row);
    const folderId = await a.personal.saveFolder(null, "Work", null);
    await a.sync();
    const folder = structuredClone(p.folderRows.get(folderId)!);
    const { seq } = await crypto.decryptFolderName(folderId, folder.nameEnc);
    p.folderRows.set(folderId, { ...folder, nameEnc: await crypto.encryptFolderName(folderId, { name: "Other", seq }), revision: ++p.revision });
    await expect(go()).rejects.toMatchObject({ code: ROTATION_REFUSED });
    expect(server.keyRotationCommits).toHaveLength(0);
    a.close();
  });

  it("a row that was unreadable already goes along as it is; one this device could read stops the rotation", async () => {
    const { server, oldKey, a } = await seeded();
    const p = server.user(A).personal;
    const id = a.personal.items().find((i) => i.payload.name === "Mail")!.id;
    const junk = await a.personal.saveItem(null, newItemPayload({ name: "Junk" }), null);
    await a.sync();
    const bad = { ...p.itemRows.get(junk)!, payloadEnc: p.itemRows.get(id)!.payloadEnc };
    p.itemRows.set(junk, bad);
    const go = () => rotateAccountKey({ ...input(server, oldKey), held: () => a.heldForRotation() });
    // Swapped just now, at the same revision: not the copy this device holds, so nothing is re-encrypted.
    await expect(go()).rejects.toMatchObject({ code: ROTATION_REFUSED });
    // Served as a change: this device keeps its own copy and sends it again.
    p.itemRows.set(junk, { ...bad, revision: ++p.revision });
    await a.sync();
    await a.sync();
    expect(p.itemRows.get(junk)!.payloadEnc).not.toBe(bad.payloadEnc);
    // One no device ever could read.
    const never = "0190a0a0-0000-7000-8000-00000000dead";
    p.itemRows.set(never, { ...bad, id: never, revision: ++p.revision });
    await a.sync();
    const r = await go();
    expect(p.itemRows.get(never)!.payloadEnc).toBe(bad.payloadEnc);
    const b = await open(server, r.accountKey);
    await b.sync();
    expect(names(b.personal.items())).toEqual(["Bank", "Junk", "Mail", "Old"]);
    a.close();
  });

  it("refuses an account without a signing key, before anything is started (the keypair would only be re-wrapped)", async () => {
    const { server, oldKey, a } = await seeded();
    a.close();
    const keys = server.user(A).keys!;
    const keysOnly = { publicKey: keys.publicKey, privateKeyEnc: keys.privateKeyEnc };
    await expect(rotateAccountKey({ ...input(server, oldKey), userKeys: keysOnly })).rejects.toMatchObject({ code: SIGN_KEYS_UNAVAILABLE });
    expect(server.keyRotationCommits).toHaveLength(0);
  });

  it("refuses a vault the given key doesn't open, before anything is committed", async () => {
    const { server, a } = await seeded();
    a.close();
    await expect(rotateAccountKey(input(server, generateKey()))).rejects.toBeInstanceOf(DecryptError);
    expect(server.keyRotationCommits).toHaveLength(0);
  });
});

describe("a device that was offline during the rotation", () => {
  /** A second device with a queued new item, an edit and a refused write; then the account key is rotated elsewhere. */
  async function offlineDevice() {
    const s = await seeded();
    const storage = new MemoryStorage();
    const d = await open(s.server, s.oldKey, storage);
    await d.sync();
    const bank = d.personal.items().find((i) => i.payload.name === "Bank")!;
    await d.personal.saveItem(null, newItemPayload({ name: "Made offline" }), null);
    await d.personal.saveItem(bank.id, newItemPayload({ name: "Bank", password: "p2" }), bank.folderId, { builtOn: bank });
    await d.personal.saveFolder(null, "Offline folder", null);
    await d.personal.idle();
    const r = await rotateAccountKey(input(s.server, s.oldKey));
    return { ...s, storage, d, r };
  }

  it("an open account's write under the old key is refused, and stays queued", async () => {
    const { server, d } = await offlineDevice();
    const before = [...server.user(A).personal.itemRows.values()].map((x) => x.payloadEnc).sort();
    await d.sync();
    expect(d.personal.status().lastError?.code).toBe("account_key_changed");
    expect(d.personal.status().pending).toBe(3);
    expect([...server.user(A).personal.itemRows.values()].map((x) => x.payloadEnc).sort()).toEqual(before);
    d.close();
  });

  /**
   * Security review 2026-12-23: the server kept the device that changed the key on an older save. This device held the
   * newer one, and keeps it for the user to check (security audit 2026-12-27, twelfth round, finding 2): moving its cache to
   * the new key must not forget which save it held.
   */
  it("keeps its newer save when the key change was made with an older one", async () => {
    const s = await seeded();
    const storage = new MemoryStorage();
    const d = await open(s.server, s.oldKey, storage);
    await d.sync();
    const rows = s.server.user(A).personal.itemRows;
    const bank = d.personal.items().find((i) => i.payload.name === "Bank")!;
    const old = structuredClone(rows.get(bank.id)!);
    await d.personal.saveItem(bank.id, newItemPayload({ name: "Bank", password: "p2" }), bank.folderId, { builtOn: bank });
    await d.sync();
    d.close();
    rows.set(bank.id, { ...old, revision: rows.get(bank.id)!.revision });
    const r = await rotateAccountKey(input(s.server, s.oldKey));

    expect(await moveCacheToNewKey(storage, A, s.oldKey, r.accountKey)).toEqual({ lost: 0 });
    // Again after a crash: the counts stay.
    expect(await moveCacheToNewKey(storage, A, s.oldKey, r.accountKey)).toEqual({ lost: 0 });
    const e = await open(s.server, r.accountKey, storage);
    await e.sync();
    expect(e.personal.items().find((i) => i.id === bank.id)?.payload.password).toBe("p2");
    expect(e.personal.rejected()).toMatchObject([{ id: bank.id, message: NEWER_KEY_COPY_MESSAGE }]);
    expect(e.personal.status().lastError?.message).toBe(NEWER_KEY_COPY_MESSAGE);
    // Only counts were kept, no ciphertext of the old key; the rows that came back as they were are settled.
    expect(storage.snapshot(A)!.dropped).toEqual([[`i:${bank.id}`, { count: 2 }]]);
    e.close();
  });

  it("without the old key it says that older copies can't be told", async () => {
    const s = await seeded();
    const storage = new MemoryStorage();
    const d = await open(s.server, s.oldKey, storage);
    await d.sync();
    d.close();
    const r = await rotateAccountKey(input(s.server, s.oldKey));
    expect(await moveCacheToNewKey(storage, A, null, r.accountKey)).toEqual({ lost: 0, unchecked: true });
    expect(keyChangeNotice({ lost: 0, older: false, unchecked: true })).toContain("older versions");
    expect(keyChangeNotice({ lost: 0, older: false })).not.toContain("older versions");
  });

  it("moves its queue to the new key at the next sign-in: nothing is lost, and every row opens", async () => {
    const { server, storage, d, r, oldKey, teamId } = await offlineDevice();
    d.close();
    const snapshot = storage.snapshot(A, teamId);
    expect(await moveCacheToNewKey(storage, A, oldKey, r.accountKey)).toEqual({ lost: 0 });
    const moved = storage.snapshot(A)!;
    // A crash before the record was replaced: it runs again, and changes nothing.
    expect(await moveCacheToNewKey(storage, A, oldKey, r.accountKey)).toEqual({ lost: 0 });
    expect(storage.snapshot(A)).toEqual(moved);
    expect(storage.snapshot(A, teamId)).toEqual(snapshot);

    const e = await open(server, r.accountKey, storage);
    await e.sync();
    expect(e.personal.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
    expect(e.personal.unsupported()).toEqual([]);
    const items = names(e.personal.items());
    expect(items).toContain("Made offline");
    expect(items).toContain("Bank");
    // The edit, made on a row that was re-encrypted since, is kept as a copy.
    expect(e.personal.items().some((i) => i.payload.password === "p2")).toBe(true);
    expect(e.personal.folders().map((f) => f.name).sort()).toEqual(["Offline folder", "Work"]);
    expect(names(e.team(teamId)!.vault.items())).toEqual(["Shared"]);
    e.close();
  });

  it("drops and counts what no key opens, and says so", async () => {
    const { storage, d, r } = await offlineDevice();
    d.close();
    const cached = { salt: "s", wrappedAccountKey: "v1.AAAAAAAAAAAAAAAA.AAAA" };
    const before = storage.snapshot(A);
    // Without the old key nothing is dropped on the quiet: the user gets to type the password it was under.
    const ask = followKeyChange({ storage, userId: A, cached, change: "newer", wrapKeys: [generateKey()], accountKey: r.accountKey, keyIds: [] });
    await expect(ask).rejects.toMatchObject({ code: OLD_PASSWORD_NEEDED, message: expect.stringContaining("3 changes") });
    expect(storage.snapshot(A)).toEqual(before);
    const moved = await followKeyChange({
      storage,
      userId: A,
      cached,
      change: "newer",
      wrapKeys: [generateKey()],
      accountKey: r.accountKey,
      answer: { discardChanges: true },
      keyIds: [],
    });
    expect(moved).toEqual({ lost: 3, older: false, unchecked: true, keyIds: [] });
    expect(keyChangeNotice(moved)).toContain("3 changes");
    expect(storage.snapshot(A)!.pending).toEqual([]);
    // Same version: nothing is touched, nothing is said.
    const same = await followKeyChange({
      storage,
      userId: A,
      cached: { salt: "s", wrappedAccountKey: "w", accountKeyVersion: 2 },
      change: null,
      wrapKeys: [],
      accountKey: r.accountKey,
      keyIds: [],
    });
    expect(keyChangeNotice(same)).toBeNull();
  });

  it("a record from before fingerprints learns the key it replaces, so that key can't come back as a newer one", async () => {
    const { storage, d, r, oldKey } = await offlineDevice();
    d.close();
    const wrap = generateKey();
    const cached = { salt: "s", wrappedAccountKey: await wrapKey(wrap, oldKey, utf8("account-key")), accountKeyVersion: 1 };
    const newIds = await withKeyId(undefined, r.accountKey);
    const moved = await followKeyChange({ storage, userId: A, cached, change: "newer", wrapKeys: [undefined, generateKey(), wrap], accountKey: r.accountKey, keyIds: newIds });
    expect(moved!.keyIds).toEqual([await accountKeyId(oldKey), ...newIds]);
    await expect(compareAccountKey({ cached: { ...cached, accountKeyVersion: 2, keyIds: moved!.keyIds }, accountKeyVersion: 3, accountKey: oldKey })).rejects.toMatchObject({
      code: KEY_WENT_BACK,
    });
  });

  it("after an unlock a record from before fingerprints holds its key's", async () => {
    const storage = { saved: null as unknown, putAccount: async (r: unknown) => void (storage.saved = r) };
    const key = generateKey();
    const rec = { salt: "s", wrappedAccountKey: "w" };
    await rememberKeyId(storage, rec, key);
    expect(storage.saved).toEqual({ ...rec, keyIds: [await accountKeyId(key)] });
    storage.saved = null;
    await rememberKeyId(storage, { ...rec, keyIds: ["x"] }, key);
    expect(storage.saved).toBeNull();
  });

  it("derives a previous-password key per record of the email, not only for the first", async () => {
    const recs: Record<string, { email: string; salt: string; wrappedAccountKey: string; kdf: KdfParams }> = {
      u1: { email: "A@example.com", salt: "AAAAAAAAAAAAAAAAAAAAAA", wrappedAccountKey: "w", kdf: FAST },
      u2: { email: "a@example.com", salt: "BBBBBBBBBBBBBBBBBBBBBA", wrappedAccountKey: "w", kdf: FAST },
      u3: { email: "b@example.com", salt: "CCCCCCCCCCCCCCCCCCCCCC", wrappedAccountKey: "w", kdf: FAST },
      u4: { email: "a@example.com", salt: "server", wrappedAccountKey: "w", kdf: FAST },
    };
    const storage = { listUsers: async () => Object.keys(recs), getAccount: async (id: string) => recs[id] ?? null };
    const keys = await wrapKeysForRecords(storage, "a@example.com", "pw", "server", { memoryKiB: 1024, iterations: 1 });
    expect(keys).toHaveLength(2);
    expect((await otherKeyRecords(storage, "a@example.com", "U2")).map((r) => r.salt)).toEqual([recs.u1!.salt, recs.u4!.salt]);
  });

  it("warns when the server is back at an older key version", () => {
    expect(keyChangeNotice({ lost: 0, older: true })).toContain("before your last key change");
    expect(keyChangeNotice({ lost: 0, older: false })).toContain("If you didn't do that");
  });

  describe("compareAccountKey: the key itself counts, not the version the server names", () => {
    const rec = (accountKeyVersion: number, keyIds?: string[]) => ({ salt: "s", wrappedAccountKey: "w", accountKeyVersion, ...(keyIds ? { keyIds } : {}) });
    const [k1, k2, k3] = [generateKey(), generateKey(), generateKey()];
    const refused = { code: KEY_WENT_BACK };

    it("takes the same key and a newer, unknown one", async () => {
      const ids = await withKeyId(await withKeyId(undefined, k1), k2);
      expect(await compareAccountKey({ cached: null, accountKeyVersion: 4, accountKey: k1 })).toEqual({ change: null, keyIds: [await accountKeyId(k1)] });
      expect(await compareAccountKey({ cached: rec(2, ids), accountKeyVersion: 2, accountKey: k2 })).toEqual({ change: null, keyIds: ids });
      expect(await compareAccountKey({ cached: rec(2, ids), accountKeyVersion: 3, accountKey: k3 })).toEqual({ change: "newer", keyIds: [...ids, await accountKeyId(k3)] });
    });

    it("stops on an older version, another key under the same version, and an old key sold as a new one", async () => {
      const ids = await withKeyId(await withKeyId(undefined, k1), k2);
      await expect(compareAccountKey({ cached: rec(2, ids), accountKeyVersion: 1, accountKey: k1 })).rejects.toMatchObject(refused);
      await expect(compareAccountKey({ cached: rec(2, ids), accountKeyVersion: 2, accountKey: k3 })).rejects.toMatchObject(refused);
      await expect(compareAccountKey({ cached: rec(2, ids), accountKeyVersion: 9, accountKey: k1 })).rejects.toMatchObject(refused);
      // The user says the server was restored: from then on the old key is the current one.
      const back = await compareAccountKey({ cached: rec(2, ids), accountKeyVersion: 1, accountKey: k1, answer: { olderKey: true } });
      expect(back).toEqual({ change: "older", keyIds: [await accountKeyId(k2), await accountKeyId(k1)] });
    });

    it("stops on a key another record of the email had: a user id the server made up compares with nothing else", async () => {
      const ids = await withKeyId(await withKeyId(undefined, k1), k2);
      const others = [rec(2, ids)];
      await expect(compareAccountKey({ cached: null, accountKeyVersion: 5, accountKey: k1, others })).rejects.toMatchObject(refused);
      await expect(compareAccountKey({ cached: null, accountKeyVersion: 2, accountKey: k2, others })).rejects.toMatchObject(refused);
      expect((await compareAccountKey({ cached: null, accountKeyVersion: 1, accountKey: k3, others })).change).toBeNull();
      expect((await compareAccountKey({ cached: null, accountKeyVersion: 5, accountKey: k1, others, answer: { olderKey: true } })).change).toBeNull();
    });

    it("a record from before fingerprints is compared through its own copy of the private key", async () => {
      const { upload } = await createUserKeys(k1);
      const old = { ...rec(2), keys: upload };
      expect((await compareAccountKey({ cached: old, accountKeyVersion: 2, accountKey: k1 })).change).toBeNull();
      await expect(compareAccountKey({ cached: old, accountKeyVersion: 2, accountKey: k2 })).rejects.toMatchObject(refused);
      expect((await compareAccountKey({ cached: old, accountKeyVersion: 3, accountKey: k2 })).change).toBe("newer");
    });
  });

  it("materialApplied: a request that is still on its way isn't called failed too early", async () => {
    const answers = ["old", "old", "new"];
    const api = { prelogin: async () => ({ salt: answers.shift() ?? "old" }) };
    expect(await materialApplied(api, "a@example.com", "new", { delayMs: 0 })).toBe(true);
    expect(await materialApplied(api, "a@example.com", "new", { delayMs: 0 })).toBe(false);
    const down = { prelogin: () => Promise.reject(new Error("offline")) };
    expect(await materialApplied(down, "a@example.com", "new", { delayMs: 0 })).toBeNull();
  });

  it("a write refused for its account key tells the app at once", async () => {
    const { server, a, oldKey } = await seeded();
    const onKeyChanged = vi.fn();
    const b = await VaultAccount.open({ api: server.client(A), storage: new MemoryStorage(), userId: A, accountKey: oldKey, accountKeyVersion: 1, userKeys: server.user(A).keys, onKeyChanged });
    await b.sync();
    expect(onKeyChanged).not.toHaveBeenCalled();
    server.user(A).accountKeyVersion = 2;
    await b.personal.saveItem(null, newItemPayload({ name: "Late" }), null);
    await b.sync();
    expect(onKeyChanged).toHaveBeenCalled();
    expect(b.personal.status().pending).toBe(1);
    a.close();
    b.close();
  });
});

describe("rotateAccountKey: a team outside its approved networks", () => {
  it("seals the team key this device holds to the new keypair, since the server withholds it", async () => {
    const { server, oldKey, a, teamId } = await seeded();
    server.team(teamId).ipRestricted = true;
    const r = await rotateAccountKey({ ...input(server, oldKey), held: () => a.heldForRotation() });
    expect(r.newKeypair).toBe(true);
    a.close();

    // Back on an approved network, a fresh device with the new key opens the team.
    server.team(teamId).ipRestricted = false;
    const b = await open(server, r.accountKey);
    await b.sync();
    expect(names(b.team(teamId)!.vault.items())).toEqual(["Shared"]);
  });

  it("without that key on this device, says to change the key from an approved network", async () => {
    const { server, oldKey, a, teamId } = await seeded();
    a.close();
    server.team(teamId).ipRestricted = true;
    const err = await rotateAccountKey(input(server, oldKey)).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: ROTATION_REFUSED, message: expect.stringMatching(/approved network/) });
    expect(server.keyRotationCommits).toHaveLength(0);
  });
});

describe("rotateAccountKey with rotateSignKey: a new signing key, and hand-overs (signing-key rotation design §4.1, §4.4)", () => {
  const B = "0190a0a0-0000-7000-8000-0000000000b2";
  const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com" };
  type World = { server: FakeServer; keys: Record<string, Uint8Array> };

  const openR = (w: World, userId: string, storage = new MemoryStorage()) =>
    VaultAccount.open({
      signedRosters: true,
      rotateSignKey: true,
      api: w.server.client(userId),
      storage,
      userId,
      accountKey: w.keys[userId]!,
      accountKeyVersion: w.server.user(userId).accountKeyVersion,
      userKeys: w.server.user(userId).keys,
    });

  /** `member` joins `admin`'s team, the safety number checked on both sides. */
  async function join(admin: VaultAccount, member: VaultAccount, memberId: string, teamId: string) {
    await admin.invite(teamId, EMAIL[memberId]!);
    await member.acceptInvite((await member.invites()).find((i) => i.teamId === teamId)!.id);
    const check = await admin.confirm(teamId, memberId);
    const mine = await member.checkWithAdmin(teamId);
    expect(await mine.submitQr(check.qr)).toBe(true);
    expect(await check.submitQr(mine.qr)).toBe(true);
    await check.commit();
    await admin.sync();
    await member.sync();
  }

  /** A alone administers "Ops" (B a member, an item in it); B administers "Theirs", where A is a member. */
  async function teams() {
    const server = new FakeServer();
    const w: World = { server, keys: {} };
    for (const u of [A, B]) {
      server.addUser(u, EMAIL[u]!);
      w.keys[u] = generateKey();
    }
    const a = await openR(w, A);
    const b = await openR(w, B);
    const teamId = await a.createTeam("Ops");
    await join(a, b, B, teamId);
    await a.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "Shared" }), null);
    const theirs = await b.createTeam("Theirs");
    await join(b, a, A, theirs);
    await a.sync();
    await b.sync();
    return { w, a, b, teamId, theirs };
  }

  /**
   * `who` (A unless named) changes the account key from device `a`; `seen` gets the old signing key it was handed
   * (to see it wiped).
   */
  async function change(w: World, a: VaultAccount, seen: SignKeys[] = [], who = A) {
    const before = w.server.user(who).keys!;
    const r = await rotateAccountKey({
      api: w.server.client(who),
      userId: who,
      email: EMAIL[who]!,
      accountKey: w.keys[who]!,
      accountKeyVersion: w.server.user(who).accountKeyVersion,
      askAgainMs: 0,
      password: PASSWORD,
      kdf: FAST,
      currentAuthKey: "x".repeat(43),
      userKeys: before,
      held: () => a.heldForRotation(),
      rotateSignKey: true,
      recordFormerSignKey: (k) => a.addFormerSignKey(k),
      handovers: (next, old) => {
        seen.push(old);
        return a.handoverLists(next, old);
      },
    });
    w.keys[who] = r.accountKey;
    return { before, r };
  }

  const keyOf = async (w: World, teamId: string, userId: string, version: number) =>
    openTeamKey(await openUserKeys(w.keys[userId]!, w.server.user(userId).keys!), w.server.team(teamId).members.get(userId)!.wrappedTeamKey!, { teamId, keyVersion: version }, userId);

  const wiped = (k: SignKeys) => k.privateKey.every((x) => x === 0);

  it("flag on: the change uploads a new signing key, hand-overs for teams it alone administers, and the former key in the space list", async () => {
    const { w, a, teamId } = await teams();
    const seqBefore = w.server.team(teamId).rosterSeq!;
    const seen: SignKeys[] = [];
    const { before, r } = await change(w, a, seen);

    const body = w.server.keyRotationCommits[0]!.body;
    expect(body.signPublicKey).toBeDefined();
    expect(body.signPublicKey).not.toBe(before.signPublicKey);
    expect(body.signPrivateKeyEnc).not.toBe(before.signPrivateKeyEnc);
    expect(verifyEncryptionKey(fromB64url(body.signPublicKey!), A, fromB64url(body.publicKey!), body.keySig!)).toBe(true);
    // Only "Ops": in "Theirs" B is the admin.
    expect(body.handovers?.map((h) => ({ teamId: h.teamId, keyVersion: h.keyVersion, seqs: h.lists.map((l) => l.seq) }))).toEqual([
      { teamId, keyVersion: 1, seqs: [seqBefore + 1, seqBefore + 2] },
    ]);
    expect(r.userKeys).toEqual(w.server.user(A).keys);
    expect(r.userKeys).toMatchObject({ signPublicKey: body.signPublicKey, signPrivateKeyEnc: body.signPrivateKeyEnc, keySig: body.keySig });
    // The former key went up in the space list before it was re-keyed: it opens under the new key, and holds it.
    const list = await decryptSpaceList(r.accountKey, A, w.server.user(A).spaceList!.enc);
    expect(Object.keys(list.opaque ?? {})).toContain(`former-sign-key:${before.signPublicKey}`);
    // The hand-over lists: the first signed with the old key, the second with the new one, A's entry the new keys.
    const key = await keyOf(w, teamId, A, 1);
    const [one, two] = await Promise.all(
      body.handovers![0]!.lists.map(async (l) => (await decryptAnyRoster(key, { teamId, keyVersion: 1 }, l.rosterEnc)) as SignedRoster),
    );
    expect(one!.body.members.find((m) => m.userId === A)).toMatchObject({ signPublicKey: body.signPublicKey, publicKey: body.publicKey, keySig: body.keySig });
    expect(two!.body.members).toEqual(one!.body.members);
    expect(await verifyRosterStep(one!, two!, key)).toEqual({ ok: true });
    // The old signing key was wiped once the commit was done.
    expect(seen).toHaveLength(1);
    expect(wiped(seen[0]!)).toBe(true);
    a.close();

    // Opened again with the new key: the signing key is the new one.
    const again = await openR(w, A);
    expect(toB64url(again.signKeys().publicKey)).toBe(body.signPublicKey);
    again.close();
  });

  it("a try that meets a 409 makes the hand-overs again on the newest list; each old key is wiped", async () => {
    const { w, a, teamId } = await teams();
    // Between the first try's lists and its commit the team's list moves on (B becomes an admin too), so they no
    // longer fit; on the next try A no longer administers the team alone, and hands nothing over.
    let once = true;
    w.server.keyRotationGate = async () => {
      if (!once) return;
      once = false;
      await a.setRole(teamId, B, "admin");
    };
    const seen: SignKeys[] = [];
    await change(w, a, seen);
    expect(w.server.keyRotationCommits).toHaveLength(1);
    expect(w.server.keyRotationCommits[0]!.body.handovers).toBeUndefined();
    expect(seen).toHaveLength(2);
    expect(seen.every(wiped)).toBe(true);
    a.close();
  });

  it("refuses when a team it alone administers isn't open here", async () => {
    const { w, a, teamId } = await teams();
    a.close();
    // A device of A where the team's lists can't be had: it holds no trusted list for "Ops".
    w.server.rostersFail = true;
    const a2 = await openR(w, A);
    await a2.sync();
    expect(a2.team(teamId)).toBeUndefined();
    const seen: SignKeys[] = [];
    const err = await change(w, a2, seen).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HandoverRefusedError);
    expect(err).toMatchObject({ code: HANDOVER_REFUSED, teamId });
    expect(w.server.keyRotationCommits).toEqual([]);
    expect(seen.every(wiped)).toBe(true);
    a2.close();
  });

  it("another device of the account opens the team after a hand-over it didn't sign", async () => {
    const { w, a, teamId } = await teams();
    await change(w, a);
    // The device that made the change is gone right after the commit; another one unlocks with the new key.
    a.close();
    const other = await openR(w, A);
    await other.sync();
    expect(other.team(teamId)?.trustState).toBe("trusted");
    expect(other.team(teamId)?.lastError).toBeNull();
    expect(other.team(teamId)!.vault.items().map((i) => i.payload.name)).toEqual(["Shared"]);
    other.close();
  });

  it("members re-check with the admin and the team opens; nobody is sealed a key made after the change without a check", async () => {
    const { w, a, b, teamId } = await teams();
    await change(w, a);
    a.close();
    const a2 = await openR(w, A);
    await a2.sync();
    // A's key change made the team's key change too, signed with the new key.
    expect(w.server.team(teamId).space.keyVersion).toBe(2);
    await b.sync();
    expect(b.team(teamId)).toBeUndefined();
    expect(b.teamsAwaitingCheck()).toEqual([{ id: teamId, trustState: "waiting_check", admin: A, adminEmail: EMAIL[A] }]);
    const space = (b as unknown as { spaces: Map<string, TeamSpace> }).spaces.get(teamId)!;
    expect(space.highestVersion()).toBe(1);

    // The check, on A's new signing key: B's device takes the lists and the key from then on.
    const member = await b.checkWithAdmin(teamId);
    const list = await newestList(w.server, teamId, B, w.keys[B]!);
    const theirs = (await safetyNumber({ userId: B, key: b.signKeys().publicKey }, { userId: A, key: a2.signKeys().publicKey, list })).slice(0, 6);
    expect(await member.submit(member.ask.map((i) => theirs[i]!))).toBe(true);
    await b.sync();
    expect(b.team(teamId)?.trustState).toBe("trusted");
    expect(b.team(teamId)?.keyVersion).toBe(2);
    expect(b.team(teamId)!.vault.items().map((i) => i.payload.name)).toEqual(["Shared"]);
    a2.close();
    b.close();
  });

  describe("the user's own entry in a team's signed list (security review 2026-12-22, second round)", () => {
    const newest = async (w: World, teamId: string, key: Uint8Array) => {
      const l = w.server.team(teamId).rosters.at(-1)!;
      return (await decryptAnyRoster(key, { teamId, keyVersion: l.keyVersion }, l.rosterEnc)) as SignedRoster;
    };

    /** The hostile server gets the team's new key from whoever it was sealed to, and seals it to the user's real key. */
    async function passOn(w: World, teamId: string, userId: string, holder: Parameters<typeof openTeamKey>[0], version: number) {
      const m = w.server.team(teamId).members.get(userId)!;
      const key = await openTeamKey(holder, m.wrappedTeamKey!, { teamId, keyVersion: version }, userId);
      m.wrappedTeamKey = await sealTeamKey(key, fromB64url(w.server.user(userId).keys!.publicKey), { teamId, keyVersion: version }, userId);
    }

    it("swapped for someone else's keys by an admin: the user is told, isn't 'waiting for a check', and takes no new key", async () => {
      const { w, a, b, theirs } = await teams();
      expect(a.team(theirs)!.lastError).toBeNull();
      const key = await keyOf(w, theirs, A, 1);
      const evil = generateKeyPair();
      const evilSign = (await createSignKeys(generateKey())).keys;
      const swap = { publicKey: toB64url(evil.publicKey), signPublicKey: toB64url(evilSign.publicKey), keySig: signEncryptionKey(evilSign, A, evil.publicKey) };
      const cur = await newest(w, theirs, key);
      const next = await nextRoster(
        cur,
        cur.body.members.map((m) => (m.userId === A ? { ...m, ...swap } : m)),
        { userId: B, keys: b.signKeys() },
        key,
        { teamId: theirs, keyVersion: 1 },
      );
      const rosterEnc = await encryptSignedRoster(key, { teamId: theirs, keyVersion: 1 }, next);
      const t = w.server.team(theirs);
      t.rosters.push({ seq: next.body.seq, keyVersion: 1, rosterEnc, by: B });
      t.rosterSeq = next.body.seq;
      t.rosterEnc = rosterEnc;
      w.server.memberKeyOverride.set(A, swap.publicKey);
      w.server.signKeyOverride.set(A, { signPublicKey: swap.signPublicKey, keySig: swap.keySig });

      await a.sync();
      expect(a.team(theirs)!.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: LISTED_WITH_OTHER_KEYS });
      expect(a.teamsAwaitingReconfirm()).toEqual([]);

      // The next team key goes to the swapped one, and the server passes it on so that nothing seems wrong.
      t.rotationPending = true;
      await b.sync();
      expect(t.space.keyVersion).toBe(2);
      await passOn(w, theirs, A, evil, 2);
      await a.sync();
      await a.sync();
      expect(a.team(theirs)!.keyVersion).toBe(1);
      expect(a.team(theirs)!.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: LISTED_WITH_OTHER_KEYS });
      a.close();
      b.close();
    });

    it.each(["hides", "swaps"] as const)("swapped by an admin, on a new device, while the server %s the user's signing key: still told (security review 2026-12-26, finding 6)", async (how) => {
      const { w, a, b, theirs } = await teams();
      const key = await keyOf(w, theirs, A, 1);
      const evil = generateKeyPair();
      const evilSign = (await createSignKeys(generateKey())).keys;
      const swap = { publicKey: toB64url(evil.publicKey), signPublicKey: toB64url(evilSign.publicKey), keySig: signEncryptionKey(evilSign, A, evil.publicKey) };
      const cur = await newest(w, theirs, key);
      const listed = async (members: SignedRoster["body"]["members"]) => {
        const next = await nextRoster(cur, members, { userId: B, keys: b.signKeys() }, key, { teamId: theirs, keyVersion: 1 });
        const rosterEnc = await encryptSignedRoster(key, { teamId: theirs, keyVersion: 1 }, next);
        const t = w.server.team(theirs);
        t.rosters.push({ seq: next.body.seq, keyVersion: 1, rosterEnc, by: B });
        t.rosterSeq = next.body.seq;
        t.rosterEnc = rosterEnc;
      };
      const user = w.server.user(A);
      const keys = user.keys!;
      const hide = () => {
        const { signPublicKey: _, signPrivateKeyEnc: __, keySig: ___, ...bare } = keys as unknown as Record<string, unknown>;
        const foreign = { signPublicKey: swap.signPublicKey, keySig: swap.keySig };
        user.keys = (how === "hides" ? bare : { ...keys, ...foreign }) as unknown as typeof keys;
      };
      a.close();
      // With the user's own keys in the list nothing is said about them. (Hidden, the app makes a new signing key, which the
      // list doesn't have: that was told already.)
      hide();
      const control = await openR(w, A);
      await control.sync();
      const ownError = (v: VaultAccount) => (v as unknown as { spaces: Map<string, TeamSpace> }).spaces.get(theirs)!.ownEntryError;
      if (how === "swaps") expect(ownError(control)).toBeNull();
      control.close();
      await listed(cur.body.members.map((m) => (m.userId === A ? { ...m, ...swap } : m)));
      const fresh = await openR(w, A);
      await fresh.sync();
      await fresh.sync();
      expect(ownError(fresh)).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: LISTED_WITH_OTHER_KEYS });
      fresh.close();
      b.close();
    });

    it("still on the replaced account key when the team key changes: every device of the user says so", async () => {
      const { w, a, b, theirs } = await teams();
      const old = await openUserKeys(w.keys[A]!, w.server.user(A).keys!);
      const { before } = await change(w, a);
      a.close();
      const storage = new MemoryStorage();
      const a2 = await openR(w, A, storage);
      await a2.sync();
      // Waiting for the admin's check is normal after a change, not a warning.
      expect(a2.teamsAwaitingReconfirm()).toEqual([theirs]);
      expect(a2.team(theirs)!.lastError).toBeNull();

      // The server keeps showing the admin the replaced keys, so the new team key is sealed to those.
      w.server.memberKeyOverride.set(A, before.publicKey);
      w.server.signKeyOverride.set(A, { signPublicKey: before.signPublicKey!, keySig: before.keySig! });
      await b.sync();
      expect(w.server.team(theirs).space.keyVersion).toBe(2);
      await passOn(w, theirs, A, old, 2);
      await a2.sync();
      expect(a2.team(theirs)!.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: SENT_TO_OLD_KEY });
      await a2.sync();
      expect(a2.team(theirs)!.lastError?.message).toBe(SENT_TO_OLD_KEY);
      a2.close();

      // Also after a restart: the version the team was on at the change is in the account's space list.
      const a3 = await openR(w, A, storage);
      await a3.sync();
      expect(a3.team(theirs)!.lastError?.message).toBe(SENT_TO_OLD_KEY);
      a3.close();
      b.close();
    });

    it("a team the server hid during the change: a key sent to the replaced ones is still told", async () => {
      const { w, a, b, theirs } = await teams();
      const old = await openUserKeys(w.keys[A]!, w.server.user(A).keys!);
      // Left out of the list just before the change, and listed again after it.
      const hidden = w.server.teams.get(theirs)!;
      w.server.teams.delete(theirs);
      await a.sync();
      expect(a.team(theirs)).toBeUndefined();
      const { before } = await change(w, a);
      a.close();
      w.server.teams.set(theirs, hidden);

      w.server.memberKeyOverride.set(A, before.publicKey);
      w.server.signKeyOverride.set(A, { signPublicKey: before.signPublicKey!, keySig: before.keySig! });
      hidden.rotationPending = true;
      await b.sync();
      expect(hidden.space.keyVersion).toBe(2);
      await passOn(w, theirs, A, old, 2);
      const a2 = await openR(w, A);
      await a2.sync();
      if (a2.rejoinedTeams().includes(theirs)) await a2.acknowledgeTeam(theirs);
      await a2.sync();
      expect(a2.team(theirs)!.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: SENT_TO_OLD_KEY });
      a2.close();
      b.close();
    });

    // Security audit 2026-12-29, fifteenth round, finding 2: the change itself then can't note which key the team was on.
    it("a team the server hid from the new device that made the change: a device from before it still tells", async () => {
      const { w, a, b, theirs } = await teams();
      a.close();
      const storage = new MemoryStorage();
      const d = await openR(w, A, storage);
      await d.sync();
      expect(d.team(theirs)!.keyVersion).toBe(1);
      d.close();
      const [oldKey, old] = [w.keys[A]!, await openUserKeys(w.keys[A]!, w.server.user(A).keys!)];
      const hidden = [...w.server.teams];
      w.server.teams.clear();
      w.server.user(A).spaceList = null;
      const x = await openR(w, A);
      await x.sync();
      // Its list gets ahead of the other device's.
      for (let i = 0; i < 20; i++) await x.addFormerSignKey(toB64url(generateKey()));
      const { before } = await change(w, x);
      x.close();
      for (const [id, t] of hidden) w.server.teams.set(id, t);

      w.server.memberKeyOverride.set(A, before.publicKey);
      w.server.signKeyOverride.set(A, { signPublicKey: before.signPublicKey!, keySig: before.keySig! });
      w.server.team(theirs).rotationPending = true;
      await b.sync();
      expect(w.server.team(theirs).space.keyVersion).toBe(2);
      await passOn(w, theirs, A, old, 2);
      await moveCacheToNewKey(storage, A, oldKey, w.keys[A]!);
      const d2 = await openR(w, A, storage);
      for (let i = 0; i < 2; i++) await d2.sync();
      expect(d2.spaceListError()).toBeNull();
      expect(d2.team(theirs)!.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: SENT_TO_OLD_KEY });
      d2.close();
      b.close();
    });

    it.each(["none", "withheld"] as const)("a device from before the change, with teams only, waits for the list that says so (list %s)", async (list) => {
      const { w, a, b, theirs } = await teams();
      const storage = new MemoryStorage();
      const d = await openR(w, A, storage);
      await d.sync();
      expect(d.team(theirs)!.keyVersion).toBe(1);
      d.close();
      const old = await openUserKeys(w.keys[A]!, w.server.user(A).keys!);
      const { before } = await change(w, a);
      a.close();
      w.server.memberKeyOverride.set(A, before.publicKey);
      w.server.signKeyOverride.set(A, { signPublicKey: before.signPublicKey!, keySig: before.keySig! });
      await b.sync();
      expect(w.server.team(theirs).space.keyVersion).toBe(2);
      await passOn(w, theirs, A, old, 2);

      const stored = w.server.user(A).spaceList!.enc;
      let hide = true;
      const client = w.server.client(A);
      const api = new Proxy(client, {
        get(target, p, self) {
          if (p !== "sync") return Reflect.get(target, p, self) as unknown;
          return async (...args: Parameters<typeof client.sync>) => {
            const { spaceList, ...rest } = await target.sync(...args);
            if (!hide) return { ...rest, spaceList };
            return list === "none" ? { ...rest, spaceList: null } : rest;
          };
        },
      });
      const d2 = await VaultAccount.open({
        signedRosters: true,
        rotateSignKey: true,
        api,
        storage,
        userId: A,
        accountKey: w.keys[A]!,
        accountKeyVersion: w.server.user(A).accountKeyVersion,
        userKeys: w.server.user(A).keys,
      });
      await d2.sync();
      await d2.sync();
      expect(d2.spaceListError()?.code).toBe(SPACE_LIST_MISSING);
      expect(d2.team(theirs)?.vault ?? null).toBeNull();
      // Its own list, from before the change, doesn't replace the account's.
      expect(w.server.user(A).spaceList!.enc).toBe(stored);

      hide = false;
      await d2.sync();
      await d2.sync();
      expect(d2.spaceListError()).toBeNull();
      expect(d2.team(theirs)!.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: SENT_TO_OLD_KEY });
      d2.close();
      b.close();
    });
  });

  it("no list after the commit is signed with the old key", async () => {
    const { w, a, b, teamId } = await teams();
    const { before, r } = await change(w, a);
    const firstHandover = w.server.keyRotationCommits[0]!.body.handovers![0]!.lists[0]!.seq;
    const keys = new Map([[1, await keyOf(w, teamId, A, 1)]]);
    a.close();
    const a2 = await openR(w, A);
    await a2.sync();
    expect(w.server.team(teamId).space.keyVersion).toBe(2);
    keys.set(2, await keyOf(w, teamId, A, 2));
    const lists: SignedRoster[] = [];
    for (const l of w.server.team(teamId).rosters) {
      lists.push((await decryptAnyRoster(keys.get(l.keyVersion)!, { teamId, keyVersion: l.keyVersion }, l.rosterEnc)) as SignedRoster);
    }
    const after = lists.filter((l) => l.body.seq > firstHandover);
    expect(after.length).toBeGreaterThanOrEqual(2);
    for (const l of after) {
      const prev = lists.find((p) => p.body.seq === l.body.seq - 1)!;
      expect(l.body.signer).toBe(A);
      // Checked against the key the list before it holds for A: the new one, never the old one.
      const signerKey = prev.body.members.find((m) => m.userId === A)!.signPublicKey;
      expect(signerKey).toBe(r.userKeys.signPublicKey);
      expect(signerKey).not.toBe(before.signPublicKey);
      expect(await verifyRosterStep(prev, l, keys.get(l.body.keyVersion)!)).toEqual({ ok: true });
    }
    a2.close();
    b.close();
  });

  /** Security review 2026-12-23: whether a team key someone else may know is replaced can't depend on the server. */
  it("a team this account alone administers gets a new key after the change, also when the server says none is needed", async () => {
    const { w, a, b, teamId } = await teams();
    await change(w, a);
    a.close();
    w.server.team(teamId).rotationPending = false;
    const a2 = await openR(w, A);
    await a2.sync();
    expect(w.server.team(teamId).space.keyVersion).toBe(2);
    expect(a2.team(teamId)!.keyVersion).toBe(2);
    // Once: nothing is owed after it.
    await a2.sync();
    expect(w.server.team(teamId).space.keyVersion).toBe(2);
    a2.close();
    b.close();
  });

  it("a member's keys re-confirmed after a team key went to their old ones: that key is replaced, and they are warned until then", async () => {
    const { w, a, b, theirs } = await teams();
    const old = await openUserKeys(w.keys[A]!, w.server.user(A).keys!);
    const { before } = await change(w, a);
    a.close();
    w.server.memberKeyOverride.set(A, before.publicKey);
    w.server.signKeyOverride.set(A, { signPublicKey: before.signPublicKey!, keySig: before.keySig! });
    await b.sync();
    const t = w.server.team(theirs);
    expect(t.space.keyVersion).toBe(2);
    // Whoever has A's old key gives the server the new team key, which passes it on to A's real one.
    const ref = { teamId: theirs, keyVersion: 2 };
    const m = t.members.get(A)!;
    m.wrappedTeamKey = await sealTeamKey(await openTeamKey(old, m.wrappedTeamKey!, ref, A), fromB64url(w.server.user(A).keys!.publicKey), ref, A);
    const storage = new MemoryStorage();
    const a2 = await openR(w, A, storage);
    await a2.sync();
    expect(a2.team(theirs)!.lastError?.message).toBe(SENT_TO_OLD_KEY);

    // Now the server shows A's real keys, and B checks them. The new key it owes can't be made yet.
    w.server.memberKeyOverride.clear();
    w.server.signKeyOverride.clear();
    const adminSide = await b.reconfirm(theirs, A);
    const memberSide = await a2.showCodeForReconfirm(theirs, B);
    expect(await memberSide.submit(readOut(memberSide, adminSide))).toBe(true);
    expect(await adminSide.submit(readOut(adminSide, memberSide))).toBe(true);
    w.server.rotateGate = () => Promise.reject(new ApiError("internal", "Internal error", 500));
    await adminSide.commit();
    await b.sync();
    t.rotationPending = false;
    expect(t.space.keyVersion).toBe(2);
    await a2.sync();
    expect(a2.teamsAwaitingReconfirm()).toEqual([]);
    expect(a2.team(theirs)!.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: TEAM_KEY_STILL_KNOWN });
    a2.close();
    b.close();

    // Another device of B's knows it is owed too, whatever the server says.
    w.server.rotateGate = null;
    const b2 = await openR(w, B);
    await b2.sync();
    expect(t.space.keyVersion).toBe(3);
    const a3 = await openR(w, A, storage);
    await a3.sync();
    expect(a3.team(theirs)!.keyVersion).toBe(3);
    expect(a3.team(theirs)!.lastError).toBeNull();
    a3.close();
    b2.close();
  });

  /** `asker` typing what `reader` reads out: the groups of `reader`'s own code that `asker` asks for. */
  const readOut = (asker: { ask: readonly number[] }, reader: { groups: readonly string[] }) => asker.ask.map((i) => reader.groups[i]!);

  it("a member's new key is re-confirmed end to end: the member shows their code, the admin checks again, the team opens", async () => {
    const { w, a, b, theirs } = await teams();
    await change(w, a);
    a.close();
    const a2 = await openR(w, A);
    await a2.sync();
    // In "Theirs" A is a member: the list still names A's old signing key until B re-confirms A.
    expect(a2.teamsAwaitingReconfirm()).toEqual([theirs]);
    expect(await a2.reconfirmAdmins(theirs)).toEqual([{ userId: B, email: EMAIL[B] }]);
    await b.sync();
    expect(await b.membersToReconfirm(theirs)).toEqual([A]);

    const adminSide = await b.reconfirm(theirs, A);
    const memberSide = await a2.showCodeForReconfirm(theirs, B);
    expect(memberSide.admin).toEqual({ userId: B, email: EMAIL[B] });
    // Each reads out their own code; the other types what they ask for.
    expect(await memberSide.submit(readOut(memberSide, adminSide))).toBe(true);
    expect(await adminSide.submit(readOut(adminSide, memberSide))).toBe(true);
    await adminSide.commit();

    // B's key change that stopped on A goes through, sealed to A's new key; A's devices take the list and the key.
    await b.sync();
    expect(b.team(theirs)!.lastError).toBeNull();
    expect(w.server.team(theirs).space.keyVersion).toBe(2);
    await a2.sync();
    expect(a2.teamsAwaitingReconfirm()).toEqual([]);
    expect(a2.team(theirs)?.trustState).toBe("trusted");
    expect(a2.team(theirs)?.keyVersion).toBe(2);
    a2.close();
    b.close();
  });

  it("the member's code is refused for someone who isn't an admin, for themselves, and with the flag off", async () => {
    const { w, a, b, teamId, theirs } = await teams();
    await change(w, a);
    a.close();
    const a2 = await openR(w, A);
    await a2.sync();
    // In "Ops" B is a member, not an admin; nobody re-confirms anyone with themselves.
    await expect(a2.showCodeForReconfirm(teamId, B)).rejects.toMatchObject({ code: ROSTER_INVALID });
    await expect(a2.showCodeForReconfirm(theirs, A)).rejects.toMatchObject({ code: ROSTER_INVALID });
    expect(await a2.reconfirmAdmins(teamId)).toEqual([]);
    a2.close();
    const off = await VaultAccount.open({
      signedRosters: true,
      api: w.server.client(A),
      storage: new MemoryStorage(),
      userId: A,
      accountKey: w.keys[A]!,
      accountKeyVersion: w.server.user(A).accountKeyVersion,
      userKeys: w.server.user(A).keys,
    });
    await off.sync();
    await expect(off.showCodeForReconfirm(theirs, B)).rejects.toMatchObject({ code: SIGNED_ROSTERS_OFF });
    expect(await off.reconfirmAdmins(theirs)).toEqual([]);
    off.close();
    b.close();
  });

  it("two admins who both change keys before re-confirming each other: the second hands over, and re-confirms the first", async () => {
    const { w, a, b, teamId, theirs: bTeam } = await teams();
    await a.setRole(teamId, B, "admin");
    await a.sync();
    await b.sync();
    // A changes first: B is listed as an admin who can still sign, so A hands nothing over in "Ops".
    await change(w, a);
    expect(w.server.keyRotationCommits[0]!.body.handovers ?? []).toEqual([]);
    a.close();
    const a2 = await openR(w, A);
    await a2.sync();
    await b.sync();
    expect(await b.membersToReconfirm(teamId)).toEqual([A]);

    // B changes before re-confirming A: A's listed key can't sign any more, so B is the only admin who can, and hands over.
    await change(w, b, [], B);
    expect(w.server.keyRotationCommits[1]!.body.handovers?.map((h) => h.teamId)).toContain(teamId);
    b.close();
    const b2 = await openR(w, B);
    await b2.sync();
    expect(b2.team(teamId)?.trustState).toBe("trusted");

    // B's new device re-confirms A, A's new device showing A's code.
    expect(await b2.membersToReconfirm(teamId)).toEqual([A]);
    const adminSide = await b2.reconfirm(teamId, A);
    const memberSide = await a2.showCodeForReconfirm(teamId, B);
    expect(await memberSide.submit(readOut(memberSide, adminSide))).toBe(true);
    expect(await adminSide.submit(readOut(adminSide, memberSide))).toBe(true);
    await adminSide.commit();
    await b2.sync();
    expect(await b2.membersToReconfirm(teamId)).toEqual([]);
    expect(b2.team(teamId)!.lastError).toBeNull();

    // A's device waited on B's hand-over: a check with B on the newest list (which holds A's new keys) opens the team.
    await a2.sync();
    const check = await a2.checkWithAdmin(teamId);
    // B reads out their half of the number with A, tied to the newest list.
    const mine = { userId: A, key: a2.signKeys().publicKey };
    const admin = { userId: B, key: b2.signKeys().publicKey, list: await newestList(w.server, teamId, B, w.keys[B]!) };
    const h = halfIndex(admin, mine);
    const theirs = (await safetyNumber(mine, admin)).slice(h * 6, h * 6 + 6);
    expect(await check.submit(check.ask.map((i) => theirs[i]!))).toBe(true);
    await a2.sync();
    expect(a2.team(teamId)?.trustState).toBe("trusted");
    // Only "Theirs", where B alone is admin and hasn't re-confirmed A, still waits for that.
    expect(a2.teamsAwaitingReconfirm()).toEqual([bTeam]);
    a2.close();
    b2.close();
  });

  it("two admins: the first, whose device walked to the second's hand-over, is listed as waiting for a re-confirm, shows its code, and opens the team after it", async () => {
    const { w, a, b, teamId } = await teams();
    await a.setRole(teamId, B, "admin");
    await a.sync();
    await b.sync();
    // A changes first (no hand-over: B can still sign); B changes before re-confirming A and hands over.
    await change(w, a);
    a.close();
    const a2 = await openR(w, A);
    await a2.sync();
    await b.sync();
    await change(w, b, [], B);
    b.close();
    const b2 = await openR(w, B);
    await b2.sync();

    // A's device takes B's hand-over only after a check with B, and the newest list still names A's former key:
    // the team waits for B's re-confirm, closed, and B is the admin to show the code to. ("Theirs", which B alone
    // administers, waits for the same re-confirm; only "Ops" is followed here.)
    await a2.sync();
    expect(a2.teamsAwaitingCheck().find((t) => t.id === teamId)).toMatchObject({ trustState: "waiting_check", admin: B });
    expect(a2.teamsAwaitingReconfirm()).toContain(teamId);
    expect(await a2.reconfirmAdmins(teamId)).toEqual([{ userId: B, email: EMAIL[B] }]);
    const memberSide = await a2.showCodeForReconfirm(teamId, B);
    const adminSide = await b2.reconfirm(teamId, A);
    expect(await memberSide.submit(readOut(memberSide, adminSide))).toBe(true);
    // Showing the code stores nothing here: the team stays closed until a list is trusted the normal way.
    await a2.sync();
    expect(a2.teamsAwaitingCheck().find((t) => t.id === teamId)).toMatchObject({ trustState: "waiting_check", admin: B });
    expect(await adminSide.submit(readOut(adminSide, memberSide))).toBe(true);
    await adminSide.commit();
    await b2.sync();

    // The newest list holds A's new key now: no longer waiting for a re-confirm, but for A's check with B on it.
    await a2.sync();
    expect(a2.teamsAwaitingReconfirm()).not.toContain(teamId);
    expect(a2.teamsAwaitingCheck().find((t) => t.id === teamId)).toMatchObject({ trustState: "waiting_check", admin: B });
    const check = await a2.checkWithAdmin(teamId);
    const mine = { userId: A, key: a2.signKeys().publicKey };
    const admin = { userId: B, key: b2.signKeys().publicKey, list: await newestList(w.server, teamId, B, w.keys[B]!) };
    const h = halfIndex(admin, mine);
    const theirs = (await safetyNumber(mine, admin)).slice(h * 6, h * 6 + 6);
    expect(await check.submit(check.ask.map((i) => theirs[i]!))).toBe(true);
    await a2.sync();
    expect(a2.team(teamId)?.trustState).toBe("trusted");
    expect(a2.teamsAwaitingReconfirm()).not.toContain(teamId);
    a2.close();
    b2.close();
  });

  it("after a hand-over, the admin is offered a check with every member listed before it, also those another admin let in", async () => {
    const { w, a, b, teamId, theirs } = await teams();
    // "Theirs": B lets C in, makes A an admin, and leaves; A is its only admin now, and C's check admin was B.
    const C = "0190a0a0-0000-7000-8000-0000000000c3";
    EMAIL[C] = "c@example.com";
    w.server.addUser(C, EMAIL[C]);
    w.keys[C] = generateKey();
    const c = await openR(w, C);
    await join(b, c, C, theirs);
    await b.setRole(theirs, A, "admin");
    await b.leave(theirs);
    await a.sync();
    // A confirms B's departure: the key change without B runs.
    await a.confirmDepartures(theirs, await a.departuresToConfirm(theirs));
    await c.sync();
    // B, who let C in, is gone: if C's device ever needs a check, it is with A, who signed the newest list.
    expect(await a.membersAwaitingMyCheck(theirs)).toEqual([C]);
    expect(await a.membersToRecheckAfterHandover(theirs)).toEqual([]);

    await change(w, a);
    expect(w.server.keyRotationCommits[0]!.body.handovers?.map((h) => h.teamId).sort()).toEqual([teamId, theirs].sort());
    a.close();
    const a2 = await openR(w, A);
    await a2.sync();
    // Everyone listed before the hand-over checks with A again: B in "Ops", C in "Theirs" (whom B let in).
    expect(await a2.membersToRecheckAfterHandover(teamId)).toEqual([B]);
    expect(await a2.membersToRecheckAfterHandover(theirs)).toEqual([C]);
    expect(await a2.membersAwaitingMyCheck(theirs)).toEqual([C]);

    // C checks with A on the new key: once A's side passed here, C is no longer listed as one to check again.
    await c.sync();
    const member = await c.checkWithAdmin(theirs);
    const admin = await a2.checkMember(theirs, C);
    expect(await member.submit(readOut(member, admin))).toBe(true);
    expect(await admin.submit(readOut(admin, member))).toBe(true);
    expect(await a2.membersToRecheckAfterHandover(theirs)).toEqual([]);
    await c.sync();
    expect(c.team(theirs)?.trustState).toBe("trusted");
    a2.close();
    b.close();
    c.close();
  });

  it("an admin whose key changed in a team with another admin: the owed key change waits for that admin's re-confirm, and says so", async () => {
    const { w, a, b, teamId } = await teams();
    await a.setRole(teamId, B, "admin");
    await a.sync();
    await b.sync();
    await change(w, a);
    a.close();
    const a2 = await openR(w, A);
    await a2.sync();
    expect(w.server.team(teamId).rotationPending).toBe(true);
    const err = a2.team(teamId)!.lastError;
    expect(err?.code).toBe(RECONFIRM_NEEDED);
    expect(err?.message).toMatch(/another admin/i);
    expect(w.server.team(teamId).space.keyVersion).toBe(1);
    a2.close();
    b.close();
  });

  it("flag off or without a hand-over: nobody to check again", async () => {
    const { w, a, teamId } = await teams();
    expect(await a.membersToRecheckAfterHandover(teamId)).toEqual([]);
    a.close();
    const off = await VaultAccount.open({
      signedRosters: true,
      api: w.server.client(A),
      storage: new MemoryStorage(),
      userId: A,
      accountKey: w.keys[A]!,
      accountKeyVersion: w.server.user(A).accountKeyVersion,
      userKeys: w.server.user(A).keys,
    });
    await off.sync();
    expect(await off.membersToRecheckAfterHandover(teamId)).toEqual([]);
    off.close();
  });

  /** A change with the flag on but one callback left out: refused before anything is recorded, uploaded or started. */
  async function missing(leaveOut: "handovers" | "recordFormerSignKey") {
    const { w, a } = await teams();
    const from = w.server.calls.length;
    const listBefore = w.server.user(A).spaceList;
    const inputs = {
      ...input(w.server, w.keys[A]!),
      held: () => a.heldForRotation(),
      rotateSignKey: true,
      recordFormerSignKey: (k: string) => a.addFormerSignKey(k),
      handovers: (next: NextAccountKeys, old: SignKeys) => a.handoverLists(next, old),
    };
    delete inputs[leaveOut];
    await expect(rotateAccountKey(inputs)).rejects.toMatchObject({ code: "invalid_input" });
    expect(w.server.calls.slice(from)).toEqual([]);
    expect(w.server.keyRotationCommits).toEqual([]);
    expect(w.server.user(A).spaceList).toEqual(listBefore);
    expect((a as unknown as { lists: SpaceListSync }).lists.formerSignKeys().size).toBe(0);
    a.close();
  }

  it("flag on without handovers: refused before anything is recorded or committed", () => missing("handovers"));

  it("flag on without recordFormerSignKey: refused before anything is uploaded or committed", () => missing("recordFormerSignKey"));

  it("flag off: today's change, with the signing key kept and no hand-overs", async () => {
    const { w, a } = await teams();
    const before = w.server.user(A).keys!;
    const r = await rotateAccountKey({ ...input(w.server, w.keys[A]!), held: () => a.heldForRotation(), handovers: (next, old) => a.handoverLists(next, old) });
    const body = w.server.keyRotationCommits[0]!.body;
    expect(body.signPublicKey).toBeUndefined();
    expect(body.handovers).toBeUndefined();
    expect(r.userKeys.signPublicKey).toBe(before.signPublicKey);
    a.close();
  });

  /** A replaced their account key; the server had B's device make the team's next key for the replaced one (security review 2026-12-23). */
  async function sentToOld() {
    const { w, a, b, theirs } = await teams();
    const old = await openUserKeys(w.keys[A]!, w.server.user(A).keys!);
    const { before } = await change(w, a);
    a.close();
    const storage = new MemoryStorage();
    const a2 = await openR(w, A, storage);
    await a2.sync();
    w.server.memberKeyOverride.set(A, before.publicKey);
    w.server.signKeyOverride.set(A, { signPublicKey: before.signPublicKey!, keySig: before.keySig! });
    await b.sync();
    const t = w.server.team(theirs);
    expect(t.space.keyVersion).toBe(2);
    const ref = { teamId: theirs, keyVersion: 2 };
    const m = t.members.get(A)!;
    m.wrappedTeamKey = await sealTeamKey(await openTeamKey(old, m.wrappedTeamKey!, ref, A), fromB64url(w.server.user(A).keys!.publicKey), ref, A);
    return { w, b, theirs, storage, a2, t };
  }

  it("the warning about a key sent to the replaced account key survives a restart without member lists", async () => {
    const { w, theirs, storage, a2 } = await sentToOld();
    await a2.sync();
    expect(a2.team(theirs)!.lastError?.message).toBe(SENT_TO_OLD_KEY);
    a2.close();
    w.server.rostersFail = true;
    const a3 = await openR(w, A, storage);
    await a3.sync();
    expect(a3.team(theirs)!.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: SENT_TO_OLD_KEY });
    // Also when the server leaves the team out of one list, and over another restart.
    const t = w.server.team(theirs);
    const mine = t.members.get(A)!;
    t.members.delete(A);
    await a3.sync();
    a3.close();
    t.members.set(A, mine);
    const a4 = await openR(w, A, storage);
    await a4.sync();
    expect((a4 as unknown as { spaces: Map<string, TeamSpace> }).spaces.get(theirs)?.ownEntryError?.message).toBe(SENT_TO_OLD_KEY);
    a4.close();
  });

  it("a list with the replaced keys is seen too when an admin's hand-over comes right after it", async () => {
    const { w, theirs, a2, t } = await sentToOld();
    const ref = { teamId: theirs, keyVersion: 2 };
    const key = await keyOf(w, theirs, B, 2);
    const current = (await decryptAnyRoster(key, ref, t.rosters.at(-1)!.rosterEnc)) as SignedRoster;
    const dto = w.server.user(B).keys!;
    const old = await openSignKeys(w.keys[B]!, { signPublicKey: dto.signPublicKey!, signPrivateKeyEnc: dto.signPrivateKeyEnc! });
    const fresh = (await createSignKeys(w.keys[B]!)).keys;
    const keySig = signEncryptionKey(fresh, B, fromB64url(dto.publicKey));
    const members = current.body.members.map((m) => (m.userId === B ? { ...m, signPublicKey: toB64url(fresh.publicKey), keySig } : m));
    const next = await nextRoster(current, members, { userId: B, keys: old }, key, ref);
    const rosterEnc = await encryptSignedRoster(key, ref, next);
    t.rosters.push({ seq: next.body.seq, keyVersion: 2, rosterEnc, by: B });
    t.rosterSeq = next.body.seq;
    t.rosterEnc = rosterEnc;
    await a2.sync();
    expect(a2.teamsAwaitingCheck().map((x) => x.id)).toEqual([theirs]);
    expect((a2 as unknown as { lists: SpaceListSync }).lists.teamKeyKnown(theirs)).toBe(2);
    a2.close();
  });

  it("a member whose device missed the list with the replaced keys is still told the team's key is known", async () => {
    const { w, b, theirs, a2, t } = await sentToOld();
    w.server.memberKeyOverride.clear();
    w.server.signKeyOverride.clear();
    const adminSide = await b.reconfirm(theirs, A);
    const memberSide = await a2.showCodeForReconfirm(theirs, B);
    expect(await memberSide.submit(readOut(memberSide, adminSide))).toBe(true);
    expect(await adminSide.submit(readOut(adminSide, memberSide))).toBe(true);
    w.server.rotateGate = () => Promise.reject(new ApiError("internal", "Internal error", 500));
    await adminSide.commit();
    t.rotationPending = false;
    await a2.sync();
    expect(a2.team(theirs)!.keyVersion).toBe(2);
    expect(a2.team(theirs)!.lastError).toMatchObject({ code: TEAM_KEY_UNTRUSTED, message: TEAM_KEY_STILL_KNOWN });
    a2.close();
  });
});
