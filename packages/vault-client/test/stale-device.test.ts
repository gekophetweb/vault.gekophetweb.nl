import { encryptItem, generateKey, newItemPayload, type ItemPayload } from "@vault/core";
import { describe, expect, it } from "vitest";
import { CONFLICT_FIELD, MemoryStorage, Vault, personalCrypto, type VaultApi } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

// Security review 2026-12-23, third round: a device that is behind, counts that start again, and copies of one fork.

const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const login = (password: string, more: Partial<ItemPayload> = {}) => newItemPayload({ name: "Bank", password, ...more });
const passwords = (v: Vault) => v.items().map((i) => i.payload.password).sort();
const open = (api: VaultApi, key: Uint8Array, storage = new MemoryStorage()) =>
  Vault.open({ api, storage, crypto: personalCrypto(key), spaceId: "personal", userId: USER });

/** `payload` in place of what the server has, as an app that sets the count itself writes it. */
async function plant(api: FakeApi, key: Uint8Array, id: string, payload: ItemPayload): Promise<void> {
  api.itemRows.set(id, { ...api.itemRows.get(id)!, ...(await encryptItem(key, id, payload)), revision: ++api.revision });
}

describe("trashing or restoring on a device that is behind", () => {
  /** Item in the trash on both; B restored it and saved NEW, which A hasn't seen. */
  async function behind() {
    const api = new FakeApi();
    const key = generateKey();
    const [a, b] = [await open(api, key), await open(api, key)];
    const id = await a.saveItem(null, login("OLD"), null);
    await a.sync();
    await a.deleteItem(id);
    await a.sync();
    await b.sync();
    await b.restoreItem(id);
    await b.saveItem(id, login("NEW"), null);
    await b.sync();
    return { api, a, b, id };
  }

  it("a restore shows the newer save", async () => {
    const { a, id } = await behind();
    await a.restoreItem(id);
    await a.sync();
    expect(passwords(a)).toEqual(["NEW"]);
    expect(a.items()[0]!.deletedAt).toBeNull();
  });

  it("a restore followed by edits doesn't overwrite the newer save: the edit becomes a conflict copy", async () => {
    const { a, b, id } = await behind();
    await a.restoreItem(id);
    await a.saveItem(id, login("OLD", { notes: "x" }), null);
    await a.saveItem(id, login("OLD", { notes: "xy" }), null);
    await a.sync();
    await b.sync();
    for (const v of [a, b]) {
      expect(v.items().find((i) => i.id === id)!.payload.password).toBe("NEW");
      expect(v.items().filter((i) => i.payload.fields.some((f) => f.name === CONFLICT_FIELD)).map((i) => i.payload.notes)).toEqual(["xy"]);
    }
  });

  it("trashing it shows the newer save in the trash", async () => {
    const { api, a, b, id } = await behind();
    await a.restoreItem(id);
    await a.sync();
    await b.saveItem(id, login("NEWER"), null);
    await b.sync();
    await a.deleteItem(id);
    await a.sync();
    expect(a.items()[0]!.payload.password).toBe("NEWER");
    expect(a.items()[0]!.deletedAt).not.toBeNull();
    expect(api.itemRows.get(id)!.deletedAt).not.toBeNull();
  });

  it("an older copy in the answer still isn't taken: this device's is sent again", async () => {
    const api = new FakeApi();
    const v = await open(api, generateKey());
    const id = await v.saveItem(null, login("P1"), null);
    await v.sync();
    const first = { ...api.itemRows.get(id)! };
    await v.saveItem(id, login("P2"), null);
    await v.deleteItem(id);
    await v.sync();
    api.itemRows.set(id, { ...api.itemRows.get(id)!, wrappedItemKey: first.wrappedItemKey, payloadEnc: first.payloadEnc });
    await v.restoreItem(id);
    await v.sync();
    await v.sync();
    expect(passwords(v)).toEqual(["P2"]);
    expect(v.status().warning?.code).toBe("rolled_back");
    v.pullAllNext();
    await v.sync();
    expect(passwords(v)).toEqual(["P2"]);
  });

  it("a device already left with old content under the newer revision takes it at the next full pull", async () => {
    const api = new FakeApi();
    const key = generateKey();
    const storage = new MemoryStorage();
    const a = await open(api, key, storage);
    const id = await a.saveItem(null, login("OLD"), null);
    await a.sync();
    // As the bug left it: the same revision, another (newer) save on the server.
    const { revision } = api.itemRows.get(id)!;
    api.itemRows.set(id, { ...api.itemRows.get(id)!, ...(await encryptItem(key, id, login("NEW", { editSeq: 2, passwordHistory: [{ password: "OLD", changedAt: "2026-12-23T00:00:00.000Z" }] }))), revision });
    a.heldRows(); // asked for by an account-key change, which refuses this state and says to sync
    await a.sync();
    expect(passwords(a)).toEqual(["NEW"]);
  });
});

describe("a member's count just below the top", () => {
  it("doesn't have other devices undo the next honest save", async () => {
    const api = new FakeApi();
    const key = generateKey();
    const [a, b] = [await open(api, key), await open(api, key)];
    const id = await a.saveItem(null, login("p0"), null);
    await a.sync();
    await plant(api, key, id, login("p0", { editSeq: 2 ** 52 - 1 }));
    await a.sync();
    await b.sync();
    await a.saveItem(id, login("NEW"), null);
    for (const v of [a, b, a, b]) await v.sync();
    // What B held stays as a conflict copy: after a count at the top nothing says which save is the later one.
    for (const v of [a, b, await open(api, key)]) {
      await v.sync();
      expect(v.items().find((i) => i.id === id)?.payload.password).toBe("NEW");
      expect(passwords(v)).toEqual(["NEW", "p0"]);
    }
  });
});

describe("a save replaced by another one with the same count", () => {
  it("gives one conflict copy, however many devices held it", async () => {
    const api = new FakeApi();
    const key = generateKey();
    const devices = [await open(api, key), await open(api, key), await open(api, key)];
    const id = await devices[0]!.saveItem(null, login("MINE"), null);
    for (const v of devices) await v.sync();
    await plant(api, key, id, login("THEIRS", { editSeq: 1 }));
    for (let n = 0; n < 2; n++) for (const v of devices) await v.sync();
    expect(api.itemRows.size).toBe(2);
    for (const v of devices) {
      expect(passwords(v)).toEqual(["MINE", "THEIRS"]);
      expect(v.status()).toMatchObject({ pending: 0, rejected: 0 });
    }
  });
});
