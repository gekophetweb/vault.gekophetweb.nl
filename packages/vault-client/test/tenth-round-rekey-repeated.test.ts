import { expect, it } from "vitest";
import type { FolderDto, ItemDto } from "@vault/api-client";
import { generateKey, newItemPayload, type KdfParams } from "@vault/core";
import { MemoryStorage, ROTATION_REFUSED, VaultAccount, rotateAccountKey } from "../src/index.js";
import { FakeServer } from "./fake-api.js";

// Security review 2026-12-26, tenth round, finding 5: during a change of the account key, the held rows were compared with the last
// copy of a row the server names twice, while every copy was re-encrypted: a hostile server got an older save under the new key.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };

async function setup() {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const oldKey = generateKey();
  const open = (accountKey: Uint8Array, storage: MemoryStorage) =>
    VaultAccount.open({ api: server.client(A), storage, userId: A, accountKey, accountKeyVersion: server.user(A).accountKeyVersion, userKeys: server.user(A).keys });
  const storage = new MemoryStorage();
  const a = await open(oldKey, storage);
  const id = await a.personal.saveItem(null, newItemPayload({ name: "Bank", password: "OLD" }), null);
  await a.sync();
  const rows = server.user(A).personal.itemRows;
  const old = structuredClone(rows.get(id)!);
  await a.personal.saveItem(id, newItemPayload({ name: "Bank", password: "NEW" }), null);
  await a.sync();
  /** What the server got under the new key, per upload. */
  const got: { wrappedItemKey: string; payloadEnc: string }[] = [];
  const go = (serve: (now: ItemDto) => ItemDto[], folders: (now: ItemDto) => FolderDto[] = () => []) => {
    const api = server.client(A);
    return rotateAccountKey({
      api: {
        ...api,
        sync: async (...x: Parameters<typeof api.sync>) => {
          const r = await api.sync(...x);
          return { ...r, folders: [...r.folders, ...folders(rows.get(id)!)], items: r.items.flatMap((i) => (i.id === id ? serve(i) : [i])) };
        },
        putKeyRotationRows: async (rid, b) => {
          got.push(...b.items.filter((i) => i.id === id));
          return api.putKeyRotationRows(rid, b);
        },
      },
      userId: A, email: "a@example.com", accountKey: oldKey, accountKeyVersion: server.user(A).accountKeyVersion, askAgainMs: 0,
      password: "correct horse battery staple", kdf: FAST, currentAuthKey: "x".repeat(43), userKeys: server.user(A).keys!,
      held: () => a.heldForRotation(),
    });
  };
  return { id, old, got, go };
}

it("the older save alone, or named last, stops the change", async () => {
  const s = await setup();
  await expect(s.go((now) => [{ ...s.old, revision: now.revision }])).rejects.toMatchObject({ code: ROTATION_REFUSED });
  await expect(s.go((now) => [now, { ...s.old, revision: now.revision }])).rejects.toMatchObject({ code: ROTATION_REFUSED });
  expect(s.got).toEqual([]);
});

it("so does the older save named before the held copy, before anything is sent", async () => {
  const s = await setup();
  await expect(s.go((now) => [{ ...s.old, revision: now.revision }, now])).rejects.toMatchObject({ code: ROTATION_REFUSED });
  await expect(s.go((now) => [{ ...s.old, id: s.id.toUpperCase(), revision: now.revision }, now])).rejects.toMatchObject({ code: ROTATION_REFUSED });
  expect(s.got).toEqual([]);
});

it("a folder with the item's id doesn't hide the older save", async () => {
  const s = await setup();
  await expect(s.go((now) => [{ ...s.old, revision: now.revision + 1 }], (now) => [{ id: s.id, parentId: null, nameEnc: now.payloadEnc, revision: now.revision + 1, updatedAt: now.updatedAt, deletedAt: null }])).rejects.toMatchObject({ code: ROTATION_REFUSED });
  expect(s.got).toEqual([]);
});
