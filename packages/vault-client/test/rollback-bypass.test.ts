import { describe, expect, it } from "vitest";
import { ApiError } from "@vault/api-client";
import { createTeamKey, decryptTeamItem, encryptTeamItem, generateKey, newItemPayload, type TeamRef } from "@vault/core";
import { MemoryStorage, Vault, personalCrypto, spaceApi, teamCrypto, type SpaceCrypto } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

/*
 * Security review 2026-12-22, second round: ways around the save-count check that finds an older copy of an item. The
 * check compared two copies only when both opened, so a server could first break the held one, or have the vault lock.
 */
const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const TEAM = "0190a0a0-0000-7000-8000-0000000000ee";
const accountKey = generateKey();
const ref = (keyVersion: number): TeamRef => ({ teamId: TEAM, keyVersion });
const login = (name: string) => newItemPayload({ name });

const open = (api: FakeApi, storage = new MemoryStorage()) =>
  Vault.open({ api, storage, crypto: personalCrypto(accountKey), spaceId: "personal", userId: USER });
const openTeam = (api: FakeApi, crypto: SpaceCrypto, storage = new MemoryStorage()) =>
  Vault.open({ api: spaceApi(api, TEAM), storage, crypto, spaceId: TEAM, userId: USER });
const names = (v: Vault) => v.items().map((i) => i.payload.name);

/** `enc` with one character of its ciphertext changed: well-formed, but nothing opens it. */
const broken = (enc: string): string => {
  const p = enc.split(".");
  p[2] = (p[2]!.startsWith("A") ? "B" : "A") + p[2]!.slice(1);
  return p.join(".");
};

/** An item saved as "Old", then as "New"; `old` is the server's row of the first save. */
async function twoSaves(api: FakeApi, v: Vault) {
  const id = await v.saveItem(null, login("Old"), null);
  await v.sync();
  const old = structuredClone(api.itemRows.get(id)!);
  await v.saveItem(id, login("New"), null);
  await v.sync();
  const serve = (row: Partial<typeof old>) => api.itemRows.set(id, { ...api.itemRows.get(id)!, ...row, revision: ++api.revision });
  return { id, old, serve };
}

describe("an unreadable copy served over one this device can read", () => {
  it.each(["wrappedItemKey", "payloadEnc"] as const)("(broken %s) isn't taken, so the older copy after it is still caught", async (field) => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const a = await open(api, storage);
    const { id, old, serve } = await twoSaves(api, a);
    serve({ [field]: broken(api.itemRows.get(id)![field]) });
    await a.sync();
    expect(names(a)).toEqual(["New"]);
    expect(a.status().lastError?.code).toBe("rolled_back");
    serve(old);
    await a.sync();
    expect(names(a)).toEqual(["New"]);
    await a.sync();
    expect(names(await open(new FakeApi(), new MemoryStorage(storage.all())))).toEqual(["New"]);
    const b = await open(api);
    await b.sync();
    expect(names(b)).toEqual(["New"]);
  });

  it("a folder name: the same", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const f = await a.saveFolder(null, "Old", null);
    await a.sync();
    const old = structuredClone(api.folderRows.get(f)!);
    await a.saveFolder(f, "New", null);
    await a.sync();
    api.folderRows.set(f, { ...old, nameEnc: broken(old.nameEnc), revision: ++api.revision });
    await a.sync();
    api.folderRows.set(f, { ...old, revision: ++api.revision });
    await a.sync();
    expect(a.folders().map((x) => x.name)).toEqual(["New"]);
  });
});

