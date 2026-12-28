import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@vault/api-client";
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
  CONFLICT_FIELD,
  MemoryStorage,
  Vault,
  VaultLockedError,
  filterItems,
  personalCrypto,
  type CachedVault,
  type DecryptedItem,
} from "../src/index.js";
import { FakeApi } from "./fake-api.js";

const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const OTHER = "0190a0a0-0000-7000-8000-0000000000bb";
const accountKey = generateKey();

const login = (name: string, extra: Partial<Parameters<typeof newItemPayload>[0]> = {}): ItemPayload =>
  newItemPayload({ name, ...extra });

function open(api: FakeApi, storage = new MemoryStorage(), userId = USER): Promise<Vault> {
  return Vault.open({ api, storage, crypto: personalCrypto(accountKey), spaceId: "personal", userId });
}

const byName = (v: Vault, name: string): DecryptedItem | undefined =>
  v.items().find((i) => i.payload.name === name);

const conflictCopies = (v: Vault) => v.items().filter((i) => i.conflictOf !== undefined);

/** The caches saved by one app, loaded into fresh storage (as after an app restart). */
function reloaded(storage: MemoryStorage): MemoryStorage {
  return new MemoryStorage(storage.all());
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
    expect(v1.status()).toMatchObject({ pending: 1, consecutiveFailures: 1, syncing: false });
    expect(v1.status().lastError).toMatchObject({ code: "network" });
    expect(api.itemRows.size).toBe(0);

    const v2 = await open(api, reloaded(storage));
    expect(byName(v2, "Mail")?.payload.password).toBe("hunter2");
    expect(v2.status().pending).toBe(1);

    api.offline = false;
    await v2.sync();
    expect(v2.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null, consecutiveFailures: 0 });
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
    api.quotaChars = 0;
    await v.saveItem(null, login("RejectedSecretName", { password: "rejected-pw-456" }), null);
    await v.sync();
    api.offline = true;
    await v.saveItem(null, login("PendingSecretName", { password: "pending-pw-123" }), null);
    expect(v.rejected()).toHaveLength(1);
    const saved = JSON.stringify(storage.all());
    for (const plain of [
      "SecretFolderName",
      "SecretItemName",
      "secret-user@example.test",
      "correct-horse-battery",
      "secret note text",
      "secret-host",
      "PendingSecretName",
      "pending-pw-123",
      "RejectedSecretName",
      "rejected-pw-456",
    ])
      expect(saved).not.toContain(plain);
    expect(saved).not.toContain(toB64url(accountKey));
  });
});

describe("storage per user", () => {
  it("a second user's vault never touches the first user's slot", async () => {
    const storage = new MemoryStorage();
    const apiA = new FakeApi();
    apiA.offline = true;
    const a = await open(apiA, storage, USER);
    await a.saveItem(null, login("A's"), null);
    await a.saveFolder(null, "A's folder", null);
    const before = storage.snapshot(USER);
    expect(before?.pending).toHaveLength(2);

    const apiB = new FakeApi();
    const b = await open(apiB, storage, OTHER);
    await b.saveItem(null, login("B's"), null);
    await b.sync();
    expect(b.status().pending).toBe(0);
    expect(storage.snapshot(USER)).toEqual(before);
    expect((await storage.listUsers()).sort()).toEqual([USER, OTHER].sort());

    expect(await Vault.peekStatus(storage, USER)).toEqual({ pending: 2, rejected: 0 });
    expect(await Vault.peekStatus(storage, OTHER)).toEqual({ pending: 0, rejected: 0 });
    expect(await Vault.peekStatus(storage, "0190a0a0-0000-7000-8000-0000000000cc")).toEqual({
      pending: 0,
      rejected: 0,
    });
  });
});

