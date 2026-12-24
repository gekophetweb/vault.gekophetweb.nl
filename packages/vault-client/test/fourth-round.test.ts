import { encryptItem, encryptTeamItem, generateKey, newItemPayload, type ItemPayload } from "@vault/core";
import { v5 as uuidv5 } from "uuid";
import { describe, expect, it } from "vitest";
import { CONFLICT_FIELD, MemoryStorage, Vault, personalCrypto, spaceApi, teamCrypto } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

// Security review 2026-12-23, fourth round.

const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const TEAM = "0190a0a0-0000-7000-8000-0000000000ee";
const ref = { teamId: TEAM, keyVersion: 1 };
const login = (name: string, password: string, more: Partial<ItemPayload> = {}) => newItemPayload({ name, password, ...more });
const passwords = (v: Vault) => v.items().map((i) => i.payload.password).sort();
const openTeam = (api: FakeApi, key: Uint8Array, storage = new MemoryStorage(), keyVersion = 1) =>
  Vault.open({ api: spaceApi(api, TEAM), storage, crypto: teamCrypto(key, { teamId: TEAM, keyVersion }), spaceId: TEAM, userId: USER });
const openOwn = (api: FakeApi, key: Uint8Array) =>
  Vault.open({ api, storage: new MemoryStorage(), crypto: personalCrypto(key), spaceId: "personal", userId: USER });

describe("a member can't stop a colleague's saves (M2)", () => {
  async function team() {
    const api = new FakeApi();
    api.teamId = TEAM;
    const key = generateKey();
    const storage = new MemoryStorage();
    const v = await openTeam(api, key, storage);
    const id = await v.saveItem(null, login("Bank", "MINE"), null);
    await v.sync();
    // What every member can work out from the row they all get.
    const copyId = uuidv5(`${TEAM}:${api.itemRows.get(id)!.payloadEnc}`, id);
    const member = spaceApi(api, TEAM);
    const fork = async () => {
      const enc = await encryptTeamItem(key, ref, id, login("Bank", "THEIRS", { editSeq: 1 }));
      await member.putItem(id, { folderId: null, ...enc, keyVersion: 1, baseRevision: api.itemRows.get(id)!.revision });
    };
    const junk = async (at: string) => {
      const enc = await encryptTeamItem(generateKey(), ref, at, login("x", "x"));
      await member.putItem(at, { folderId: null, ...enc, keyVersion: 1, baseRevision: api.itemRows.get(at)?.revision ?? null });
    };
    return { api, key, storage, v, id, copyId, member, fork, junk };
  }

  it("something unreadable under the conflict copy's id: the copy gets another id and saves go on", async () => {
    const { api, key, v, copyId, fork, junk } = await team();
    await junk(copyId);
    await fork();
    await v.sync();
    const other = await v.saveItem(null, login("Unrelated", "IMPORTANT"), null);
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, rejected: 0 });
    expect(api.itemRows.has(other)).toBe(true);
    const fresh = await openTeam(api, key);
    await fresh.sync();
    expect(passwords(fresh)).toEqual(["IMPORTANT", "MINE", "THEIRS"]);
    // One mark for the item it is a copy of, not a copy of a copy.
    const copy = fresh.items().find((i) => i.payload.password === "MINE")!;
    expect(copy.payload.fields.filter((f) => f.name === CONFLICT_FIELD)).toHaveLength(1);
  });

  it("a device that was already stuck on it goes on after the update", async () => {
    const { api, key, storage, v, copyId, fork, junk } = await team();
    api.silentOnKey = true;
    await junk(copyId);
    await fork();
    await v.sync();
    await v.sync();
    expect(v.status().pending).toBe(1);
    api.silentOnKey = false;
    const again = await openTeam(api, key, new MemoryStorage(storage.all()));
    await again.sync();
    expect(again.status()).toMatchObject({ pending: 0, rejected: 0 });
    expect(passwords(again)).toEqual(["MINE", "THEIRS"]);
  });

  it("the id taken in the member's own vault: the copy gets another id, nothing is refused", async () => {
    const { api, v, copyId, fork } = await team();
    api.foreignIds.add(copyId);
    await fork();
    await v.sync();
    await v.sync();
    expect(v.status()).toMatchObject({ pending: 0, rejected: 0 });
    expect(passwords(v)).toEqual(["MINE", "THEIRS"]);
  });

  it("an unreadable folder name while a rename waits: the rename wins and saves go on", async () => {
    const { api, v, member } = await team();
    const f = await v.saveFolder(null, "Work", null);
    await v.sync();
    await v.saveFolder(f, "Work2", null);
    const other = await v.saveItem(null, login("Unrelated", "IMPORTANT"), null);
    const nameEnc = await teamCrypto(generateKey(), ref).encryptFolderName(f, { name: "x" });
    await member.putFolder(f, { parentId: null, nameEnc, keyVersion: 1, baseRevision: api.folderRows.get(f)!.revision });
    await v.sync();
    expect(v.status().pending).toBe(0);
    expect(v.folders().map((x) => x.name)).toEqual(["Work2"]);
    expect(api.itemRows.has(other)).toBe(true);
  });

  for (const silent of [false, true]) {
    it(`a real key change still holds saves until the new key is there (${silent ? "older" : "current"} server)`, async () => {
      const { api, key, v, id } = await team();
      api.silentOnKey = silent;
      const key2 = generateKey();
      const row = api.itemRows.get(id)!;
      const plain = await teamCrypto(key, ref).decryptItem(id, row.wrappedItemKey, row.payloadEnc);
      api.rotate(2, { items: [{ id, ...(await encryptTeamItem(key2, { teamId: TEAM, keyVersion: 2 }, id, plain)) }] });
      const created = await v.saveItem(null, login("New", "CREATED"), null);
      await v.saveItem(id, login("Bank", "EDITED"), null);
      await v.sync();
      expect(v.status()).toMatchObject({ pending: 2, rejected: 0 });
      expect(api.itemRows.has(created)).toBe(false);
      await v.unlock(teamCrypto(key2, { teamId: TEAM, keyVersion: 2 }));
      await v.sync();
      expect(v.status()).toMatchObject({ pending: 0, rejected: 0 });
      expect(passwords(v)).toEqual(["CREATED", "EDITED"]);
    });
  }
});

