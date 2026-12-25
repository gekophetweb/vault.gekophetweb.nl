import { beforeEach, describe, expect, it, vi } from "vitest";
import { newItemPayload } from "@vault/core";
import { ExtensionSession } from "./session";
import { IdbStorage } from "./storage/idb";
import { local } from "./storage/stores";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-25, eighth round.
beforeEach(() => {
  installFastArgon2();
});
let n = 0;
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

describe("a sign-in that ends without opening, on a browser that never held this account", () => {
  async function world() {
    const server = await fakeServer({ totp: "123456" });
    const storage = new IdbStorage(`eighth-${n++}`);
    const s = new ExtensionSession({ storage, fetch: server.fetch as unknown as typeof fetch, deviceName: "Chrome extension" });
    await s.ready;
    await s.signIn("a@example.com", server.password);
    expect(s.state().totpRequired).toBe(true);
    return { server, storage, s };
  }
  const left = async (storage: IdbStorage) => {
    const rec = await storage.getAccount(USER_ID);
    return { record: rec && Object.keys(rec), lastUser: await local.getLastUser() };
  };

  it("cancelled ('Start over') while the record is written: nothing stays", async () => {
    const w = await world();
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    const reached = vi.fn();
    const real = w.storage.putAccount.bind(w.storage);
    vi.spyOn(w.storage, "putAccount").mockImplementation(async (r) => {
      reached();
      await wait;
      return real(r);
    });
    const run = w.s.submitTotp("123456").then(() => "opened", (e: unknown) => String(e));
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
    const cancelled = w.s.cancelSignIn();
    release();
    await run;
    await cancelled;
    await settle();
    expect(w.s.state()).toMatchObject({ phase: "anon", userId: null });
    expect(await left(w.storage)).toEqual({ record: null, lastUser: null });
  });

  it("failed because the vault couldn't be stored: nothing stays", async () => {
    const w = await world();
    vi.spyOn(w.storage, "save").mockRejectedValue(new DOMException("quota", "QuotaExceededError"));
    await expect(w.s.submitTotp("123456")).rejects.toThrow();
    await settle();
    expect(w.s.state()).toMatchObject({ phase: "anon", userId: null });
    expect(await left(w.storage)).toEqual({ record: null, lastUser: null });
  });

  it("control: what the browser held before stays, queued changes included", async () => {
    const w = await world();
    await w.s.submitTotp("123456");
    await w.s.account()!.sync();
    w.server.state.offline = true;
    await w.s.account()!.personal.saveItem(null, newItemPayload({ name: "Not sent yet" }), null);
    await w.s.lock();
    await settle();
    w.server.state.offline = false;
    await w.s.signIn("a@example.com", w.server.password);
    vi.spyOn(w.storage, "putAccount").mockRejectedValueOnce(new DOMException("quota", "QuotaExceededError"));
    await expect(w.s.submitTotp("123456")).rejects.toThrow();
    await settle();
    expect(w.s.state().phase).toBe("anon");
    expect(await w.storage.getAccount(USER_ID)).not.toBeNull();
    expect((await w.storage.load(USER_ID, "personal"))!.pending).toHaveLength(1);
  });
});