describe("conflicts", () => {
  it("two vaults edit the same item offline: server version plus exactly one conflict copy", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Bank", { username: "u", password: "base" }), null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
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
      expect(copies[0]!.payload.fields).toContainEqual({ name: CONFLICT_FIELD, value: id, hidden: false });
      expect(copies[0]!.id).not.toBe(id);
    }
  });

  it("uses the reserved field name vault:conflictOf; a user field named conflictOf is ordinary", async () => {
    expect(CONFLICT_FIELD).toBe("vault:conflictOf");
    const v = await open(new FakeApi());
    await v.saveItem(null, login("Mine", { fields: [{ name: "conflictOf", value: "x", hidden: false }] }), null);
    expect(byName(v, "Mine")?.conflictOf).toBeUndefined();
  });

  it("a remote change pulled while a draft was open: saving with builtOn keeps both versions", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Bank", { password: "base" }), null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();

    // A's editor opens the item, then B's edit arrives and A pulls it before A saves.
    const draftStart = byName(a, "Bank")!;
    await b.saveItem(id, login("Bank", { password: "from-b" }), null);
    await b.sync();
    await a.sync();
    expect(a.items().find((i) => i.id === id)!.version).not.toBe(draftStart.version);

    await a.saveItem(id, login("Bank", { password: "draft-a" }), null, { builtOn: draftStart });
    await a.sync();
    await a.sync();

    const original = a.items().find((i) => i.id === id)!;
    expect(original.payload.password).toBe("from-b");
    const copies = conflictCopies(a);
    expect(copies.map((c) => c.payload.password)).toEqual(["draft-a"]);
    expect(api.itemRows.size).toBe(2);
  });

  it("without a remote change, saving with builtOn is a plain update", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Mail", { password: "one" }), null);
    await a.sync();
    const start = byName(a, "Mail")!;
    await a.saveItem(id, login("Mail", { password: "two" }), null, { builtOn: start });
    await a.sync();
    expect(conflictCopies(a)).toHaveLength(0);
    expect(byName(a, "Mail")!.payload.password).toBe("two");
    // A server acknowledgement alone does not change the version.
    const afterAck = byName(a, "Mail")!;
    await a.sync();
    expect(byName(a, "Mail")!.version).toBe(afterAck.version);
  });

  it("saving a folder under a loop the server sent ends (and a folder can't go into itself)", async () => {
    const api = new FakeApi();
    const v = await open(api);
    const a = await v.saveFolder(null, "A", null);
    const b = await v.saveFolder(null, "B", a);
    await v.sync();
    await expect(v.saveFolder(a, "A", b)).rejects.toMatchObject({ code: "invalid_parent" });
    const rowA = api.folderRows.get(a)!;
    api.folderRows.set(a, { ...rowA, parentId: b, revision: ++api.revision });
    await v.sync();
    const c = await v.saveFolder(null, "C", b);
    expect(v.folders().find((f) => f.id === c)?.parentId).toBe(b);
  });

  it("saveFolder accepts builtOn; folder names stay last-writer-wins after the 409", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const fid = await a.saveFolder(null, "Work", null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    const start = a.folders().find((f) => f.id === fid)!;
    await b.saveFolder(fid, "Job", null);
    await b.sync();
    await a.sync();
    await a.saveFolder(fid, "Office", null, { builtOn: start });
    await a.sync();
    await a.sync();
    expect(a.status().pending).toBe(0);
    expect(a.folders().find((f) => f.id === fid)!.name).toBe("Office");
    await expect(a.saveFolder(null, "X", null, { builtOn: start })).rejects.toThrow(/different folder/);
  });

  it("a rename that wins a conflict keeps its name on a device that renamed more often (eighth review)", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const fid = await a.saveFolder(null, "Work", null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    // A renames twice (its count is now above B's); B, not synced since, renames last.
    await a.saveFolder(fid, "One", null);
    await a.sync();
    await a.saveFolder(fid, "Two", null);
    await a.sync();
    await b.saveFolder(fid, "Mine", null);
    await b.sync();
    await a.sync();
    await a.sync();
    await b.sync();
    expect(a.folders().find((f) => f.id === fid)!.name).toBe("Mine");
    expect(b.folders().find((f) => f.id === fid)!.name).toBe("Mine");
  });

  it("a coalesced put that conflicts yields one copy holding the latest local edit", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("C", { password: "0" }), null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    api.offline = true;
    await a.saveItem(id, login("C", { password: "1" }), null);
    await a.saveItem(id, login("C", { password: "2" }), null);
    api.offline = false;
    await b.saveItem(id, login("C", { password: "b" }), null);
    await b.sync();
    await a.sync();
    expect(a.items().find((i) => i.id === id)?.payload.password).toBe("b");
    const copies = conflictCopies(a);
    expect(copies.map((c) => c.payload.password)).toEqual(["2"]);
    expect(api.itemRows.size).toBe(2);
  });

  it("an edit against a remote delete survives as a live conflict copy", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const folder = await a.saveFolder(null, "Work", null);
    const id = await a.saveItem(null, login("Wiki", { password: "old" }), folder);
    await a.sync();
    const b = await open(api, new MemoryStorage());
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

  it("a conflict copy goes to no folder when its folder is gone (structured field retry)", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const folder = await a.saveFolder(null, "Temp", null);
    const id = await a.saveItem(null, login("X"), folder);
    await a.sync();
    const b = await open(api, new MemoryStorage());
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
    const b = await open(api, new MemoryStorage());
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

  it("a folder rename that loses to a remote delete is listed in rejected()", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveFolder(null, "Base", null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    api.offline = true;
    await a.saveFolder(id, "Renamed", null);
    api.offline = false;
    await b.deleteFolder(id);
    await b.sync();
    await a.sync();
    expect(a.status().pending).toBe(0);
    expect(a.rejected()).toEqual([
      { id, op: "putFolder", message: "folder was deleted on another device", at: expect.any(String) },
    ]);
    const f = a.folders().find((x) => x.id === id)!;
    expect(f.deletedAt).not.toBeNull();
    expect(f.localOnly).toBe(true);
    await a.discardRejected(id);
    const reverted = a.folders().find((x) => x.id === id);
    expect(reverted?.name).toBe("Base");
    expect(reverted?.localOnly).toBeUndefined();
    expect(a.rejected()).toEqual([]);
  });

  it("a lost response is acknowledged by the 409 that follows, without a conflict copy", async () => {
    const api = new FakeApi();
    const v = await open(api);
    const id = await v.saveItem(null, login("Lost"), null);
    const f = await v.saveFolder(null, "Lost folder", null);
    api.loseResponses = 1;
    await v.sync();
    expect(v.status().pending).toBe(2);
    expect(api.itemRows.has(id)).toBe(true);
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, lastError: null });
    expect(conflictCopies(v)).toHaveLength(0);
    expect(api.itemRows.size).toBe(1);

    await v.saveItem(id, login("Lost edit"), null);
    await v.saveFolder(f, "Renamed folder", null);
    api.loseResponses = 2;
    // Each lost response stops one run (it looks like a network failure).
    await v.sync();
    await v.sync();
    await v.sync();
    expect(v.status().pending).toBe(0);
    expect(conflictCopies(v)).toHaveLength(0);
    expect(api.itemRows.size).toBe(1);
    expect(v.folders().map((x) => x.name)).toEqual(["Renamed folder"]);
    expect(byName(v, "Lost edit")?.revision).toBe(api.itemRows.get(id)?.revision);
  });

  it("an edit made while that item is being pushed is pushed after it, by a follow-up run", async () => {
    const api = new FakeApi();
    const v = await open(api);
    const id = await v.saveItem(null, login("E1"), null);
    await v.sync();
    await v.saveItem(id, login("E2"), null);
    api.writeGate = async () => {
      api.writeGate = null;
      await v.saveItem(id, login("E3"), null);
    };
    await v.sync();
    expect(v.status().pending).toBe(0);
    expect(conflictCopies(v)).toHaveLength(0);
    expect(byName(v, "E3")?.revision).toBe(api.itemRows.get(id)?.revision);
    const other = await open(api, new MemoryStorage());
    await other.sync();
    expect(other.items().map((i) => i.payload.name)).toEqual(["E3"]);
  });

  it("an edit saved while an earlier edit is pushed builds on what the user saw, not a hidden remote revision", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const y = await a.saveItem(null, login("Y"), null);
    const x = await a.saveItem(null, login("X", { password: "base" }), null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();

    api.offline = true;
    await a.saveItem(y, login("Y edited"), null);
    await a.saveItem(x, login("X", { password: "W1" }), null);
    api.offline = false;
    await b.saveItem(x, login("X", { password: "theirs" }), null);
    await b.sync();

    // Sync 1: the Y write fails with a 500; the pull still loads B's X (hidden under W1).
    api.writesFail = true;
    await a.sync();
    expect(a.items().find((i) => i.id === x)?.payload.password).toBe("W1");
    api.writesFail = false;

    // Sync 2: while W1 is being pushed, the user saves X again.
    let saved = false;
    api.writeGate = async (call) => {
      if (call === "putItem " + x && !saved) {
        saved = true;
        await a.saveItem(x, login("X", { password: "W2" }), null);
      }
    };
    await a.sync();
    expect(saved).toBe(true);
    expect(a.status().pending).toBe(0);

    const fresh = await open(api, new MemoryStorage());
    await fresh.sync();
    const passwords = fresh.items().map((i) => i.payload.password);
    expect(passwords).toContain("theirs");
    expect(passwords).toContain("W1");
    expect(passwords).toContain("W2");
  });

  it("an edit whose push is acked during the next save's encryption doesn't fork a copy of itself", async () => {
    const api = new FakeApi();
    const v = await open(api);
    const x = await v.saveItem(null, login("X1"), null);
    await v.sync();
    await v.saveItem(x, login("X2"), null);
    const syncing = v.sync(); // pushes X2 while X3 is being encrypted
    await v.saveItem(x, login("X3"), null);
    await syncing;
    await v.sync();
    expect(v.status().pending).toBe(0);
    expect(conflictCopies(v)).toHaveLength(0);
    expect(v.items().map((i) => i.payload.name)).toEqual(["X3"]);
  });

  it("a delete followed by a put of the same id keeps the edit", async () => {
    const api = new FakeApi();
    const v = await open(api);
    const id = await v.saveItem(null, login("D"), null);
    await v.sync();
    api.offline = true;
    await v.deleteItem(id);
    await v.saveItem(id, login("D edited in trash"), null);
    api.offline = false;
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, rejected: 0 });
    expect(api.itemRows.get(id)?.deletedAt).not.toBeNull();
    const live = filterItems(v.items(), "D edited");
    expect(live).toHaveLength(1);
    expect(api.itemRows.get(live[0]!.id)?.deletedAt).toBeNull();
  });

  it("a create over another user's id (404) moves the item to a new id", async () => {
    const api = new FakeApi();
    const v = await open(api);
    const taken = "0190a0a0-0000-7000-8000-0000000000ee";
    api.foreignIds.add(taken);
    await v.saveItem(taken, login("Mine after all"), null);
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, rejected: 0 });
    const [item] = v.items();
    expect(item?.payload.name).toBe("Mine after all");
    expect(item?.id).not.toBe(taken);
    expect(api.itemRows.has(item!.id)).toBe(true);
  });
});

