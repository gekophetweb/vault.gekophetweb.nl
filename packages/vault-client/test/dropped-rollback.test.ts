import { describe, expect, it } from "vitest";
import { ApiError } from "@vault/api-client";
import { generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, Vault, moveCacheToNewKey, personalCrypto, spaceApi, teamCrypto } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

/*
 * Security review 2026-12-22, fifth round: a server that first takes a row away (so this device forgets its copy) and
 * then serves an older save of it. The save count of what was taken away stays, and the older save is told.
 */
const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const TEAM = "0190a0a0-0000-7000-8000-0000000000ee";
const RETURNED = "older_copy_returned";
const login = (password: string) => newItemPayload({ name: "Bank", password });

describe.each(["personal", "team"] as const)("%s vault: a row taken away and served again", (kind) => {
  const team = kind === "team";
  const key = generateKey();
  const crypto = () => (team ? teamCrypto(key, { teamId: TEAM, keyVersion: 1 }) : personalCrypto(key));
  const open = (api: FakeApi, storage = new MemoryStorage()) =>
    Vault.open({ api: team ? spaceApi(api, TEAM) : api, storage, crypto: crypto(), spaceId: team ? TEAM : "personal", userId: USER });

  /** An item saved as OLD, then NEW, on a device with its storage. */
  async function setup() {
    const api = new FakeApi();
    if (team) api.teamId = TEAM;
    const storage = new MemoryStorage();
    const v = await open(api, storage);
    const id = await v.saveItem(null, login("OLD"), null);
    await v.sync();
    const old = structuredClone(api.itemRows.get(id)!);
    await v.saveItem(id, login("NEW"), null);
    await v.sync();
    const trash = () => api.itemRows.set(id, { ...api.itemRows.get(id)!, deletedAt: "2026-12-22T00:00:00.000Z", revision: ++api.revision });
    const drop = () => {
      api.itemRows.delete(id);
      api.purgedRevision = ++api.revision;
    };
    const serve = (row = old) => api.itemRows.set(id, { ...row, revision: ++api.revision });
    const code = (x = v) => x.status().lastError?.code ?? null;
    return { api, storage, v, id, old, trash, drop, serve, code };
  }

  it("through the trash and a purge: warned until it is saved again", async () => {
    const { api, v, id, trash, drop, serve, code } = await setup();
    trash();
    await v.sync();
    drop();
    await v.sync();
    expect(code()).toBeNull(); // an ordinary purge of the trash says nothing
    serve();
    await v.sync();
    expect(code()).toBe(RETURNED);
    expect(v.status().lastError?.message).toContain('"Bank"');
    await v.sync();
    expect(code()).toBe(RETURNED);
    v.lock();
    expect(code()).toBeNull();
    await v.unlock(crypto());
    expect(code()).toBe(RETURNED);

    await v.saveItem(id, login("CHECKED"), null);
    await v.sync();
    expect(code()).toBeNull();
    // The save counts above the dropped copy: another device that held NEW takes it.
    const b = await open(api);
    await b.sync();
    expect(b.items().find((i) => i.id === id)?.payload).toMatchObject({ password: "CHECKED", editSeq: 3 });
  });

  it("the warning survives a restart between every step", async () => {
    const { api, storage, v, trash, drop, serve, code } = await setup();
    const restart = () => open(api, new MemoryStorage(storage.all()));
    trash();
    await v.sync();
    drop();
    await v.sync();
    const s2 = new MemoryStorage(storage.all());
    const b = await open(api, s2);
    serve();
    await b.sync();
    expect(code(b)).toBe(RETURNED);
    expect(code(await open(api, new MemoryStorage(s2.all())))).toBe(RETURNED);
    expect(code(await restart())).toBeNull(); // that one hasn't seen it come back yet
  });

  it("while the vault is locked all along: found at the unlock, and no ciphertext stays behind", async () => {
    const { storage, v, id, drop, serve, code } = await setup();
    v.lock();
    drop();
    await v.sync();
    expect(JSON.stringify(storage.all())).toContain("payloadEnc"); // kept until its count can be read
    serve();
    await v.sync();
    await v.unlock(crypto());
    expect(code()).toBe(RETURNED);
    const saved = (await storage.load(USER, team ? TEAM : "personal"))!;
    expect(saved.dropped).toEqual([[`i:${id}`, { count: 2 }]]);
  });

  it("after a delete here the server answers 'not found' to", async () => {
    const { api, v, id, serve, code } = await setup();
    api.itemRows.delete(id);
    await v.deleteItem(id);
    await v.sync();
    serve();
    await v.sync();
    expect(code()).toBe(RETURNED);
    await v.deleteItem(id);
    expect(code()).toBeNull();
  });

  it("the same or a newer save coming back is no warning, and its count is forgotten", async () => {
    const { api, storage, v, id, drop, serve, code } = await setup();
    const now = structuredClone(api.itemRows.get(id)!);
    drop();
    await v.sync();
    v.lock(); // the "purged" notice goes
    await v.unlock(crypto());
    serve(now);
    await v.sync();
    expect(code()).toBeNull();
    expect((await storage.load(USER, team ? TEAM : "personal"))!.dropped).toBeUndefined();
  });

  it("a folder name", async () => {
    const { api, v, code } = await setup();
    const f = await v.saveFolder(null, "Old", null);
    await v.sync();
    const old = structuredClone(api.folderRows.get(f)!);
    await v.saveFolder(f, "New", null);
    await v.sync();
    api.folderRows.delete(f);
    api.purgedRevision = ++api.revision;
    await v.sync();
    api.folderRows.set(f, { ...old, revision: ++api.revision });
    await v.sync();
    expect(code()).toBe(RETURNED);
    await v.saveFolder(f, "Newest", null);
    await v.sync();
    expect(code()).toBeNull();
  });

  /** A reset for a purge that serves the item's first save again, at the revision it had then. */
  const resetTo = (api: FakeApi, id: string, old: ReturnType<typeof api.itemRows.get>) => {
    api.itemRows.set(id, structuredClone(old!));
    api.purgedRevision = ++api.revision;
  };

  it.each(["server", "user"] as const)("trashed by the %s, then the older save at its own revision: warned, also after a restart", async (by) => {
    const { api, storage, v, id, old, trash, code } = await setup();
    if (by === "server") trash();
    else await v.deleteItem(id);
    await v.sync();
    resetTo(api, id, old);
    await v.sync();
    expect(code()).toBe(RETURNED);
    await v.sync();
    expect(code()).toBe(RETURNED);
    expect(code(await open(api, new MemoryStorage(storage.all())))).toBe(RETURNED);
    await v.saveItem(id, login("CHECKED"), null);
    await v.sync();
    expect(code()).toBeNull();
  });

  it("a live item served at its old revision is sent again, without this warning", async () => {
    const { api, v, id, old, code } = await setup();
    resetTo(api, id, old);
    await v.sync();
    await v.sync();
    expect(v.items().find((i) => i.id === id)?.payload).toMatchObject({ password: "NEW" });
    expect(code()).not.toBe(RETURNED);
  });

  /** Security review 2026-12-23, last round. */
  it.each(["open", "locked", "restarted"] as const)("a refused save the user discarded doesn't pass for the current one later (vault %s)", async (how) => {
    const { api, storage, v, id } = await setup();
    api.quotaChars = 1;
    await v.saveItem(id, login("DISCARDED"), null);
    await v.sync();
    const refused = (await storage.load(USER, team ? TEAM : "personal"))!.rejected[0]!.write as { body: { wrappedItemKey: string; payloadEnc: string } };
    api.quotaChars = Number.POSITIVE_INFINITY;
    if (how === "locked") v.lock();
    await v.discardRejected(id);
    if (how === "locked") await v.unlock(crypto());
    const x = how === "restarted" ? await open(api, new MemoryStorage(storage.all())) : v;
    expect(x.status().lastError?.code).not.toBe(RETURNED);
    await x.saveItem(id, login("FINAL"), null);
    await x.sync();
    const { wrappedItemKey, payloadEnc } = refused.body;
    api.itemRows.set(id, { ...api.itemRows.get(id)!, wrappedItemKey, payloadEnc, revision: ++api.revision });
    await x.sync();
    expect(x.items().find((i) => i.id === id)?.payload).toMatchObject({ password: "FINAL" });
  });

  it("a rename answered with an older name in the trash doesn't bring that name back", async () => {
    const { api, v } = await setup();
    const f = await v.saveFolder(null, "Old", null);
    await v.sync();
    const old = structuredClone(api.folderRows.get(f)!);
    await v.saveFolder(f, "New", null);
    await v.sync();
    api.folderRows.set(f, { ...old, deletedAt: "2026-12-22T00:00:00.000Z", revision: ++api.revision });
    await v.saveFolder(f, "Newest", null);
    await v.sync();
    expect(v.status().lastError).not.toBeNull();
    await v.discardRejected(f);
    api.folderRows.set(f, { ...old, revision: ++api.revision });
    await v.sync();
    expect(v.folders().find((x) => x.id === f)?.name).toBe("New");
  });

  it("an older save that wins a conflict after a reset is told", async () => {
    const { api, v, id, old, serve, code } = await setup();
    resetTo(api, id, old);
    let once = true;
    api.writeGate = async () => {
      if (once) serve();
      once = false;
    };
    await v.sync();
    await v.sync();
    expect(v.items().some((i) => i.payload.password === "NEW")).toBe(true);
    if (v.items().find((i) => i.id === id)?.payload.password === "OLD") expect(code()).toBe(RETURNED);
  });

  it("dropped twice while locked: the newest save still counts", async () => {
    const { v, id, drop, serve, trash, code } = await setup();
    trash();
    await v.sync();
    v.lock();
    drop();
    await v.sync();
    serve();
    await v.sync();
    drop();
    await v.sync();
    serve();
    await v.sync();
    await v.unlock(crypto());
    expect(v.items().find((i) => i.id === id)?.payload).toMatchObject({ password: "OLD" });
    expect(code()).toBe(RETURNED);
  });

  it("a sync error doesn't replace the warning", async () => {
    const { api, v, drop, serve } = await setup();
    drop();
    await v.sync();
    // An ordinary purge is told as before, not as a warning.
    expect(v.status()).toMatchObject({ lastError: { code: "purged" }, warning: null });
    serve();
    await v.sync();
    expect(v.status().warning?.code).toBe(RETURNED);
    const down = () => Promise.reject(new ApiError("internal", "Internal error", 500));
    if (team) api.teamSync = down;
    else api.sync = down;
    await v.sync();
    expect(v.status()).toMatchObject({ lastError: { code: "internal" }, warning: { code: RETURNED } });
  });

  it("a trashed folder served again under its old name at its old revision", async () => {
    const { api, v, code } = await setup();
    const f = await v.saveFolder(null, "Old", null);
    await v.sync();
    const old = structuredClone(api.folderRows.get(f)!);
    await v.saveFolder(f, "New", null);
    await v.sync();
    await v.deleteFolder(f);
    await v.sync();
    api.folderRows.set(f, old);
    api.purgedRevision = ++api.revision;
    await v.sync();
    expect(code()).toBe(RETURNED);
  });
});

it("the count of a discarded save survives an account-key change", async () => {
  const [oldKey, newKey] = [generateKey(), generateKey()];
  const api = new FakeApi();
  const storage = new MemoryStorage();
  const v = await Vault.open({ api, storage, crypto: personalCrypto(oldKey), spaceId: "personal", userId: USER });
  const id = await v.saveItem(null, login("OLD"), null);
  await v.sync();
  api.quotaChars = 1;
  await v.saveItem(id, login("DISCARDED"), null);
  await v.sync();
  v.lock();
  await v.discardRejected(id);
  v.close();
  expect(JSON.stringify((await storage.load(USER, "personal"))!.discarded)).toContain("payloadEnc");
  await moveCacheToNewKey(storage, USER, oldKey, newKey);
  expect((await storage.load(USER, "personal"))!.discarded).toEqual([[`i:${id}`, { count: 2 }]]);
});
