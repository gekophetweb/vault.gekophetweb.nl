import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { ApiError } from "@vault/api-client";
import { newItemPayload } from "@vault/core";
import { handle } from "./handlers";
import { PASSIVE_REQUESTS, isRequest, type PopupState, type Request } from "./messages";
import { ExtensionSession } from "./session";
import { IdbStorage } from "./storage/idb";
import { fakeServer, installFastArgon2 } from "./test/fake-server";

// Security audit 2026-12-27, twelfth round, finding 8: the popup only gave a count of what the server refused.
let db = 0;
const ask = async <T>(s: ExtensionSession, req: Request): Promise<T> => {
  const res = await handle(s, req, { id: browser.runtime.id });
  if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
  return res.value as T;
};
const state = (s: ExtensionSession) => ask<PopupState>(s, { type: "state" });

async function withRefused(names: string[]) {
  const server = await fakeServer();
  const s = new ExtensionSession({ storage: new IdbStorage(`ext-refused-${++db}`), fetch: server.fetch, deviceName: "Chrome extension" });
  await s.ready;
  await s.signIn("a@example.com", server.password);
  const vault = s.account()!.personal;
  await vault.idle();
  const api = (vault as unknown as { api: { putItem: unknown } }).api;
  const real = api.putItem;
  api.putItem = async () => {
    throw new ApiError("validation", "Storage is full", 400, {}, true);
  };
  const ids: string[] = [];
  for (const name of names) ids.push(await vault.saveItem(null, newItemPayload({ name, password: "pw-" + name }), null));
  await vault.sync();
  api.putItem = real;
  return { s, vault, ids };
}

describe("the changes the server refused", () => {
  beforeEach(() => installFastArgon2());

  it("are named in the state, without what is in them, and gone once locked", async () => {
    const { s, ids } = await withRefused(["Bank"]);
    const st = await state(s);
    expect(st.refused.more).toBe(0);
    expect(st.refused.changes).toMatchObject([{ id: ids[0], vault: "personal", vaultName: "My vault", name: "Bank", trashed: false, canSave: true, message: "Storage is full" }]);
    expect(JSON.stringify(st)).not.toContain("pw-Bank");
    await ask(s, { type: "lock" });
    expect((await state(s)).refused).toEqual({ changes: [], more: 0 });
  });

  it("the state lists at most twenty of them", async () => {
    const { s } = await withRefused(Array.from({ length: 23 }, (_, n) => "i" + n));
    const st = await state(s);
    expect([st.refused.changes.length, st.refused.more]).toEqual([20, 3]);
  });

  it("are saved again, or discarded, on request, and a sync follows a save", async () => {
    const { s, vault, ids } = await withRefused(["Bank", "Mail"]);
    const soon = vi.spyOn(s, "syncSoon");
    await ask(s, { type: "saveRefused", vault: "personal", id: ids[0]! });
    expect(soon).toHaveBeenCalled();
    expect(vault.status()).toMatchObject({ pending: 1, rejected: 1 });
    await ask(s, { type: "discardRefused", vault: "personal", id: ids[1]! });
    expect(vault.status().rejected).toBe(0);
    await vault.sync();
    expect(vault.items().map((i) => i.payload.name)).toEqual(["Bank"]);
    await expect(ask(s, { type: "saveRefused", vault: "personal", id: ids[0]! })).rejects.toThrow(/not_found/);
    await expect(ask(s, { type: "saveRefused", vault: "nope", id: ids[0]! })).rejects.toThrow(/unknown_vault/);
    expect(["saveRefused", "discardRefused"].every((type) => isRequest({ type }) && !PASSIVE_REQUESTS.has(type as never))).toBe(true);
  });
});