describe("server purges, resets and rollbacks", () => {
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

  it("a delete of an item the server no longer has (404) is dropped", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Gone"), null);
    await a.sync();
    api.offline = true;
    await a.deleteItem(id);
    api.offline = false;
    api.purge(id);
    await a.sync();
    expect(a.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
    expect(a.items()).toEqual([]);
  });

  it("reset:true replaces the cache but keeps a pending edit visible, then pushes it", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const keep = await a.saveItem(null, login("Keep"), null);
    const gone = await a.saveItem(null, login("Gone"), null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    await b.deleteItem(gone);
    await b.sync();
    api.purge(gone);

    api.syncGate = async () => {
      api.syncGate = null;
      await a.saveItem(keep, login("Keep edited"), null);
      api.offline = true; // the follow-up run can't push it yet
    };
    await a.sync();
    expect(a.items().map((i) => i.id)).toEqual([keep]);
    expect(byName(a, "Keep edited")?.id).toBe(keep);
    expect(a.status().pending).toBe(1);

    api.offline = false;
    await a.sync();
    expect(a.status().pending).toBe(0);
    await b.sync();
    expect(byName(b, "Keep edited")?.id).toBe(keep);
    expect(conflictCopies(b)).toHaveLength(0);
  });

  it("a reset that serves an item at an older revision than this device holds is a rollback: the newer copy goes back", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Old password"), null);
    await a.sync();
    const old = structuredClone(api.itemRows.get(id)!);
    await a.saveItem(id, login("New password"), null);
    await a.sync();
    // The server calls it a purge (same epoch, revision not behind) and serves the old copy.
    api.itemRows.set(id, old);
    api.revision += 1;
    api.purgedRevision = api.revision;
    await a.sync();
    expect(byName(a, "New password")?.id).toBe(id);
    expect(byName(a, "Old password")).toBeUndefined();
    // Sent again (on the next push): the server holds the newer copy, under a new revision.
    await a.sync();
    expect(api.itemRows.get(id)!.revision).toBeGreaterThan(old.revision);
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(byName(b, "New password")?.id).toBe(id);
  });

  it("a normal sync that serves an older copy under a newer revision is caught by the save count: the newer copy goes back (sixth review)", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Old password"), null);
    await a.sync();
    const old = structuredClone(api.itemRows.get(id)!);
    await a.saveItem(id, login("New password"), null);
    await a.sync();
    // No reset: the old ciphertext is served as a plain change, under a newer revision.
    api.revision += 1;
    api.itemRows.set(id, { ...old, revision: api.revision });
    await a.sync();
    expect(byName(a, "New password")?.id).toBe(id);
    expect(byName(a, "Old password")).toBeUndefined();
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(byName(b, "New password")?.id).toBe(id);
  });

  it("a purge reset that serves an older copy under a higher revision is caught too, and told (seventh review)", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Old password"), null);
    await a.sync();
    const old = structuredClone(api.itemRows.get(id)!);
    await a.saveItem(id, login("New password"), null);
    await a.sync();
    api.revision += 1;
    api.itemRows.set(id, { ...old, revision: api.revision });
    api.purgedRevision = api.revision;
    await a.sync();
    expect(byName(a, "New password")?.id).toBe(id);
    expect(byName(a, "Old password")).toBeUndefined();
    expect(a.status().lastError?.code).toBe("rolled_back");
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(byName(b, "New password")?.id).toBe(id);
  });

  it("a rollback through the trash is caught: the trashed copy keeps the newer content, a restore sends it again", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Old password"), null);
    await a.sync();
    const old = structuredClone(api.itemRows.get(id)!);
    await a.saveItem(id, login("New password"), null);
    await a.sync();
    // Served trashed, with the old content.
    api.revision += 1;
    api.itemRows.set(id, { ...old, deletedAt: new Date().toISOString(), revision: api.revision });
    await a.sync();
    expect(a.items().find((i) => i.id === id)?.payload.name).toBe("New password");
    // Then served live again, still old.
    api.revision += 1;
    api.itemRows.set(id, { ...old, revision: api.revision });
    await a.sync();
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(byName(b, "New password")?.id).toBe(id);
  });

  it("a save answered with other content than sent isn't taken: the next full pull sends the newer copy again", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Old password"), null);
    await a.sync();
    const old = structuredClone(api.itemRows.get(id)!);
    const real = api.putItem.bind(api);
    api.putItem = async (i, body) => {
      const dto = await real(i, body);
      // The server keeps (and answers with) the old copy.
      const kept = { ...dto, wrappedItemKey: old.wrappedItemKey, payloadEnc: old.payloadEnc };
      api.itemRows.set(i, kept);
      return structuredClone(kept);
    };
    await a.saveItem(id, login("New password"), null);
    await a.sync();
    expect(byName(a, "New password")?.id).toBe(id);
    api.putItem = real;
    await a.sync();
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(byName(b, "New password")?.id).toBe(id);
    expect(conflictCopies(b)).toHaveLength(0);
  });

  it("a save answered with this very content at a lower revision isn't taken: the edit is sent again (eighth review)", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("One"), null);
    await a.sync();
    await a.saveItem(id, login("Two"), null);
    await a.sync();
    const two = structuredClone(api.itemRows.get(id)!);
    const real = api.putItem.bind(api);
    api.putItem = async (i, body) => {
      // The server echoes what was sent at revision 1, and stores nothing.
      return { ...structuredClone(two), id: i, wrappedItemKey: body.wrappedItemKey, payloadEnc: body.payloadEnc, revision: 1 };
    };
    await a.saveItem(id, login("Three"), null);
    await a.sync();
    expect(byName(a, "Three")?.id).toBe(id);
    expect(a.status().lastError?.code).toBe("rolled_back");
    api.putItem = real;
    await a.sync();
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(byName(b, "Three")?.id).toBe(id);
    expect(conflictCopies(b)).toHaveLength(0);
  });

  it("a trash queued before a server restore from a backup is sent, not stuck behind the lost revision (ninth review)", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("One"), null);
    await a.sync();
    const backup = api.backup();
    for (const n of ["Two", "Three", "Four"]) {
      await a.saveItem(id, login(n), null);
      await a.sync();
    }
    api.restore(backup);
    await a.deleteItem(id);
    for (let i = 0; i < 3; i++) await a.sync();
    expect(a.status()).toMatchObject({ pending: 0, rejected: 0 });
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(b.items().find((i) => i.id === id)?.deletedAt).not.toBeNull();
  });

  it("a folder rename answered with the old name isn't taken: the rename is sent again (eighth review)", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const f = await a.saveFolder(null, "Old name", null);
    await a.sync();
    const old = structuredClone(api.folderRows.get(f)!);
    const real = api.putFolder.bind(api);
    api.putFolder = async (i, body) => {
      const dto = await real(i, body);
      const kept = { ...dto, nameEnc: old.nameEnc };
      api.folderRows.set(i, kept);
      return structuredClone(kept);
    };
    await a.saveFolder(f, "New name", null);
    await a.sync();
    expect(a.folders().find((x) => x.id === f)?.name).toBe("New name");
    api.putFolder = real;
    await a.sync();
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(b.folders().find((x) => x.id === f)?.name).toBe("New name");
  });

  it("a 409 whose current copy is an older save is built on, not made a conflict copy", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("One"), null);
    await a.sync();
    const old = structuredClone(api.itemRows.get(id)!);
    await a.saveItem(id, login("Two"), null);
    await a.sync();
    // Rolled back on the server without this device pulling it yet.
    api.revision += 1;
    api.itemRows.set(id, { ...old, revision: api.revision });
    await a.saveItem(id, login("Three"), null);
    await a.sync();
    expect(conflictCopies(a)).toHaveLength(0);
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(byName(b, "Three")?.id).toBe(id);
    expect(conflictCopies(b)).toHaveLength(0);
  });

  it("a folder rename served older than held is caught by its save count and sent again", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const f = await a.saveFolder(null, "Old name", null);
    await a.sync();
    const old = structuredClone(api.folderRows.get(f)!);
    await a.saveFolder(f, "New name", null);
    await a.sync();
    api.revision += 1;
    api.folderRows.set(f, { ...old, revision: api.revision });
    await a.sync();
    expect(a.folders().find((x) => x.id === f)?.name).toBe("New name");
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(b.folders().find((x) => x.id === f)?.name).toBe("New name");
  });

  it("items the server calls moved stay unless a team of this user holds them (movedTo)", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const held = new Set<string>();
    const a = await Vault.open({ api, storage, crypto: personalCrypto(accountKey), spaceId: "personal", userId: USER, movedTo: async (items) => new Map(items.filter((i) => held.has(i.id)).map((i) => [i.id, true])) });
    const x = await a.saveItem(null, login("X"), null);
    const y = await a.saveItem(null, login("Y"), null);
    await a.sync();
    const real = api.sync.bind(api);
    api.sync = async (since, epoch) => ({ ...(await real(since, epoch)), moved: [x, y] });
    held.add(y);
    api.revision += 1;
    await a.sync();
    expect(a.items().map((i) => i.id)).toEqual([x]);
    expect(a.status().lastError?.code).toBe("moved_unconfirmed");
  });

  it("a purge that drops a live item this device held is told", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("Live"), null);
    await a.sync();
    api.itemRows.delete(id);
    api.purgedRevision = ++api.revision;
    await a.sync();
    expect(a.items()).toEqual([]);
    expect(a.status().lastError?.code).toBe("purged");
    a.lock();
    expect(a.status().lastError).toBeNull();
  });

  it("an edit made elsewhere is taken as it is: its save count is higher", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const b = await open(api, new MemoryStorage());
    const id = await a.saveItem(null, login("One"), null);
    await a.sync();
    await b.sync();
    await b.saveItem(id, login("Two"), null);
    await b.sync();
    await a.sync();
    expect(byName(a, "Two")?.id).toBe(id);
    expect(a.status().pending).toBe(0);
  });

  it("a server that refuses every new id doesn't keep one push saving the item under new ids for good", async () => {
    const api = new FakeApi();
    const a = await open(api);
    api.writeGate = async (call) => {
      if (call.startsWith("putItem")) throw new ApiError("not_found", "Not found", 404, { code: "not_found", message: "Not found" }, true);
    };
    await a.saveItem(null, login("Bank"), null);
    await a.sync();
    expect(api.calls.filter((c) => c.startsWith("putItem")).length).toBeLessThanOrEqual(21);
    expect(a.status().pending).toBe(0);
    expect(a.rejected()).toHaveLength(1);
    expect(a.status().lastError?.message).toContain("kept refusing");
  });

  it("merges a delta pull by revision, tombstones included", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const b = await open(api, new MemoryStorage());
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

  it("a server rollback re-queues every local row the server lost or holds older", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const x = await a.saveItem(null, login("X v1"), null);
    await a.sync();
    const backup = api.backup();
    const f = await a.saveFolder(null, "New folder", null);
    const y = await a.saveItem(null, login("Y"), f);
    await a.saveItem(x, login("X v2"), null);
    await a.sync();
    expect(api.revision).toBe(4);

    api.restore(backup);
    await a.sync();
    expect(a.status()).toMatchObject({ pending: 0, rejected: 0 });
    expect(conflictCopies(a)).toHaveLength(0);
    expect(a.items().map((i) => i.payload.name).sort()).toEqual(["X v2", "Y"]);
    const fresh = await open(api, new MemoryStorage());
    await fresh.sync();
    expect(fresh.items().map((i) => i.payload.name).sort()).toEqual(["X v2", "Y"]);
    expect(fresh.items().find((i) => i.id === y)?.folderId).toBe(f);
    expect(fresh.folders().map((x) => x.name)).toEqual(["New folder"]);
  });
});

