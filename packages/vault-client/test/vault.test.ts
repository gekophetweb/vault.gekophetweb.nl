import { describe, expect, it } from "vitest";
import {
  encrypt,
  generateKey,
  newItemPayload,
  toB64url,
  utf8,
  wrapKey,
  type ItemPayload,
} from "@vault/core";
import {
  MemoryStorage,
  Vault,
  VaultLockedError,
  filterItems,
  type DecryptedItem,
} from "../src/index.js";
import { FakeApi } from "./fake-api.js";

const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const accountKey = generateKey();

const login = (name: string, extra: Partial<Parameters<typeof newItemPayload>[0]> = {}): ItemPayload =>
  newItemPayload({ name, ...extra });

function open(api: FakeApi, storage = new MemoryStorage(), key = accountKey): Promise<Vault> {
  return Vault.open({ api, storage, accountKey: key, userId: USER });
}

const byName = (v: Vault, name: string): DecryptedItem | undefined =>
  v.items().find((i) => i.payload.name === name);

const conflictCopies = (v: Vault) => v.items().filter((i) => i.conflictOf !== undefined);

/** A cache saved by one vault, loaded into fresh storage (as after an app restart). */
function reloaded(storage: MemoryStorage): MemoryStorage {
  return new MemoryStorage(JSON.parse(JSON.stringify(storage.snapshot())));
}

describe("offline writes", () => {
  it("are applied locally and queued, survive a restart, and are pushed on sync()", async () => {
    const api = new FakeApi();
    api.offline = true;
    const storage = new MemoryStorage();
    const v1 = await open(api, storage);
    const id = await v1.saveItem(null, login("Mail", { username: "me@x.test", password: "hunter2" }), null);
    expect(byName(v1, "Mail")?.id).toBe(id);
    await v1.sync();
    expect(v1.status().pending).toBe(1);
    expect(v1.status().lastError).toMatch(/network/i);
    expect(api.itemRows.size).toBe(0);

    const v2 = await open(api, reloaded(storage));
    expect(byName(v2, "Mail")?.payload.password).toBe("hunter2");
    expect(v2.status().pending).toBe(1);

    api.offline = false;
    await v2.sync();
    expect(v2.status()).toMatchObject({ pending: 0, lastError: null });
    expect(v2.status().lastSyncAt).not.toBeNull();
    expect(api.itemRows.get(id)?.revision).toBe(1);
    expect(byName(v2, "Mail")?.revision).toBe(1);
  });

  it("coalesces repeated saves of one item into one write with the earliest base revision", async () => {
    const api = new FakeApi();
    const v = await open(api);
    const id = await v.saveItem(null, login("A"), null);
    await v.sync();
    api.offline = true;
    await v.saveItem(id, login("A2"), null);
    await v.saveItem(id, login("A3"), null);
    const pending = v.pendingWrites();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ op: "putItem", id, baseRevision: 1 });
    api.offline = false;
    await v.sync();
    expect(byName(v, "A3")?.revision).toBe(2);
    expect(conflictCopies(v)).toHaveLength(0);
  });

  it("records the old password in the history when an item's password changes", async () => {
    const v = await open(new FakeApi());
    const id = await v.saveItem(null, login("A", { password: "one" }), null);
    await v.saveItem(id, login("A", { password: "two" }), null);
    expect(byName(v, "A")?.payload.passwordHistory.map((h) => h.password)).toEqual(["one"]);
  });

  it("never stores plaintext or keys in the saved cache", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    const folder = await v.saveFolder(null, "SecretFolderName", null);
    await v.saveItem(
      null,
      login("SecretItemName", {
        username: "secret-user@example.test",
        password: "correct-horse-battery",
        notes: "secret note text",
        urls: [{ url: "https://secret-host.example.test/login" }],
      }),
      folder,
    );
    await v.sync();
    api.offline = true;
    await v.saveItem(null, login("PendingSecretName", { password: "pending-pw-123" }), null);
    const saved = JSON.stringify(storage.snapshot());
    for (const plain of [
      "SecretFolderName",
      "SecretItemName",
      "secret-user@example.test",
      "correct-horse-battery",
      "secret note text",
      "secret-host",
      "PendingSecretName",
      "pending-pw-123",
    ])
      expect(saved).not.toContain(plain);
    expect(saved).not.toContain(toB64url(accountKey));
  });
});

