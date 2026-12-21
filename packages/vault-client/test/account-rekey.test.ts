import { describe, expect, it, vi } from "vitest";
import { DecryptError, createUserKeys, utf8, wrapKey, decryptSpaceList, encryptSpaceList, generateKey, newItemPayload, recoverAccount, unlockAccount, type KdfParams } from "@vault/core";
import { ApiError } from "@vault/api-client";
import {
  MemoryStorage,
  ROTATION_REFUSED,
  ROTATION_UNCERTAIN,
  SIGN_KEYS_UNAVAILABLE,
  VaultAccount,
  KEY_WENT_BACK,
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
} from "../src/index.js";
import { FakeServer } from "./fake-api.js";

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
    p.itemRows.set(junk, { ...bad, revision: ++p.revision });
    await a.sync();
    const r = await go();
    expect(p.itemRows.get(junk)!.payloadEnc).toBe(bad.payloadEnc);
    const b = await open(server, r.accountKey);
    await b.sync();
    expect(names(b.personal.items())).toEqual(["Bank", "Mail", "Old"]);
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
    expect(moved).toEqual({ lost: 3, older: false, keyIds: [] });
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