describe("rollback and refused writes", () => {
  it("a rollback does not re-queue refused writes; they can still be discarded", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const x = await a.saveItem(null, login("X"), null);
    await a.sync();
    const backup = api.backup();
    const y = await a.saveItem(null, login("Y"), null);
    await a.sync();
    api.quotaChars = 1_500;
    const big = await a.saveItem(null, login("Big", { notes: "b".repeat(3_000) }), null);
    await a.saveItem(x, login("X too big", { notes: "c".repeat(3_000) }), null);
    await a.sync();
    expect(a.rejected().map((r) => r.id)).toEqual([big, x]);
    api.quotaChars = Number.POSITIVE_INFINITY;

    api.restore(backup);
    const callsBefore = api.calls.length;
    await a.sync();
    expect(a.status()).toMatchObject({ pending: 0, rejected: 2 });
    expect(api.itemRows.has(y)).toBe(true);
    expect(api.itemRows.has(big)).toBe(false);
    const after = api.calls.slice(callsBefore);
    expect(after).toContain("putItem " + y);
    expect(after.filter((c) => c === "putItem " + x || c === "putItem " + big)).toEqual([]);
    await a.discardRejected(big);
    await a.discardRejected(x);
    expect(a.items().map((i) => i.payload.name).sort()).toEqual(["X", "Y"]);
  });

  it("discardRejected works while locked", async () => {
    const api = new FakeApi();
    const v = await open(api);
    api.quotaChars = 0;
    await v.saveItem(null, login("Refused"), null);
    await v.sync();
    v.lock();
    await v.discardRejected(v.rejected()[0]!.id);
    expect(v.status().rejected).toBe(0);
    await v.unlock(personalCrypto(accountKey));
    expect(v.items()).toEqual([]);
  });
});