describe("a count planted halfway (M3)", () => {
  async function planted() {
    const api = new FakeApi();
    const key = generateKey();
    const [a, b, phone] = [await openOwn(api, key), await openOwn(api, key), await openOwn(api, key)];
    const id = await a.saveItem(null, login("Bank", "OLD"), null);
    for (const v of [a, b, phone]) await v.sync();
    const first = { ...api.itemRows.get(id)! };
    const enc = await encryptItem(key, id, login("Bank", "OLD", { editSeq: 2 ** 51 - 1 }));
    api.itemRows.set(id, { ...first, ...enc, revision: ++api.revision });
    await a.sync();
    await b.sync();
    const warned = a.status().warning;
    for (const p of ["N1", "N2", "NEW"]) {
      await a.saveItem(id, login("Bank", p), null);
      await a.sync();
      await b.sync();
    }
    return { api, a, b, phone, id, first, warned };
  }

  it("a device that was offline takes the new password and doesn't send the old one back", async () => {
    const { api, a, phone } = await planted();
    const before = api.revision;
    await phone.sync();
    await phone.sync();
    await a.sync();
    expect(passwords(phone)).toEqual(["NEW"]);
    expect(passwords(a)).toEqual(["NEW"]);
    expect(api.revision).toBe(before);
  });

  it("a server serving the first copy again is caught", async () => {
    const { api, b, id, first } = await planted();
    api.itemRows.set(id, { ...first, revision: ++api.revision });
    await b.sync();
    expect(passwords(b)).toEqual(["NEW"]);
    expect(b.status().warning?.code).toBe("rolled_back");
  });

  it("the jump is told", async () => {
    const { warned } = await planted();
    expect(warned?.code).toBe("count_jumped");
    expect(warned?.message).toContain('"Bank"');
  });
});

