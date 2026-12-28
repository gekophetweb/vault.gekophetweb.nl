import { describe, expect, it } from "vitest";
import { ApiError } from "@vault/api-client";
import { generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, Vault, personalCrypto } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

/*
 * Security review 2026-12-26, eleventh round, finding 9: a server takes a save but answers that the id isn't this user's. The
 * device saves the item under a new id, the user changes the password there, and the server then shows the old id again.
 */
const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const RETURNED = "older_copy_returned";
const login = (password: string) => newItemPayload({ name: "Bank", password });

/** Saves are taken and kept, but the answer for the id `id` is that there is no such item. */
class DenyingApi extends FakeApi {
  readonly taken = new Map<string, Parameters<FakeApi["putItem"]>[1]>();
  deny: string | null = null;
  override async putItem(id: string, body: Parameters<FakeApi["putItem"]>[1]) {
    if (id !== this.deny) return super.putItem(id, body);
    this.taken.set(id, body);
    throw new ApiError("not_found", "Not found", 404, { code: "not_found", message: "Not found" }, true);
  }
}

async function world() {
  const api = new DenyingApi();
  const key = generateKey();
  const storage = new MemoryStorage();
  const open = (s = storage) => Vault.open({ api, storage: s, crypto: personalCrypto(key), spaceId: "personal", userId: USER });
  const v = await open();
  const live = (x = v) => x.items().filter((i) => i.deletedAt === null);
  /** The server shows the save it said it didn't take. */
  const show = (id: string) => {
    const b = api.taken.get(id)!;
    const revision = ++api.revision;
    api.itemRows.set(id, { id, folderId: null, wrappedItemKey: b.wrappedItemKey, payloadEnc: b.payloadEnc, revision, updatedAt: "2026-12-26T00:00:00.000Z", deletedAt: null });
  };
  const code = (x = v) => x.status().lastError?.code ?? null;
  return { api, storage, open, v, live, show, code };
}

describe("an item the server made this device save under another id", () => {
  it("is told as older when its first id comes back with the old password", async () => {
    const w = await world();
    const id = await w.v.saveItem(null, login("OLD"), null);
    w.api.deny = id;
    await w.v.sync();
    const [moved] = w.live();
    expect(moved!.id).not.toBe(id);
    expect(w.code()).toBeNull();
    await w.v.saveItem(moved!.id, login("NEW"), null);
    await w.v.sync();

    w.api.deny = null;
    w.show(id);
    await w.v.sync();
    expect(w.code()).toBe(RETURNED);
    // Also after a restart, and until the user saved it again.
    const again = await w.open(new MemoryStorage(w.storage.all()));
    expect(w.code(again)).toBe(RETURNED);
    await w.v.saveItem(id, login("CHECKED"), null);
    await w.v.sync();
    expect(w.code()).toBeNull();
  });

  it("also when the server had taken an earlier save of it", async () => {
    const w = await world();
    const id = await w.v.saveItem(null, login("OLD"), null);
    await w.v.sync();
    const old = structuredClone(w.api.itemRows.get(id)!);
    w.api.deny = id;
    await w.v.saveItem(id, login("NEW"), null);
    w.api.itemRows.delete(id);
    w.api.purgedRevision = ++w.api.revision;
    await w.v.sync();
    expect(w.live().map((i) => i.id)).not.toContain(id);
    expect(w.code()).not.toBe(RETURNED);

    for (const serve of [() => w.api.itemRows.set(id, { ...old, revision: ++w.api.revision }), () => w.show(id)]) {
      serve();
      await w.v.sync();
      expect(w.code()).toBe(RETURNED);
    }
  });

  it("says nothing when the id really is someone else's", async () => {
    const w = await world();
    const id = await w.v.saveItem(null, login("OLD"), null);
    w.api.foreignIds.add(id);
    await w.v.sync();
    await w.v.sync();
    expect(w.live().map((i) => i.payload.password)).toEqual(["OLD"]);
    expect(w.code()).toBeNull();
  });
});