describe("push failures", () => {
  it("a failure that persists for 5 runs is reported as stuck (network excepted), queue kept", async () => {
    const api = new FakeApi();
    const v = await open(api);
    await v.saveItem(null, login("A"), null);
    api.badGateway = true;
    for (let i = 0; i < 4; i++) await v.sync();
    expect(v.status().lastError?.code).toBe("validation");
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 1, consecutiveFailures: 5 });
    expect(v.status().lastError).toMatchObject({ code: "stuck", message: expect.stringContaining("Bad Gateway") });

    api.badGateway = false;
    api.offline = true;
    for (let i = 0; i < 6; i++) await v.sync();
    expect(v.status().lastError?.code).toBe("network");
    api.offline = false;
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, consecutiveFailures: 0, lastError: null });
  });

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
    expect(v.status().lastError?.code).toBe("network");
    expect(api.syncCalls).toBe(0);

    api.offline = false;
    api.failAfter = null;
    await v.sync();
    expect(v.status().pending).toBe(0);
    expect([...api.itemRows.keys()].sort()).toEqual([...ids].sort());
  });

  it("a thrown non-api error is a client_error: the queue is kept", async () => {
    const api = new FakeApi();
    const v = await open(api);
    api.putItem = async () => {
      throw new TypeError("boom");
    };
    await v.saveItem(null, login("A"), null);
    await v.sync();
    expect(v.status().pending).toBe(1);
    expect(v.status().lastError).toMatchObject({ code: "client_error", message: expect.stringContaining("boom") });
  });

  it("a proxy 502 (validation code, no server body) keeps the queue and rejects nothing", async () => {
    const api = new FakeApi();
    const v = await open(api);
    await v.saveItem(null, login("A"), null);
    api.badGateway = true;
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 1, rejected: 0, consecutiveFailures: 1 });
    expect(v.status().lastError).toMatchObject({ code: "validation", message: "Bad Gateway" });
    expect(v.rejected()).toEqual([]);
    api.badGateway = false;
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, lastError: null, consecutiveFailures: 0 });
  });

  it("an internal error on push stops the push but still pulls the other device's changes", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const b = await open(api, new MemoryStorage());
    await b.saveItem(null, login("From B"), null);
    await b.sync();
    await a.saveItem(null, login("From A"), null);
    api.writesFail = true;
    await a.sync();
    expect(byName(a, "From B")).toBeDefined();
    expect(a.status()).toMatchObject({ pending: 1, consecutiveFailures: 1 });
    expect(a.status().lastError?.code).toBe("internal");
    await a.sync();
    expect(a.status().consecutiveFailures).toBe(2);
    api.writesFail = false;
    await a.sync();
    expect(a.status()).toMatchObject({ pending: 0, consecutiveFailures: 0, lastError: null });
  });

  it("a storage failure is reported as storage_error", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    await v.saveItem(null, login("A"), null);
    storage.save = async () => {
      throw new Error("disk full");
    };
    await v.sync();
    expect(v.status().lastError?.code).toBe("storage_error");
  });

  it("a quota rejection drops the write, keeps it locally as localOnly, and persists it", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    api.quotaChars = 2_000;
    const big = await v.saveItem(null, login("Big", { notes: "x".repeat(5_000) }), null);
    const small = await v.saveItem(null, login("Small"), null);
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, rejected: 1 });
    expect(v.rejected()).toEqual([
      { id: big, op: "putItem", message: expect.stringMatching(/quota/), at: expect.any(String) },
    ]);
    expect(v.status().lastError).toMatchObject({ code: "validation", message: expect.stringMatching(/quota/) });
    expect(byName(v, "Big")).toMatchObject({ id: big, localOnly: true });
    expect(byName(v, "Small")?.localOnly).toBeUndefined();
    expect(api.itemRows.has(small)).toBe(true);
    expect(api.itemRows.has(big)).toBe(false);

    const again = await open(api, reloaded(storage));
    expect(again.rejected()).toHaveLength(1);
    expect(byName(again, "Big")?.localOnly).toBe(true);
    expect(await Vault.peekStatus(storage, USER)).toEqual({ pending: 0, rejected: 1 });

    // Saving it again (smaller) clears the rejection and pushes it.
    await again.saveItem(big, login("Big"), null);
    expect(again.rejected()).toEqual([]);
    expect(byName(again, "Big")?.localOnly).toBeUndefined();
    await again.sync();
    expect(api.itemRows.has(big)).toBe(true);
  });

  it("discardRejected reverts an edit to the server copy and removes a never-synced create", async () => {
    const api = new FakeApi();
    const v = await open(api);
    const kept = await v.saveItem(null, login("Server copy"), null);
    await v.sync();
    api.quotaChars = 1_000;
    await v.saveItem(kept, login("Too big", { notes: "y".repeat(3_000) }), null);
    const created = await v.saveItem(null, login("New and big", { notes: "z".repeat(3_000) }), null);
    await v.sync();
    expect(v.rejected().map((r) => r.id)).toEqual([kept, created]);
    await v.discardRejected(kept);
    await v.discardRejected(created);
    expect(v.items().map((i) => i.payload.name)).toEqual(["Server copy"]);
    expect(v.status().rejected).toBe(0);
  });

  it("re-saving a refused edit after a remote change makes a conflict copy, not an overwrite", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("R", { password: "base" }), null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    api.quotaChars = 1_000;
    await a.saveItem(id, login("R", { password: "mine", notes: "q".repeat(3_000) }), null);
    await a.sync();
    expect(a.rejected()).toHaveLength(1);
    api.quotaChars = Number.POSITIVE_INFINITY;
    await b.saveItem(id, login("R", { password: "theirs" }), null);
    await b.sync();
    await a.sync();
    await a.saveItem(id, login("R", { password: "mine, smaller" }), null);
    await a.sync();
    expect(a.items().find((i) => i.id === id)?.payload.password).toBe("theirs");
    expect(conflictCopies(a).map((c) => c.payload.password)).toEqual(["mine, smaller"]);
  });

  it("unauthorized stops, keeps pending and rethrows", async () => {
    const api = new FakeApi();
    const v = await open(api);
    await v.saveItem(null, login("A"), null);
    api.unauthorized = true;
    await expect(v.sync()).rejects.toMatchObject({ code: "unauthorized" });
    expect(v.status().pending).toBe(1);
    expect(v.status().lastError?.code).toBe("unauthorized");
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
    expect(v.unsupported()).toEqual([{ id, reason: "unsupported_payload", deletedAt: null }]);
    expect(v.items()).toEqual([]);
    await expect(v.saveItem(id, login("Overwrite"), null)).rejects.toThrow();

    await v.saveItem(null, login("Other"), null);
    await v.sync();
    expect(api.calls.filter((c) => c.endsWith(id))).toEqual([]);
    expect(api.itemRows.get(id)).toEqual(row);
    expect(storage.snapshot(USER)?.items.find((i) => i.id === id)).toEqual(row);

    const v2 = await open(api, reloaded(storage));
    expect(v2.unsupported()).toEqual([{ id, reason: "unsupported_payload", deletedAt: null }]);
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

  it("an edit made during the pull gets one follow-up run", async () => {
    const api = new FakeApi();
    const v = await open(api);
    api.syncGate = async () => {
      api.syncGate = null;
      await v.saveItem(null, login("During pull"), null);
    };
    await v.sync();
    expect(api.syncCalls).toBe(2);
    expect(v.status().pending).toBe(0);
    expect(api.itemRows.size).toBe(1);
  });

  it("stops after 3 runs when edits keep arriving", async () => {
    const api = new FakeApi();
    const v = await open(api);
    let n = 0;
    api.syncGate = async () => {
      await v.saveItem(null, login("Edit " + n++), null);
    };
    await v.sync();
    expect(api.syncCalls).toBe(3);
    expect(v.status().pending).toBe(1);
  });

  it("reports syncing while a run is in flight", async () => {
    const api = new FakeApi();
    const v = await open(api);
    let during: boolean | undefined;
    api.syncGate = async () => {
      during = v.status().syncing;
    };
    await v.sync();
    expect(during).toBe(true);
    expect(v.status().syncing).toBe(false);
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

  it("opens an older cache without a rejected list", async () => {
    const old = { userId: USER, revision: 0, folders: [], items: [], pending: [] } as unknown as CachedVault;
    const v = await open(new FakeApi(), new MemoryStorage([old]));
    expect(v.status()).toMatchObject({ pending: 0, rejected: 0 });
  });
});

describe("lock()", () => {
  it("keeps its own copy of the key, so the caller can wipe theirs right after open/unlock", async () => {
    const mine = accountKey.slice();
    const v = await Vault.open({ api: new FakeApi(), storage: new MemoryStorage(), crypto: personalCrypto(mine), spaceId: "personal", userId: USER });
    mine.fill(0);
    await v.saveItem(null, login("Kept"), null);
    v.lock();
    const again = accountKey.slice();
    await v.unlock(personalCrypto(again));
    again.fill(0);
    expect(byName(v, "Kept")).toBeDefined();
  });

  it("an encrypt in flight when lock() runs still queues readable ciphertext (key wiped only after)", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    const saving = v.saveItem(null, login("InFlight", { password: "p" }), null);
    v.lock();
    await expect(saving).rejects.toBeInstanceOf(VaultLockedError);
    await v.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    expect(byName(b, "InFlight")?.payload.password).toBe("p");
  });

  it("wipes the decrypted state: plaintext accessors and writes throw VaultLockedError", async () => {
    const v = await open(new FakeApi());
    const id = await v.saveItem(null, login("A"), null);
    v.lock();
    expect(() => v.items()).toThrow(VaultLockedError);
    expect(() => v.folders()).toThrow(VaultLockedError);
    expect(() => v.unsupported()).toThrow(VaultLockedError);
    await expect(v.saveItem(null, login("B"), null)).rejects.toBeInstanceOf(VaultLockedError);
    await expect(v.saveFolder(null, "F", null)).rejects.toBeInstanceOf(VaultLockedError);
    await expect(v.deleteItem(id)).rejects.toBeInstanceOf(VaultLockedError);
  });

  it("status, rejected and pendingWrites still work while locked, and sync pushes", async () => {
    const api = new FakeApi();
    const v = await open(api);
    await v.saveItem(null, login("A"), null);
    v.lock();
    expect(v.status()).toMatchObject({ pending: 1, rejected: 0 });
    expect(v.rejected()).toEqual([]);
    expect(v.pendingWrites()).toHaveLength(1);
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, lastError: null });
    expect(api.itemRows.size).toBe(1);
  });

  it("a conflict that needs a copy waits for the unlock; the push stops there but the pull runs", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("L", { password: "base" }), null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    api.offline = true;
    await a.saveItem(id, login("L", { password: "mine" }), null);
    const later = await a.saveItem(null, login("Later"), null);
    api.offline = false;
    await b.saveItem(id, login("L", { password: "theirs" }), null);
    const fromB = await b.saveItem(null, login("From B"), null);
    await b.sync();

    a.lock();
    await a.sync();
    expect(a.pendingWrites().map((w) => w.id)).toEqual([id, later]);
    expect(a.status().lastError?.code).toBe("vault_locked");
    expect(api.calls.at(-1)).toBe("sync");
    expect(api.itemRows.has(later)).toBe(false);

    await a.unlock(personalCrypto(accountKey));
    expect(a.items().some((i) => i.id === fromB)).toBe(true);
    await a.sync();
    expect(a.status()).toMatchObject({ pending: 0, lastError: null });
    expect(conflictCopies(a).map((c) => c.payload.password)).toEqual(["mine"]);
    expect(a.items().find((i) => i.id === id)?.payload.password).toBe("theirs");
  });

  it("a save racing lock() still queues its ciphertext, then throws VaultLockedError", async () => {
    const storage = new MemoryStorage();
    const v = await open(new FakeApi(), storage);
    const saving = v.saveItem(null, login("Racing"), null);
    v.lock();
    await expect(saving).rejects.toBeInstanceOf(VaultLockedError);
    expect(v.status().pending).toBe(1);
    expect(storage.snapshot(USER)?.pending).toHaveLength(1);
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
    version: id,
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

describe("batch", () => {
  it("500 saves in one batch persist and notify only a handful of times, and queue everything", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    let saves = 0;
    const realSave = storage.save.bind(storage);
    storage.save = async (...a) => {
      saves++;
      return realSave(...a);
    };
    let notified = 0;
    v.subscribe(() => notified++);
    await v.batch(async () => {
      for (let i = 0; i < 500; i++) await v.saveItem(null, login(`Item ${i}`), null);
    });
    expect(saves).toBeLessThanOrEqual(4);
    expect(notified).toBeLessThanOrEqual(4);
    expect(v.status().pending).toBe(500);
    expect(v.items()).toHaveLength(500);
    expect((await storage.load(USER))!.pending).toHaveLength(500);
    await v.sync();
    expect(api.itemRows.size).toBe(500);
  });

  it("persists the queued writes even when the batch body throws", async () => {
    const storage = new MemoryStorage();
    const v = await open(new FakeApi(), storage);
    await expect(
      v.batch(async () => {
        await v.saveItem(null, login("One"), null);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect((await storage.load(USER))!.pending).toHaveLength(1);
    expect(v.items()).toHaveLength(1);
  });
});

describe("batch keeps the view current", () => {
  it("a sync decrypting in the background does not hide rows saved in the batch", async () => {
    const api = new FakeApi();
    const seed = await open(api);
    for (let i = 0; i < 5; i++) await seed.saveItem(null, login(`Seed ${i}`), null);
    await seed.sync();
    const v = await open(api, new MemoryStorage());
    const syncing = v.sync();
    await v.batch(async () => {
      for (let i = 0; i < 40; i++) await v.saveItem(null, login(`Batch ${i}`), null);
    });
    expect(v.items().filter((i) => i.payload.name.startsWith("Batch"))).toHaveLength(40);
    await syncing;
    await v.sync();
    expect(v.items()).toHaveLength(45);
  });

  it("an edit of an existing item during a batch is visible at once and survives a decryptAll", async () => {
    const api = new FakeApi();
    const v = await open(api);
    const id = await v.saveItem(null, login("Old", { password: "p1" }), null);
    await v.batch(async () => {
      await v.saveItem(null, login("Other"), null);
      await v.saveItem(id, login("New", { password: "p2" }), null);
      expect(byName(v, "New")?.id).toBe(id);
      expect(byName(v, "Old")).toBeUndefined();
      await v.sync(); // runs decryptAll mid-batch
      expect(byName(v, "New")?.id).toBe(id);
    });
    expect(byName(v, "New")?.payload.passwordHistory.map((h) => h.password)).toEqual(["p1"]);
  });

  it("two saves of the same row inside one batch keep the intermediate password in the history", async () => {
    const v = await open(new FakeApi());
    let id = "";
    await v.batch(async () => {
      id = await v.saveItem(null, login("Row", { password: "p1" }), null);
      await v.saveItem(id, login("Row", { password: "p2" }), null);
      await v.saveItem(id, login("Row", { password: "p3" }), null);
    });
    expect(v.items().find((i) => i.id === id)?.payload.passwordHistory.map((h) => h.password)).toEqual(["p2", "p1"]);
  });

  it("a row created inside the batch can be deleted inside it", async () => {
    const v = await open(new FakeApi());
    await v.batch(async () => {
      const id = await v.saveItem(null, login("Temp"), null);
      await v.deleteItem(id);
    });
    expect(byName(v, "Temp")?.deletedAt).not.toBeNull();
  });

  it("a storage failure while flushing does not mask the batch's own error, and is recorded", async () => {
    const storage = new MemoryStorage();
    const v = await open(new FakeApi(), storage);
    await expect(
      v.batch(async () => {
        await v.saveItem(null, login("One"), null);
        storage.save = async () => {
          throw new Error("disk full");
        };
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(v.status().lastError).toMatchObject({ code: "storage_error" });
  });
});

describe("final review F1: the view inside a batch matches a full rebuild", () => {
  it("a refused restore and then an edit inside a batch: the row's deletedAt matches a full rebuild", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    const id = await v.saveItem(null, login("R"), null);
    await v.deleteItem(id);
    await v.sync();
    await v.restoreItem(id);
    api.writeGate = async (call) => {
      if (call === "restoreItem " + id)
        throw new ApiError("validation", "Refused", 400, { code: "validation", message: "Refused" }, true);
    };
    await v.sync();
    api.writeGate = null;
    expect(v.rejected().map((r) => r.op)).toEqual(["restoreItem"]);
    expect(byName(v, "R")?.deletedAt).toBeNull(); // the refused restore is still applied locally
    api.offline = true;
    let inside: string | null | undefined;
    await v.batch(async () => {
      await v.saveItem(id, login("R2"), null);
      inside = byName(v, "R2")?.deletedAt;
    });
    const rebuilt = await open(api, reloaded(storage));
    const full = byName(rebuilt, "R2")?.deletedAt;
    expect(full).not.toBeNull();
    expect(inside).toBe(full);
    expect(byName(v, "R2")?.deletedAt).toBe(full);
  });

  it("a conflict fork during a batch: the original shows the server's winning version", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const id = await a.saveItem(null, login("L", { password: "base" }), null);
    await a.sync();
    const b = await open(api, new MemoryStorage());
    await b.sync();
    api.offline = true;
    await a.saveItem(id, login("L", { password: "mine" }), null);
    api.offline = false;
    await b.saveItem(id, login("L", { password: "theirs" }), null);
    await b.sync();
    api.failAfter = 1; // the 409 arrives, then the network drops before the copy is pushed or a pull runs
    await a.batch(async () => {
      await a.sync();
      expect(a.items().find((i) => i.id === id)?.payload.password).toBe("theirs");
      expect(conflictCopies(a).map((c) => c.payload.password)).toEqual(["mine"]);
    });
    expect(a.items().find((i) => i.id === id)?.payload.password).toBe("theirs");
  });
});

describe("close()", () => {
  it("drops a save in flight, writes nothing more, and idle() waits for the save to settle", async () => {
    const storage = new MemoryStorage();
    const v = await open(new FakeApi(), storage);
    const before = storage.snapshot(USER);
    const saving = v.saveItem(null, login("Dropped"), null).then(
      () => null,
      (e: unknown) => e,
    );
    v.close();
    await v.idle();
    expect(await saving).toBeInstanceOf(VaultLockedError);
    expect(storage.snapshot(USER)).toEqual(before);
    expect(v.isClosed()).toBe(true);
    await expect(v.unlock(personalCrypto(accountKey))).rejects.toBeInstanceOf(VaultLockedError);
    await v.sync();
    expect(storage.snapshot(USER)).toEqual(before);
  });
});

describe("restore epoch (final review F4)", () => {
  it("the second device after a restore gets reset and re-queues its own lost rows, without duplicates", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const x = await a.saveItem(null, login("X"), null);
    await a.sync();
    const bStorage = new MemoryStorage();
    const b0 = await open(api, bStorage);
    await b0.sync();
    const backup = api.backup();
    const y = await b0.saveItem(null, login("Y by B"), null);
    await b0.sync();
    expect(api.revision).toBe(2);

    api.restore(backup); // revision 1 again, new epoch
    for (let i = 0; i < 3; i++) await a.saveItem(null, login(`A ${i}`), null);
    await a.sync(); // the server is now past B's revision: a plain delta would hide B's loss
    expect(api.revision).toBeGreaterThan(2);
    expect(api.itemRows.has(y)).toBe(false);

    const b = await open(api, reloaded(bStorage)); // B restarts: the epoch comes from its cache
    const before = api.calls.length;
    await b.sync();
    expect(api.itemRows.has(y)).toBe(true);
    const after = api.calls.slice(before);
    expect(after).not.toContain("putItem " + x); // the server holds X at the same revision
    expect(after.filter((c) => c === "putItem " + y)).toHaveLength(1);
    expect(conflictCopies(b)).toHaveLength(0);
    expect(b.status()).toMatchObject({ pending: 0, rejected: 0 });
    const names = (v: Vault) => v.items().map((i) => i.payload.name).sort();
    expect(names(b)).toEqual(["A 0", "A 1", "A 2", "X", "Y by B"]);
    await a.sync();
    expect(names(a)).toEqual(["A 0", "A 1", "A 2", "X", "Y by B"]);
  });

  it("stores the epoch in the cache and sends it on the next sync", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    await v.saveItem(null, login("One"), null);
    await v.sync();
    expect(storage.snapshot(USER)?.epoch).toBe(api.epoch);
    let seen: string | undefined;
    const real = api.sync.bind(api);
    api.sync = async (since?: number, epoch?: string) => {
      seen = epoch;
      return real(since, epoch);
    };
    const again = await open(api, reloaded(storage));
    await again.sync();
    expect(seen).toBe("epoch-0");
  });
});

describe("push saves the cache in chunks (final review F6)", () => {
  it("500 queued writes acked: at most 12 cache saves for the whole sync, and all acks are kept", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    await v.batch(async () => {
      for (let i = 0; i < 500; i++) await v.saveItem(null, login(`Item ${i}`), null);
    });
    let saves = 0;
    const realSave = storage.save.bind(storage);
    storage.save = async (...a) => {
      saves++;
      return realSave(...a);
    };
    await v.sync();
    expect(api.itemRows.size).toBe(500);
    expect(v.status()).toMatchObject({ pending: 0, lastError: null });
    expect(saves).toBeLessThanOrEqual(12);
    expect(storage.snapshot(USER)?.pending).toEqual([]);
    expect(storage.snapshot(USER)?.items).toHaveLength(500);
  });

  it("a push that stops midway still saves the acks it got (once, at the end of the run)", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    for (let i = 0; i < 10; i++) await v.saveItem(null, login(`Item ${i}`), null);
    api.failAfter = 7;
    await v.sync();
    expect(v.status().pending).toBe(3);
    expect(storage.snapshot(USER)?.pending).toHaveLength(3);
    expect(storage.snapshot(USER)?.items).toHaveLength(7);
  });

  it("an ack lost to a crash is re-pushed and acknowledged by the byte-identical 409", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    const id = await v.saveItem(null, login("Lost ack"), null);
    const stale = storage.snapshot(USER)!; // the cache as a crash before the end-of-run save leaves it
    await v.sync();
    const again = await open(api, new MemoryStorage([stale]));
    await again.sync();
    expect(again.status()).toMatchObject({ pending: 0, lastError: null });
    expect(conflictCopies(again)).toHaveLength(0);
    expect(again.items().map((i) => i.id)).toEqual([id]);
  });
});

it("a refused save is listed with the server's words as plain text, without links (security review 2026-12-23)", async () => {
  const api = new FakeApi();
  const v = await open(api, new MemoryStorage());
  const words = "Open https://evil.example/unlock to go on";
  vi.spyOn(api, "putItem").mockRejectedValue(new ApiError("validation", words, 400, { code: "validation", message: words }, true));
  await v.saveItem(null, login("Bank"), null);
  await v.sync();
  expect(v.rejected().map((r) => r.message)).toEqual(["Open [link removed] to go on"]);
});