describe("a folder restored on a device that is behind (L1)", () => {
  /** A folder in the trash on both; B restored it and renamed it, which A hasn't seen. */
  async function behind() {
    const api = new FakeApi();
    const key = generateKey();
    const [a, b] = [await openOwn(api, key), await openOwn(api, key)];
    const f = await a.saveFolder(null, "F1", null);
    await a.deleteFolder(f);
    await a.sync();
    await b.sync();
    await b.restoreFolder(f);
    for (const n of ["B2", "B3", "B4"]) {
      await b.saveFolder(f, n, null);
      await b.sync();
    }
    return { a, b, f };
  }
  const names = (v: Vault) => v.folders().map((x) => x.name);

  it("shows the newer name", async () => {
    const { a, b, f } = await behind();
    await a.restoreFolder(f);
    for (const v of [a, b, a, b]) await v.sync();
    for (const v of [a, b]) expect(names(v)).toEqual(["B4"]);
  });

  it("a rename made after the restore stays, without a warning", async () => {
    const { a, b, f } = await behind();
    await a.restoreFolder(f);
    await a.saveFolder(f, "A-rename", null);
    for (const v of [a, b, a, b]) await v.sync();
    for (const v of [a, b]) {
      expect(names(v)).toEqual(["A-rename"]);
      expect(v.status().warning ?? null).toBeNull();
    }
  });
});

describe("a count planted at any edge (M3, review of the fix)", () => {
  const TOP = 2 ** 52;
  const EDGES = [2 ** 19 - 1, 2 ** 20 - 2, 2 ** 20 - 1, 2 ** 20, 2 ** 21 - 1, 2 ** 51 - 1, TOP - 2 ** 20 - 2, TOP - 2 ** 20 - 1, TOP - 2 ** 20, TOP - 3, TOP - 2, TOP - 1];
  async function world() {
    const api = new FakeApi();
    const key = generateKey();
    const [a, phone, other] = [await openOwn(api, key), await openOwn(api, key), await openOwn(api, key)];
    const id = await a.saveItem(null, login("Bank", "OLD"), null);
    for (const v of [a, phone, other]) await v.sync();
    /** What any member can do with an app of their own: an ordinary save with a count of their choice. */
    const plant = async (editSeq: number, password = "OLD") => {
      api.itemRows.set(id, { ...api.itemRows.get(id)!, ...(await encryptItem(key, id, login("Bank", password, { editSeq }))), revision: ++api.revision });
    };
    const save = async (...all: string[]) => {
      for (const p of all) {
        await a.saveItem(id, login("Bank", p), null);
        await a.sync();
      }
    };
    /** Everybody syncs until nothing changes; then the item itself must hold `password` everywhere. */
    const settles = async (password: string) => {
      for (let i = 0; i < 3; i++) for (const v of [phone, other, a]) await v.sync();
      const before = api.revision;
      for (const v of [phone, other, a]) await v.sync();
      expect(api.revision).toBe(before);
      for (const v of [phone, other, a]) expect(v.items().find((i) => i.id === id)?.payload.password).toBe(password);
    };
    return { api, a, phone, other, id, plant, save, settles };
  }

  it.each(EDGES)("%d: the new password wins, on a device that missed it all and on one that saw the plant", async (count) => {
    const { a, other, plant, save, settles } = await world();
    await plant(count);
    await a.sync();
    await other.sync();
    await save("N1", "N2", "NEW");
    await settles("NEW");
  });

  it("planted twice, with a device that was away in between", async () => {
    const { a, other, plant, save, settles } = await world();
    await plant(2 ** 51);
    await a.sync();
    await other.sync();
    await plant(TOP - 1);
    await a.sync();
    await save("N1");
    await plant(2 ** 51 - 3, "N1");
    await a.sync();
    await save("NEW");
    await settles("NEW");
  });

  it.each([2 ** 51 + 5, TOP - 1])("a server serving the planted copy (%d) again never loses the new password", async (count) => {
    const { api, a, id, plant, save } = await world();
    await plant(TOP - 1);
    await a.sync();
    await save("NEW");
    await plant(count);
    for (let i = 0; i < 3; i++) await a.sync();
    expect(passwords(a)).toContain("NEW");
    expect(a.status().warning?.code).toBe("forked_save");
    expect(api.itemRows.get(id)).toBeTruthy();
  });

  it("after the count started again, a save each time is no conflict each time", async () => {
    const { a, other, plant, save, settles } = await world();
    await plant(TOP - 1);
    await a.sync();
    await save("N1");
    await other.sync();
    const copies = other.items().length;
    for (const p of ["N2", "N3", "NEW"]) {
      await save(p);
      await other.sync();
    }
    await settles("NEW");
    expect(other.items().length).toBe(copies);
  });
});