describe("a refused save that doesn't say what the server holds", () => {
  const refuse = (code: "conflict" | "not_found", status: number) => new ApiError(code, code, status, { code, message: code }, true);

  it.each([
    ["conflict", 409, 1],
    ["not_found", 404, 2], // the save, and the create under the same id after it
  ] as const)("(%s) keeps the held copy, so the older one after it is caught and the edit is kept", async (code, status, times) => {
    const api = new FakeApi();
    const a = await open(api);
    const { id, old, serve } = await twoSaves(api, a);
    await a.saveItem(id, login("Edit"), null);
    serve(old);
    const put = api.putItem.bind(api);
    let left: number = times;
    api.putItem = async (i, b) => {
      if (i === id && left > 0) {
        left--;
        throw refuse(code, status);
      }
      return put(i, b);
    };
    await a.sync();
    expect(left).toBe(0);
    expect(a.status().lastError?.code).toBe("rolled_back");
    await a.sync();
    const original = a.items().find((i) => i.id === id);
    expect(original?.payload.name).toBe("New");
    expect(names(a).filter((n) => n.startsWith("Edit (conflict "))).toHaveLength(1);
    expect(a.items()).toHaveLength(2);
    expect(a.status().pending).toBe(0);
    // The newer copy is back on the server too.
    const b = await open(api);
    await b.sync();
    expect(b.items().find((i) => i.id === id)?.payload.name).toBe("New");
  });

  it("another device's newer save is taken as usual, without a rollback notice", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const { id } = await twoSaves(api, a);
    const b = await open(api);
    await b.sync();
    await b.saveItem(id, login("Newest"), null);
    await b.sync();
    await a.saveItem(id, login("Edit"), null);
    const put = api.putItem.bind(api);
    let refused = false;
    api.putItem = async (i, body) => {
      if (i === id && !refused) {
        refused = true;
        throw refuse("conflict", 409);
      }
      return put(i, body);
    };
    await a.sync();
    expect(a.items().find((i) => i.id === id)?.payload.name).toBe("Newest");
    expect(a.items()).toHaveLength(2);
    expect(a.status().lastError?.code).not.toBe("rolled_back");
  });

  it("an item the server purged goes, and only the edit's copy is left", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const { id } = await twoSaves(api, a);
    await a.saveItem(id, login("Edit"), null);
    const put = api.putItem.bind(api);
    let refused = false;
    api.putItem = async (i, body) => {
      if (i === id && !refused) {
        refused = true;
        api.itemRows.delete(id);
        api.purgedRevision = ++api.revision;
        throw refuse("conflict", 409);
      }
      return put(i, body);
    };
    await a.sync();
    await a.sync();
    expect(a.items().map((i) => i.id)).not.toContain(id);
    expect(a.items()).toHaveLength(1);
  });

  it("a folder rename: it stays queued and wins over an older name served after it", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const f = await a.saveFolder(null, "Old", null);
    await a.sync();
    const old = structuredClone(api.folderRows.get(f)!);
    await a.saveFolder(f, "New", null);
    await a.sync();
    await a.saveFolder(f, "Newest", null);
    api.folderRows.set(f, { ...old, revision: ++api.revision });
    const put = api.putFolder.bind(api);
    let refused = false;
    api.putFolder = async (i, b) => {
      if (i === f && !refused) {
        refused = true;
        throw refuse("conflict", 409);
      }
      return put(i, b);
    };
    await a.sync();
    expect(refused).toBe(true);
    expect(a.folders().map((x) => x.name)).toEqual(["Newest"]);
    await a.sync();
    expect(a.folders().map((x) => x.name)).toEqual(["Newest"]);
    expect(a.status().pending).toBe(0);
    const b = await open(api);
    await b.sync();
    expect(b.folders().map((x) => x.name)).toEqual(["Newest"]);
  });
});

describe("a refused save that carries an older copy", () => {
  /** The next `times` saves of `id` are refused with `old`, at the revision held or a new one each time. */
  const refuseWith = (api: FakeApi, id: string, old: NonNullable<ReturnType<FakeApi["itemRows"]["get"]>>, at: "held" | "newer", times: number) => {
    const put = api.putItem.bind(api);
    let left = times;
    api.putItem = async (i, b) => {
      if (i !== id || left === 0) return put(i, b);
      left--;
      const current = { ...old, revision: at === "held" ? api.itemRows.get(id)!.revision : ++api.revision };
      api.itemRows.set(id, current);
      throw new ApiError("conflict", "conflict", 409, { code: "conflict", message: "conflict", current }, true);
    };
    return () => left;
  };

  it("at the revision this device holds: the edit is built on it, and the user is told", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const { id, old } = await twoSaves(api, a);
    await a.saveItem(id, login("Edit"), null);
    const left = refuseWith(api, id, old, "held", 1);
    await a.sync();
    await a.sync();
    expect(left()).toBe(0);
    expect(names(a)).toEqual(["Edit"]);
    expect(a.status()).toMatchObject({ pending: 0, lastError: { code: "rolled_back" } });
    const b = await open(api);
    await b.sync();
    expect(names(b)).toEqual(["Edit"]);
  });

  it.each(["held", "newer"] as const)("again and again in one push (%s revision): the newer copy stays, next to the edit", async (at) => {
    const api = new FakeApi();
    const a = await open(api);
    const { id, old } = await twoSaves(api, a);
    await a.saveItem(id, login("Edit"), null);
    const left = refuseWith(api, id, old, at, 2);
    for (let n = 0; n < 3; n++) await a.sync();
    expect(left()).toBe(0);
    expect(a.status()).toMatchObject({ pending: 0, lastError: { code: "rolled_back" } });
    for (const v of [a, await open(api)]) {
      await v.sync();
      expect(v.items().find((i) => i.id === id)?.payload.name).toBe("New");
      expect(names(v).filter((n) => n.startsWith("Edit (conflict "))).toHaveLength(1);
      expect(v.items()).toHaveLength(2);
    }
  });
});

