import { beforeEach, expect, it, vi } from "vitest";
import { newItemPayload } from "@vault/core";
import { IdbStorage } from "./idb-storage";
import { LAST_USER_KEY, LOGOUT_WAIT_MS, Session, type WriterLocks } from "./session";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-25, ninth round, findings 6 and 7: a sign-out waited for the server without a limit before it
// cleared anything, and an unlock meanwhile left the vault open behind the sign-in page.
let n = 0;
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));
beforeEach(() => {
  installFastArgon2();
  localStorage.clear();
});
const locks: WriterLocks = { request: async (_n, _o, cb) => cb({}) };
const NOTHING = { record: false, refresh: false, lastUser: false, spaces: 0 };
const left = async (db: string) => ({
  record: (await new IdbStorage(db).getAccount(USER_ID)) !== null,
  refresh: localStorage.getItem(`vault.refresh.${USER_ID}`) !== null,
  lastUser: localStorage.getItem(LAST_USER_KEY) !== null,
  spaces: (await new IdbStorage(db).listSpaces(USER_ID)).length,
});
const within = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => "done"), settle(ms).then(() => "still waiting")]);

async function world(hold?: RegExp) {
  const server = await fakeServer();
  const db = `ninth-signout-${n++}`;
  const held = vi.fn();
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://x").pathname;
    if (!hold?.test(path)) return server.fetch(input, init);
    held(path);
    return new Promise<Response>(() => undefined);
  }) as typeof globalThis.fetch;
  const s = new Session({ storage: new IdbStorage(db), local: localStorage, fetch, baseUrl: "", signedRosters: false, events: new EventTarget(), locks });
  await s.ready;
  const signIn = async () => s.completeLogin(await s.prepareLogin("a@example.com", server.password));
  await signIn();
  await s.account!.personal.saveItem(null, newItemPayload({ name: "Bank", password: "hunter2" }), null);
  await s.syncAndWait();
  /** From here on a sync gets no answer until the returned function is called. */
  const holdSync = async () => {
    let answer!: () => void;
    server.state.syncGate = new Promise((r) => (answer = r));
    void s.syncAndWait().catch(() => undefined);
    await settle();
    return () => {
      server.state.syncGate = null;
      answer();
    };
  };
  return { s, server, db, held, holdSync, signIn };
}

it("a re-encryption the server doesn't answer, and a try to unlock: the sign-out still clears the device", async () => {
  const w = await world(/key-rotation|rotate/);
  void w.s.rotateAccountKey(w.server.password).catch(() => undefined);
  await vi.waitFor(() => expect(w.held).toHaveBeenCalled(), { timeout: 3000 });
  w.s.lock();
  void w.s.unlock(w.server.password).catch(() => undefined);
  await settle();
  expect(await within(w.s.logout(() => true), LOGOUT_WAIT_MS + 3000)).toBe("done");
  expect(w.s.state().phase).toBe("anon");
  expect(await left(w.db)).toEqual(NOTHING);
  w.s.dispose();
}, 20_000);

it.each([
  ["open", false],
  ["locked", true],
])("a sync the server doesn't answer, the vault %s: signed out at once, also after the answer, and the next sign-in works", async (_, locked) => {
  const w = await world();
  const answer = await w.holdSync();
  if (locked) w.s.lock();
  expect(await within(w.s.logout(() => true), 2000)).toBe("done");
  expect(w.s.state().phase).toBe("anon");
  expect(await left(w.db)).toEqual(NOTHING);
  answer();
  await settle(300);
  expect(await left(w.db)).toEqual(NOTHING);
  await w.holdSync();
  w.server.state.syncGate = null;
  expect(await within(w.signIn(), 3000)).toBe("done");
  expect(w.s.state().phase).toBe("unlocked");
  w.s.dispose();
}, 20_000);

it("an unlock while the sign-out waits for the server opens nothing", async () => {
  const w = await world(/auth\/(logout|end-session)/);
  const out = w.s.logout(() => true);
  await settle(200);
  expect(w.s.state().phase).toBe("locked");
  await expect(w.s.unlock(w.server.password)).rejects.toMatchObject({ code: "not_signed_in" });
  await out;
  expect(w.s.state().phase).toBe("anon");
  expect(w.s.account).toBeNull();
  expect(await left(w.db)).toEqual(NOTHING);
  w.s.dispose();
}, 20_000);