describe("conflicts", () => {
  it("two vaults edit the same item offline: server version plus exactly one conflict copy", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Bank", { username: "u", password: "base" }), null);
    await a.sync();
    const b = await open(api);
    await b.sync();
    expect(byName(b, "Bank")?.id).toBe(id);

    api.offline = true;
    await a.saveItem(id, login("Bank", { username: "u", password: "from-a" }), null);
    await b.saveItem(id, login("Bank", { username: "u", password: "from-b" }), null);
    await a.sync();
    await b.sync();
    api.offline = false;

    await a.sync();
    await b.sync();
    await a.sync();

    expect(api.itemRows.size).toBe(2);
    for (const v of [a, b]) {
      expect(v.status().pending).toBe(0);
      const items = v.items();
      expect(items).toHaveLength(2);
      const original = items.find((i) => i.id === id)!;
      expect(original.payload.password).toBe("from-a");
      expect(original.conflictOf).toBeUndefined();
      const copies = conflictCopies(v);
      expect(copies).toHaveLength(1);
      expect(copies[0]!.conflictOf).toBe(id);
      expect(copies[0]!.payload.password).toBe("from-b");
      expect(copies[0]!.payload.name).toMatch(/^Bank \(conflict \d{4}-\d\d-\d\dT[\d:.]+Z\)$/);
      expect(copies[0]!.payload.fields).toContainEqual({ name: "conflictOf", value: id, hidden: false });
      expect(copies[0]!.id).not.toBe(id);
    }
  });

  it("an edit against a remote delete survives as a live conflict copy", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const folder = await a.saveFolder(null, "Work", null);
    const id = await a.saveItem(null, login("Wiki", { password: "old" }), folder);
    await a.sync();
    const b = await open(api);
    await b.sync();

    api.offline = true;
    await a.saveItem(id, login("Wiki", { password: "new" }), folder);
    await a.sync();
    api.offline = false;
    await b.deleteItem(id);
    await b.sync();

    await a.sync();
    const original = a.items().find((i) => i.id === id)!;
    expect(original.deletedAt).not.toBeNull();
    const [copy] = conflictCopies(a);
    expect(copy).toBeDefined();
    expect(copy!.deletedAt).toBeNull();
    expect(copy!.payload.password).toBe("new");
    expect(copy!.folderId).toBe(folder);
    expect(api.itemRows.get(copy!.id)?.deletedAt).toBeNull();
    expect(filterItems(a.items(), "wiki").map((i) => i.id)).toEqual([copy!.id]);
  });

  it("a conflict copy goes to no folder when its folder is gone", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const folder = await a.saveFolder(null, "Temp", null);
    const id = await a.saveItem(null, login("X"), folder);
    await a.sync();
    const b = await open(api);
    await b.sync();
    api.offline = true;
    await a.saveItem(id, login("X edited"), folder);
    await a.sync();
    api.offline = false;
    await b.saveItem(id, login("X by b"), folder);
    await b.deleteFolder(folder);
    await b.sync();
    await a.sync();
    const [copy] = conflictCopies(a);
    expect(copy?.payload.name).toMatch(/^X edited \(conflict /);
    expect(copy?.folderId).toBeNull();
    expect(a.status().pending).toBe(0);
    expect(a.rejected()).toEqual([]);
  });

  it("folder renames are last-writer-wins", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveFolder(null, "Base", null);
    await a.sync();
    const b = await open(api);
    await b.sync();
    api.offline = true;
    await a.saveFolder(id, "From A", null);
    await a.sync();
    api.offline = false;
    await b.saveFolder(id, "From B", null);
    await b.sync();
    await a.sync();
    await b.sync();
    for (const v of [a, b]) expect(v.folders().map((f) => f.name)).toEqual(["From A"]);
    expect(api.folderRows.size).toBe(1);
  });
});

describe("server purges and resets", () => {
  it("recreates an item the server purged (404) under the same id", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Old"), null);
    await a.sync();
    api.offline = true;
    await a.saveItem(id, login("Still wanted"), null);
    await a.sync();
    api.offline = false;
    await api.deleteItem(id);
    api.purge(id);

    await a.sync();
    expect(a.status().pending).toBe(0);
    expect(api.itemRows.get(id)?.deletedAt).toBeNull();
    expect(byName(a, "Still wanted")?.id).toBe(id);
    expect(api.calls).toContain("putItem " + id);
  });

  it("restoring an item the server purged recreates it from the local copy", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Trashed"), null);
    await a.deleteItem(id);
    await a.sync();
    api.offline = true;
    await a.restoreItem(id);
    api.offline = false;
    api.purge(id);
    await a.sync();
    expect(api.itemRows.get(id)?.deletedAt).toBeNull();
    expect(byName(a, "Trashed")?.deletedAt).toBeNull();
  });

  it("reset:true replaces the cache but keeps a pending edit visible, then pushes it", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const keep = await a.saveItem(null, login("Keep"), null);
    const gone = await a.saveItem(null, login("Gone"), null);
    await a.sync();
    const b = await open(api);
    await b.sync();
    await b.deleteItem(gone);
    await b.sync();
    api.purge(gone);

    let edited = false;
    api.syncGate = async () => {
      api.syncGate = null;
      await a.saveItem(keep, login("Keep edited"), null);
      edited = true;
    };
    await a.sync();
    expect(edited).toBe(true);
    expect(a.items().map((i) => i.id)).toEqual([keep]);
    expect(byName(a, "Keep edited")?.id).toBe(keep);
    expect(a.status().pending).toBe(1);

    await a.sync();
    expect(a.status().pending).toBe(0);
    await b.sync();
    expect(byName(b, "Keep edited")?.id).toBe(keep);
    expect(conflictCopies(b)).toHaveLength(0);
  });

  it("merges a delta pull by revision, tombstones included", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const b = await open(api);
    const f = await a.saveFolder(null, "F", null);
    const x = await a.saveItem(null, login("X"), f);
    await a.sync();
    await b.sync();
    await a.deleteFolder(f);
    await a.sync();
    await b.sync();
    expect(b.folders()[0]?.deletedAt).not.toBeNull();
    expect(b.items().find((i) => i.id === x)?.folderId).toBeNull();
  });
});