describe("a pull that a lock overtakes", () => {
  it("takes no other content for a held item; after the unlock the older copy is caught", async () => {
    const api = new FakeApi();
    const a = await open(api);
    const { serve, old } = await twoSaves(api, a);
    serve(old);
    api.syncGate = async () => {
      api.syncGate = null;
      a.lock();
    };
    await a.sync();
    await a.unlock(personalCrypto(accountKey));
    expect(names(a)).toEqual(["New"]);
    await a.sync();
    expect(names(a)).toEqual(["New"]);
    expect(a.status().lastError?.code).toBe("rolled_back");
  });

  it("another device's newer save that came in while locked is taken after the unlock, also after a restart", async () => {
    const api = new FakeApi();
    const storage = new MemoryStorage();
    const a = await open(api, storage);
    const { id } = await twoSaves(api, a);
    const b = await open(api);
    await b.sync();
    await b.saveItem(id, login("Newest"), null);
    await b.sync();
    a.lock();
    await a.sync();
    const restarted = await open(api, new MemoryStorage(storage.all()));
    await restarted.sync();
    expect(names(restarted)).toEqual(["Newest"]);
    await a.unlock(personalCrypto(accountKey));
    await a.sync();
    expect(names(a)).toEqual(["Newest"]);
    expect(a.status().lastError).toBeNull();
  });
});

describe("a team", () => {
  const team = () => {
    const api = new FakeApi();
    api.teamId = TEAM;
    return api;
  };

  it("puts its readable copy of an item served broken back, says so, and still catches an older copy after it", async () => {
    const api = team();
    const key = createTeamKey();
    const a = await openTeam(api, teamCrypto(key, ref(1)));
    const { id, old, serve } = await twoSaves(api, a);
    serve({ wrappedItemKey: broken(api.itemRows.get(id)!.wrappedItemKey) });
    await a.sync();
    expect(names(a)).toEqual(["New"]);
    // Under the key held here it is junk, so the good copy is sent again (security review 2026-12-26, eleventh round).
    expect(a.status()).toMatchObject({ pending: 0, warning: { code: "rolled_back" } });
    const row = api.itemRows.get(id)!;
    expect((await decryptTeamItem(key, ref(1), id, row.wrappedItemKey, row.payloadEnc)).name).toBe("New");
    serve(old);
    await a.sync();
    expect(names(a)).toEqual(["New"]);
    expect(a.status().lastError?.code).toBe("rolled_back");
  });

  it("an edit of an item served broken goes through (a member can't block the team's writes with one)", async () => {
    const api = team();
    const key = createTeamKey();
    const a = await openTeam(api, teamCrypto(key, ref(1)));
    const { id, serve } = await twoSaves(api, a);
    serve({ payloadEnc: broken(api.itemRows.get(id)!.payloadEnc) });
    await a.sync();
    await a.saveItem(id, login("Newest"), null);
    await a.sync();
    expect(a.status()).toMatchObject({ pending: 0, rejected: 0 });
    const row = api.itemRows.get(id)!;
    expect((await decryptTeamItem(key, ref(1), id, row.wrappedItemKey, row.payloadEnc)).name).toBe("Newest");
    expect(a.items()).toHaveLength(1);
  });

  it.each([false, true])("rows under a new team key that arrive before the key are taken once it's there (restart: %s)", async (restart) => {
    const api = team();
    const [k1, k2] = [createTeamKey(), createTeamKey()];
    const storage = new MemoryStorage();
    let a = await openTeam(api, teamCrypto(k1, ref(1)), storage);
    const { id } = await twoSaves(api, a);
    // Someone else's edit, and then the key change.
    api.rotate(2, { items: [{ id, ...(await encryptTeamItem(k2, ref(2), id, { ...login("Newest"), editSeq: 9 })) }] });
    await a.sync();
    expect(names(a)).toEqual(["New"]);
    if (restart) a = await openTeam(api, teamCrypto(k2, ref(2)), new MemoryStorage(storage.all()));
    else await a.unlock(teamCrypto(k2, ref(2)));
    await a.sync();
    expect(names(a)).toEqual(["Newest"]);
    expect(a.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
  });
});
