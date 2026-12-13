import { describe, expect, it } from "vitest";
import { DecryptError, decryptSpaceList, generateKey, newItemPayload, recoverAccount, unlockAccount, type KdfParams } from "@vault/core";
import { ApiError } from "@vault/api-client";
import { MemoryStorage, VaultAccount, rotateAccountKey } from "../src/index.js";
import { FakeServer } from "./fake-api.js";

const A = "0190a0a0-0000-7000-8000-0000000000a1";
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const PASSWORD = "correct horse battery staple";

const names = (items: readonly { payload: { name: string } }[]) => items.map((i) => i.payload.name).sort();

function open(server: FakeServer, accountKey: Uint8Array) {
  return VaultAccount.open({
    api: server.client(A),
    storage: new MemoryStorage(),
    userId: A,
    accountKey,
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
  accountKey,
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

  it("refuses a vault the given key doesn't open, before anything is committed", async () => {
    const { server, a } = await seeded();
    a.close();
    await expect(rotateAccountKey(input(server, generateKey()))).rejects.toBeInstanceOf(DecryptError);
    expect(server.keyRotationCommits).toHaveLength(0);
  });
});
