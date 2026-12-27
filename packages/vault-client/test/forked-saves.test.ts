import { ApiError } from "@vault/api-client";
import { generateKey, newItemPayload } from "@vault/core";
import { describe, expect, it } from "vitest";
import { CONFLICT_FIELD, FORKED_SAVE, MemoryStorage, Vault, personalCrypto, spaceApi, teamCrypto, type PutItemBody, type VaultApi, type VaultOptions } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

// Security review 2026-12-23, eleventh round: edits of moved items, saves with the same count, and warnings that went.

const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const TEAM = "0190a0a0-0000-7000-8000-0000000000ee";
const login = (name: string, password: string) => newItemPayload({ name, password });
const passwords = (v: Vault) => v.items().map((i) => i.payload.password).sort();
const by = (v: Vault, id: string) => v.items().find((i) => i.id === id)!;

function personal(api: VaultApi, key: Uint8Array, more: Partial<VaultOptions> = {}): Promise<Vault> {
  return Vault.open({ api, storage: new MemoryStorage(), crypto: personalCrypto(key), spaceId: "personal", userId: USER, ...more });
}

/** `api`, with the ids in `moved` listed as moved to a team in every sync. */
function movingApi(api: FakeApi, moved: string[]): VaultApi {
  return {
    putItem: api.putItem.bind(api),
    deleteItem: api.deleteItem.bind(api),
    restoreItem: api.restoreItem.bind(api),
    putFolder: api.putFolder.bind(api),
    deleteFolder: api.deleteFolder.bind(api),
    restoreFolder: api.restoreFolder.bind(api),
    sync: async (since?: number, epoch?: string) => ({ ...(await api.sync(since, epoch)), moved: [...moved] }),
  };
}

describe("edits of items another device moved to a team", () => {
  it("are all kept as conflict copies, however many there are", async () => {
    const api = new FakeApi();
    const moved: string[] = [];
    const v = await personal(movingApi(api, moved), generateKey(), { movedTo: async (xs) => new Map(xs.map((x) => [x.id, true])) });
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) ids.push(await v.saveItem(null, login(`item${i}`, "old"), null));
    await v.sync();
    for (const [i, id] of ids.entries()) await v.saveItem(id, login(`item${i}`, `EDIT${i}`), null);
    for (const id of ids) {
      api.itemRows.delete(id);
      api.foreignIds.add(id);
    }
    api.revision++;
    moved.push(...ids);
    await v.sync();
    expect(passwords(v)).toEqual(ids.map((_, i) => `EDIT${i}`).sort());
    moved.length = 0;
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, rejected: 0 });
    expect(api.itemRows.size).toBe(30);
  });
});

