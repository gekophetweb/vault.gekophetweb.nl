import { describe, expect, it } from "vitest";
import { DecryptError, decryptSpaceList, encryptSpaceList, generateKey, newItemPayload, recoverAccount, unlockAccount, type KdfParams } from "@vault/core";
import { ApiError } from "@vault/api-client";
import {
  MemoryStorage,
  ROTATION_REFUSED,
  ROTATION_UNCERTAIN,
  VaultAccount,
  followKeyChange,
  keyChangeNotice,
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

  it("a row that was unreadable already goes along as it is; one this device could read stops the rotation", async () => {
    const { server, oldKey, a } = await seeded();
    const p = server.user(A).personal;
    const id = a.personal.items().find((i) => i.payload.name === "Mail")!.id;
    const junk = await a.personal.saveItem(null, newItemPayload({ name: "Junk" }), null);
    await a.sync();
    const bad = { ...p.itemRows.get(junk)!, payloadEnc: p.itemRows.get(id)!.payloadEnc };
    p.itemRows.set(junk, bad);
    const go = () => rotateAccountKey({ ...input(server, oldKey), held: () => a.heldForRotation() });
    // Swapped just now: this device still holds the readable one.
    await expect(go()).rejects.toBeInstanceOf(DecryptError);
    p.itemRows.set(junk, { ...bad, revision: ++p.revision });
    await a.sync();
    const r = await go();
    expect(p.itemRows.get(junk)!.payloadEnc).toBe(bad.payloadEnc);
    const b = await open(server, r.accountKey);
    await b.sync();
    expect(names(b.personal.items())).toEqual(["Bank", "Mail", "Old"]);
    a.close();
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
    const moved = await followKeyChange({
      storage,
      userId: A,
      cached: { salt: "s", wrappedAccountKey: "v1.AAAAAAAAAAAAAAAA.AAAA" },
      login: { accountKeyVersion: 2 },
      wrapKeys: [generateKey()],
      accountKey: r.accountKey,
    });
    expect(moved).toEqual({ lost: 3, older: false });
    expect(keyChangeNotice(moved)).toContain("3 changes");
    expect(storage.snapshot(A)!.pending).toEqual([]);
    // Same version: nothing is touched, nothing is said.
    const same = await followKeyChange({
      storage,
      userId: A,
      cached: { salt: "s", wrappedAccountKey: "w", accountKeyVersion: 2 },
      login: { accountKeyVersion: 2 },
      wrapKeys: [],
      accountKey: r.accountKey,
    });
    expect(keyChangeNotice(same)).toBeNull();
  });

  it("warns when the server is back at an older key version", () => {
    expect(keyChangeNotice({ lost: 0, older: true })).toContain("before your last key change");
  });
});
