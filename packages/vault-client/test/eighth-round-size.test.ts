import { describe, expect, it } from "vitest";
import { MAX_PAYLOAD_CHARS } from "@vault/api-client";
import { encrypt, generateKey, newItemPayload, utf8, wrapKey, type ItemPayload } from "@vault/core";
import { itemAad, itemKeyAad } from "../../core/src/item.js";
import { ITEM_TOO_LARGE, MemoryStorage, Vault, personalCrypto } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

// Security review 2026-12-25, eighth round: an item filled to the size limit took no new password from anybody else.
const ID = "0190a0a0-0000-7000-8000-000000000001";
const FULL = 49_000;

async function world(payload: object) {
  const api = new FakeApi();
  const key = generateKey();
  const open = () => Vault.open({ api, storage: new MemoryStorage(), crypto: personalCrypto(key), spaceId: "personal", userId: "0190a0a0-0000-7000-8000-0000000000aa" });
  // As an app writes it that puts no limit on what it doesn't show.
  const itemKey = generateKey();
  const payloadEnc = await encrypt(itemKey, utf8(JSON.stringify(payload)), itemAad(ID));
  expect(payloadEnc.length).toBeLessThanOrEqual(MAX_PAYLOAD_CHARS);
  await api.putItem(ID, { folderId: null, wrappedItemKey: await wrapKey(key, itemKey, itemKeyAad(ID)), payloadEnc, baseRevision: null });
  const v = await open();
  await v.sync();
  const item = () => v.items().find((i) => i.id === ID)!;
  return { api, v, open, item };
}
const router = (more: object) => ({ ...newItemPayload({ name: "Router", password: "old" }), ...more });

describe("an item filled to the size limit", () => {
  it("with a key no app shows still takes a new password", async () => {
    const w = await world(router({ pad: "A".repeat(FULL - 150), kept: 1 }));
    await w.v.saveItem(ID, { ...w.item().payload, password: "a-new-long-password-1234" }, null, { builtOn: w.item() });
    await w.v.sync();
    expect(w.v.rejected()).toEqual([]);
    const second = await w.open();
    await second.sync();
    expect(second.items().map((i) => i.payload)).toEqual([expect.objectContaining({ password: "a-new-long-password-1234", kept: 1 })]);
  });

  it("with old passwords, which no form can remove, loses the largest of those", async () => {
    const old = (password: string) => ({ password, changedAt: "2026-01-01T00:00:00.000Z" });
    const w = await world(router({ passwordHistory: [old("mine"), old("A".repeat(FULL - 600)), old("older")] }));
    await w.v.saveItem(ID, { ...w.item().payload, password: "n".repeat(600) }, null, { builtOn: w.item() });
    await w.v.sync();
    expect(w.v.rejected()).toEqual([]);
    expect(w.item().payload.passwordHistory.map((h) => h.password)).toEqual(["old", "mine", "older"]);
  });

  it("with something the user can shorten says so before it saves, and changes nothing", async () => {
    const w = await world(router({ notes: "n".repeat(FULL - 300) }));
    const edit = { ...w.item().payload, password: "p".repeat(600) };
    await expect(w.v.saveItem(ID, edit, null, { builtOn: w.item() })).rejects.toMatchObject({ code: ITEM_TOO_LARGE, message: expect.stringMatching(/too large/) });
    expect(w.v.pendingWrites()).toEqual([]);
    expect(w.item().payload.password).toBe("old");
    await w.v.saveItem(ID, { ...edit, notes: "short" }, null, { builtOn: w.item() });
    await w.v.sync();
    expect(w.v.rejected()).toEqual([]);
    expect(w.item().payload).toMatchObject({ notes: "short", password: "p".repeat(600) });
    await expect(w.v.saveItem(null, newItemPayload({ name: "New", notes: "n".repeat(60_000) } as ItemPayload), null)).rejects.toMatchObject({ code: ITEM_TOO_LARGE });
  });

  it("a conflict copy that no longer fits is kept on this device, and says why", async () => {
    const w = await world(router({ notes: "n".repeat(FULL - 150) }));
    const other = await w.open();
    await other.sync();
    await other.saveItem(ID, { ...other.items()[0]!.payload, password: "theirs" }, null);
    await other.sync();
    await w.v.saveItem(ID, { ...w.item().payload, username: "mine" }, null);
    await w.v.sync();
    await w.v.sync();
    const copies = w.v.items().filter((i) => i.conflictOf === ID);
    expect(copies.map((c) => c.payload.username)).toEqual(["mine"]);
    expect(w.v.rejected().map((r) => r.message)).toEqual([expect.stringMatching(/too large/)]);
  });
});