describe("push failures", () => {
  it("a network failure mid-queue keeps the remaining writes, in order, and skips the pull", async () => {
    const api = new FakeApi();
    const v = await open(api);
    api.offline = true;
    const ids = [
      await v.saveItem(null, login("1"), null),
      await v.saveItem(null, login("2"), null),
      await v.saveItem(null, login("3"), null),
    ];
    api.offline = false;
    api.failAfter = 1;
    await v.sync();
    expect(v.pendingWrites().map((w) => w.id)).toEqual([ids[1], ids[2]]);
    expect(v.status().lastError).toMatch(/network/i);
    expect(api.syncCalls).toBe(0);

    api.offline = false;
    api.failAfter = null;
    await v.sync();
    expect(v.status().pending).toBe(0);
    expect([...api.itemRows.keys()].sort()).toEqual([...ids].sort());
  });

  it("a thrown fetch error counts as a network failure", async () => {
    const api = new FakeApi();
    const v = await open(api);
    api.putItem = async () => {
      throw new TypeError("fetch failed");
    };
    await v.saveItem(null, login("A"), null);
    await v.sync();
    expect(v.status().pending).toBe(1);
    expect(v.status().lastError).not.toBeNull();
  });

  it("a quota validation error drops the write, keeps local state and lists it in rejected()", async () => {
    const api = new FakeApi();
    const v = await open(api);
    api.quotaChars = 2_000;
    const big = await v.saveItem(null, login("Big", { notes: "x".repeat(5_000) }), null);
    const small = await v.saveItem(null, login("Small"), null);
    await v.sync();
    expect(v.status().pending).toBe(0);
    expect(v.rejected()).toEqual([{ id: big, op: "putItem", message: expect.stringMatching(/quota/) }]);
    expect(v.status().lastError).toMatch(/quota/);
    expect(byName(v, "Big")?.id).toBe(big);
    expect(api.itemRows.has(small)).toBe(true);
    expect(api.itemRows.has(big)).toBe(false);
  });

  it("unauthorized stops, keeps pending and rethrows", async () => {
    const api = new FakeApi();
    const v = await open(api);
    await v.saveItem(null, login("A"), null);
    api.unauthorized = true;
    await expect(v.sync()).rejects.toMatchObject({ code: "unauthorized" });
    expect(v.status().pending).toBe(1);
    api.unauthorized = false;
    await v.sync();
    expect(v.status().pending).toBe(0);
  });
});

describe("unsupported payloads", () => {
  it("are kept untouched, never pushed, and listed in unsupported()", async () => {
    const api = new FakeApi();
    const id = "0190a0a0-0000-7000-8000-0000000000f1";
    const itemKey = generateKey();
    const row = api.seedItem({
      id,
      folderId: null,
      wrappedItemKey: await wrapKey(accountKey, itemKey, utf8("item-key:" + id)),
      payloadEnc: await encrypt(
        itemKey,
        utf8(JSON.stringify({ v: 2, type: "login", name: "From the future" })),
        utf8("item:" + id),
      ),
      deletedAt: null,
    });
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    await v.sync();
    expect(v.unsupported()).toEqual([{ id, reason: "unsupported_payload" }]);
    expect(v.items()).toEqual([]);
    await expect(v.saveItem(id, login("Overwrite"), null)).rejects.toThrow();

    await v.saveItem(null, login("Other"), null);
    await v.sync();
    expect(api.calls.filter((c) => c.endsWith(id))).toEqual([]);
    expect(api.itemRows.get(id)).toEqual(row);
    expect(storage.snapshot()?.items.find((i) => i.id === id)).toEqual(row);

    const v2 = await open(api, reloaded(storage));
    expect(v2.unsupported()).toEqual([{ id, reason: "unsupported_payload" }]);
  });
});