describe("two saves with the same count", () => {
  it("a save that lost a conflict can't be served as the current one", async () => {
    const api = new FakeApi();
    const v = await personal(api, generateKey());
    const id = await v.saveItem(null, login("Bank", "P1"), null);
    await v.sync();
    let lost: PutItemBody | undefined;
    const put = api.putItem.bind(api);
    api.putItem = async (i, b) => {
      if (i !== id || lost) return put(i, b);
      lost = structuredClone(b);
      throw new ApiError("conflict", "x", 409, { code: "conflict", message: "x", current: structuredClone(api.itemRows.get(id)!) }, true);
    };
    await v.saveItem(id, login("Bank", "LOST"), null);
    await v.sync();
    await v.deleteItem(v.items().find((i) => i.id !== id)!.id);
    await v.saveItem(id, login("Bank", "FINAL"), null);
    await v.sync();
    api.itemRows.set(id, { ...api.itemRows.get(id)!, wrappedItemKey: lost!.wrappedItemKey, payloadEnc: lost!.payloadEnc, revision: ++api.revision });
    await v.sync();
    await v.sync();
    expect(by(v, id).payload.password).toBe("FINAL");
    expect(v.status().warning?.code).toBe("rolled_back");
  });

  it("another device's save on the same base doesn't replace this one's silently: both stay", async () => {
    const api = new FakeApi();
    const key = generateKey();
    const a = await personal(api, key);
    const id = await a.saveItem(null, login("Bank", "P1"), null);
    await a.sync();
    const b = await personal(api, key);
    await b.sync();
    const base = structuredClone(api.itemRows.get(id)!);
    await a.saveItem(id, login("Bank", "FROM-A"), null);
    await a.sync();
    await b.saveItem(id, login("Bank", "FROM-B"), null);
    api.itemRows.set(id, base); // the server hides A's save from B
    await b.sync();
    await a.sync();
    expect(a.status().warning?.code).toBe(FORKED_SAVE);
    expect(by(a, id).payload.password).toBe("FROM-B");
    const copy = a.items().find((i) => i.id !== id)!;
    expect(copy.payload.password).toBe("FROM-A");
    expect(copy.payload.fields.find((f) => f.name === CONFLICT_FIELD)?.value).toBe(id);
    // It settles: neither device sends anything back and forth.
    for (let i = 0; i < 3; i++) {
      await a.sync();
      await b.sync();
    }
    expect(passwords(a)).toEqual(["FROM-A", "FROM-B"]);
    expect(passwords(b)).toEqual(["FROM-A", "FROM-B"]);
    expect(api.itemRows.size).toBe(2);
  });

  it("a folder name replaced by another with the same count is told", async () => {
    const api = new FakeApi();
    const key = generateKey();
    const a = await personal(api, key);
    const id = await a.saveFolder(null, "Work", null);
    await a.sync();
    const b = await personal(api, key);
    await b.sync();
    const base = structuredClone(api.folderRows.get(id)!);
    await a.saveFolder(id, "From A", null);
    await a.sync();
    await b.saveFolder(id, "From B", null);
    api.folderRows.set(id, base);
    await b.sync();
    await a.sync();
    expect(a.status().warning).toMatchObject({ code: FORKED_SAVE });
    expect(a.status().warning?.message).toContain("From A");
  });

  /** Two devices that saved row `id` from the same copy: A's save is on the server, and the server hid it from B. */
  async function forked() {
    const api = new FakeApi();
    const key = generateKey();
    const a = await personal(api, key);
    const item = await a.saveItem(null, login("Bank", "P1"), null);
    const folder = await a.saveFolder(null, "Work", null);
    const folder2 = await a.saveFolder(null, "Home", null);
    await a.sync();
    const b = await personal(api, key);
    await b.sync();
    const base = structuredClone({ i: api.itemRows.get(item)!, f: api.folderRows.get(folder)!, g: api.folderRows.get(folder2)! });
    await a.saveItem(item, login("Bank", "FROM-A"), null);
    await a.saveFolder(folder, "Work A", null);
    await a.saveFolder(folder2, "Home A", null);
    await a.sync();
    const ofA = structuredClone(api.itemRows.get(item)!);
    await b.saveItem(item, login("Bank", "FROM-B"), null);
    await b.saveFolder(folder, "Work B", null);
    await b.saveFolder(folder2, "Home B", null);
    api.itemRows.set(item, base.i);
    api.folderRows.set(folder, base.f);
    api.folderRows.set(folder2, base.g);
    await b.sync();
    const fromB = structuredClone({ i: api.itemRows.get(item)!, f: api.folderRows.get(folder)!, g: api.folderRows.get(folder2)! });
    return { api, a, item, folder, folder2, ofA, fromB };
  }

  it("both stay when the server shows both in the trash", async () => {
    const { api, a, item, ofA, fromB } = await forked();
    const deletedAt = new Date().toISOString();
    api.itemRows.set(item, { ...ofA, deletedAt, revision: ++api.revision });
    await a.sync();
    api.itemRows.set(item, { ...fromB.i, deletedAt, revision: ++api.revision });
    await a.sync();
    expect(a.status().warning?.message).toContain("Bank");
    api.itemRows.set(item, { ...fromB.i, revision: ++api.revision });
    await a.sync();
    expect(passwords(a)).toEqual(["FROM-A", "FROM-B"]);
  });

  it("an item and folder names replaced in one sync are all told", async () => {
    const { a } = await forked();
    await a.sync();
    const message = a.status().warning?.message;
    expect(message).toContain('"Bank"');
    expect(message).toContain("2 folders");
  });

  it("a later one doesn't take the place of an earlier one", async () => {
    const { api, a, folder, folder2, item, ofA, fromB } = await forked();
    const heldF = a.folders();
    expect(heldF.map((f) => f.name).sort()).toEqual(["Home A", "Work A"]);
    api.itemRows.set(item, ofA);
    api.folderRows.set(folder, { ...fromB.f, revision: ++api.revision });
    api.folderRows.delete(folder2);
    await a.sync();
    expect(a.status().warning?.message).toContain('"Work A"');
    api.folderRows.set(folder2, { ...fromB.g, revision: ++api.revision });
    await a.sync();
    expect(a.status().warning?.message).toContain("2 folders");
  });

  it("the same content encrypted again is nothing to tell", async () => {
    const api = new FakeApi();
    const key = generateKey();
    const v = await personal(api, key);
    const id = await v.saveItem(null, login("Bank", "P1"), null);
    await v.sync();
    const enc = await personalCrypto(key).encryptItem(id, by(v, id).payload);
    api.itemRows.set(id, { ...api.itemRows.get(id)!, ...enc, revision: ++api.revision });
    await v.sync();
    expect(v.status().warning).toBeNull();
    expect(v.items()).toHaveLength(1);
  });
});