describe("sync()", () => {
  it("is single-flight: concurrent calls share one network run", async () => {
    const api = new FakeApi();
    const v = await open(api);
    await v.saveItem(null, login("A"), null);
    await Promise.all([v.sync(), v.sync()]);
    expect(api.syncCalls).toBe(1);
    expect(api.calls.filter((c) => c.startsWith("putItem"))).toHaveLength(1);
  });

  it("notifies subscribers on changes until they unsubscribe", async () => {
    const api = new FakeApi();
    const v = await open(api);
    let n = 0;
    const off = v.subscribe(() => n++);
    await v.saveItem(null, login("A"), null);
    expect(n).toBeGreaterThan(0);
    off();
    const before = n;
    await v.saveItem(null, login("B"), null);
    expect(n).toBe(before);
  });

  it("returns stable snapshots until something changes", async () => {
    const v = await open(new FakeApi());
    await v.saveItem(null, login("A"), null);
    expect(v.items()).toBe(v.items());
    const first = v.items();
    await v.saveItem(null, login("B"), null);
    expect(v.items()).not.toBe(first);
  });

  it("ignores a cache saved for another user", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage({
      userId: "0190a0a0-0000-7000-8000-0000000000bb",
      revision: 9,
      folders: [],
      items: [],
      pending: [],
    });
    const v = await open(api, storage);
    expect(v.status().pending).toBe(0);
    expect(storage.snapshot()?.userId).toBe(USER);
  });
});

describe("lock()", () => {
  it("wipes the decrypted state: every accessor throws VaultLockedError", async () => {
    const v = await open(new FakeApi());
    await v.saveItem(null, login("A"), null);
    v.lock();
    expect(() => v.items()).toThrow(VaultLockedError);
    expect(() => v.folders()).toThrow(VaultLockedError);
    expect(() => v.unsupported()).toThrow(VaultLockedError);
    await expect(v.saveItem(null, login("B"), null)).rejects.toBeInstanceOf(VaultLockedError);
    await expect(v.sync()).rejects.toBeInstanceOf(VaultLockedError);
  });
});

describe("folders", () => {
  it("deleting a folder moves its children to the parent locally and on the server", async () => {
    const api = new FakeApi();
    const v = await open(api);
    const top = await v.saveFolder(null, "Top", null);
    const mid = await v.saveFolder(null, "Mid", top);
    const sub = await v.saveFolder(null, "Sub", mid);
    const item = await v.saveItem(null, login("In mid"), mid);
    await v.deleteFolder(mid);
    expect(v.items().find((i) => i.id === item)?.folderId).toBe(top);
    expect(v.folders().find((f) => f.id === sub)?.parentId).toBe(top);
    await v.sync();
    expect(api.itemRows.get(item)?.folderId).toBe(top);
    expect(api.folderRows.get(sub)?.parentId).toBe(top);
    expect(v.status().pending).toBe(0);
    await v.restoreFolder(mid);
    await v.sync();
    expect(v.folders().find((f) => f.id === mid)?.deletedAt).toBeNull();
  });
});

describe("filterItems", () => {
  const item = (id: string, payload: ItemPayload, deletedAt: string | null = null): DecryptedItem => ({
    id,
    folderId: null,
    revision: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt,
    payload,
  });
  const items = [
    item("1", login("GitHub", { username: "octo" })),
    item("2", login("Bank", { username: "Alice@Example.test", urls: [{ url: "https://Login.MyBank.example/x?y" }] })),
    item("3", login("Old", { username: "zed" }), "2026-01-02T00:00:00.000Z"),
    item("4", login("Path", { urls: [{ url: "https://h.test/github" }] })),
    item("5", login("Ported", { urls: [{ url: "user:pw@intranet.local:8443/a" }] })),
  ];
  const ids = (q: string, o?: { includeDeleted?: boolean }) => filterItems(items, q, o).map((i) => i.id);

  it("matches the name, username and URL host, case-insensitively", () => {
    expect(ids("github")).toEqual(["1"]);
    expect(ids("ALICE")).toEqual(["2"]);
    expect(ids("mybank")).toEqual(["2"]);
    expect(ids("intranet")).toEqual(["5"]);
    expect(ids("8443")).toEqual([]);
    expect(ids("x?y")).toEqual([]);
  });

  it("excludes deleted items unless includeDeleted", () => {
    expect(ids("zed")).toEqual([]);
    expect(ids("zed", { includeDeleted: true })).toEqual(["3"]);
    expect(ids("")).toEqual(["1", "2", "4", "5"]);
  });
});