it("a discarded save still can't come back after the vault was hidden for a while", async () => {
  const key = generateKey();
  const api = new FakeApi();
  api.teamId = TEAM;
  const open = (dropped: VaultOptions["dropped"] = []) =>
    Vault.open({ api: spaceApi(api, TEAM), storage: new MemoryStorage(), crypto: teamCrypto(key, { teamId: TEAM, keyVersion: 1 }), spaceId: TEAM, userId: USER, dropped });
  const v = await open();
  const id = await v.saveItem(null, login("Bank", "P1"), null);
  await v.sync();
  api.quotaChars = 1;
  let refused: PutItemBody | undefined;
  const put = api.putItem.bind(api);
  api.putItem = async (i, b) => {
    refused ??= structuredClone(b);
    return put(i, b);
  };
  await v.saveItem(id, login("Bank", "DISCARDED"), null);
  await v.sync();
  await v.discardRejected(id);
  api.quotaChars = Infinity;
  const back = await open(await v.heldCounts());
  await back.sync();
  expect(back.status().warning).toBeNull();
  await back.saveItem(id, login("Bank", "FINAL"), null);
  await back.sync();
  api.itemRows.set(id, { ...api.itemRows.get(id)!, wrappedItemKey: refused!.wrappedItemKey, payloadEnc: refused!.payloadEnc, revision: ++api.revision });
  await back.sync();
  // The item keeps the final one. The other is told apart from an edit made on an older copy by nothing: it shows as a copy.
  expect(back.items().find((i) => i.id === id)!.payload.password).toBe("FINAL");
  expect(back.items().filter((i) => i.id !== id).map((i) => [i.conflictOf, i.payload.password])).toEqual([[id, "DISCARDED"]]);
  expect(back.status().warning?.code).toBe("rolled_back");
});

it("a purge notice doesn't take the place of a warning", async () => {
  const api = new FakeApi();
  const moved: string[] = [];
  const v = await personal(movingApi(api, moved), generateKey(), { movedTo: async (xs) => new Map(xs.map((x) => [x.id, false])) });
  const id = await v.saveItem(null, login("Bank", "P1"), null);
  await v.sync();
  moved.push(id);
  await v.sync();
  expect(v.status().warning?.code).toBe("moved_changed");
  moved.length = 0;
  api.itemRows.delete(id);
  api.purgedRevision = ++api.revision;
  await v.sync();
  expect(v.status().warning?.code).toBe("moved_changed");
});
