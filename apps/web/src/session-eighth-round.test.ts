import { beforeEach, describe, expect, it, vi } from "vitest";
import { IdbStorage } from "./idb-storage";
import { newItemPayload } from "@vault/core";
import { LAST_USER_KEY, SIGN_OUT_UNSURE_NOTICE, Session, type WriterLocks } from "./session";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-25, eighth round.
type Server = Awaited<ReturnType<typeof fakeServer>>;
let n = 0;
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));
beforeEach(() => {
  installFastArgon2();
  localStorage.clear();
});

function browserLocks(): WriterLocks {
  const held = new Set<string>();
  return {
    async request(name, _o, cb) {
      if (held.has(name)) return cb(null);
      held.add(name);
      try {
        return await cb({});
      } finally {
        held.delete(name);
      }
    },
  };
}
function hold(storage: IdbStorage, method: "save" | "putAccount" | "getAccount", when: () => boolean = () => true) {
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  const reached = vi.fn();
  const real = storage[method].bind(storage) as (...a: unknown[]) => Promise<unknown>;
  vi.spyOn(storage, method).mockImplementation((async (...a: unknown[]) => {
    if (when()) {
      reached();
      await wait;
    }
    return real(...a);
  }) as never);
  return { reached, release };
}
async function tab(server: Server, storage: IdbStorage, locks: WriterLocks) {
  const events = new EventTarget();
  const s = new Session({ storage, local: localStorage, fetch: server.fetch as unknown as typeof fetch, baseUrl: "", signedRosters: false, events, locks });
  await s.ready;
  return { s, events };
}
const signIn = async (s: Session, server: Server) => s.completeLogin(await s.prepareLogin("a@example.com", server.password));

describe("a sign-in that is cancelled on a browser that never held this account", () => {
  it.each(["putAccount", "save"] as const)("leaves no account record behind (cancelled during %s)", async (method) => {
    const server = await fakeServer();
    const db = `eighth-cancel-${n++}`;
    const storage = new IdbStorage(db);
    const { s } = await tab(server, storage, browserLocks());
    const h = hold(storage, method);
    const run = signIn(s, server).then(() => "opened", (e: unknown) => String(e));
    await vi.waitFor(() => expect(h.reached).toHaveBeenCalled());
    s.cancelLogin(); // the user left the sign-in page
    h.release();
    expect(await run).not.toBe("opened");
    await settle();
    expect(s.state()).toMatchObject({ phase: "anon", userId: null });
    s.dispose();
    const left = await new IdbStorage(db).getAccount(USER_ID);
    expect({ record: left && Object.keys(left), lastUser: localStorage.getItem(LAST_USER_KEY) }).toEqual({ record: null, lastUser: null });
  });
});

it("a cancelled sign-in keeps what this browser held before, queued changes included", async () => {
  const server = await fakeServer();
  const storage = new IdbStorage(`eighth-kept-${n++}`);
  const { s } = await tab(server, storage, browserLocks());
  await signIn(s, server);
  await s.syncAndWait();
  server.state.offline = true;
  await s.vault!.saveItem(null, newItemPayload({ name: "Not sent yet" }), null);
  s.lock();
  await settle();
  server.state.offline = false;
  const h = hold(storage, "putAccount");
  const run = signIn(s, server).then(() => "opened", (e: unknown) => String(e));
  await vi.waitFor(() => expect(h.reached).toHaveBeenCalled());
  s.cancelLogin();
  h.release();
  expect(await run).toContain("cancelled");
  await settle();
  expect(await storage.getAccount(USER_ID)).not.toBeNull();
  expect((await storage.load(USER_ID))!.pending).toHaveLength(1);
  s.dispose();
});

it("a cancelled sign-in leaves alone what the same user's sign-in in another tab stored meanwhile", async () => {
  const server = await fakeServer();
  let k = 0;
  const ended: unknown[] = [];
  const f: typeof globalThis.fetch = async (input, init) => {
    const res = await server.fetch(input, init);
    const path = new URL(String(input), "http://x").pathname;
    if (path === "/api/auth/end-session") {
      ended.push((JSON.parse(String(init?.body)) as { signOutToken: string }).signOutToken);
      return new Response(null, { status: 204 });
    }
    if (path !== "/api/auth/login" || !res.ok) return res;
    const id = ++k;
    return new Response(JSON.stringify({ ...((await res.json()) as object), refreshToken: `refresh.${id}`, signOutToken: `out.${id}` }), { headers: { "content-type": "application/json" } });
  };
  const db = `eighth-other-${n++}`;
  const locks = browserLocks();
  const storage = new IdbStorage(db);
  const one = await tab({ ...server, fetch: f } as unknown as Server, storage, locks);
  const two = await tab({ ...server, fetch: f } as unknown as Server, new IdbStorage(db), locks);
  const h = hold(storage, "putAccount");
  const run = signIn(one.s, server).catch(() => undefined);
  await vi.waitFor(() => expect(h.reached).toHaveBeenCalled());
  await signIn(two.s, server);
  ended.length = 0; // the second sign-in ends the first one's session
  one.s.cancelLogin();
  h.release();
  await run;
  await settle();
  expect(two.s.state().phase).toBe("unlocked");
  expect(two.s.lastUser()?.userId).toBe(USER_ID);
  expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).toBe("refresh.2");
  expect(await storage.getAccount(USER_ID)).not.toBeNull();
  expect(ended).not.toContain("out.2");
  one.s.dispose();
  two.s.dispose();
});

describe("an unlock in this tab while another tab signs out", () => {
  async function world(oldRecord: boolean) {
    const server = await fakeServer();
    const db = `eighth-unlock-${n++}`;
    const storage = new IdbStorage(db);
    const locks = browserLocks();
    const one = await tab(server, storage, locks);
    await signIn(one.s, server);
    await one.s.syncAndWait();
    const two = await tab(server, new IdbStorage(db), locks);
    // Tab one is reloaded: it shows the lock screen and never had the vault open.
    one.s.lock();
    await settle();
    one.s.dispose();
    const again = await tab(server, storage, locks);
    expect(again.s.state().phase).toBe("locked");
    if (oldRecord) {
      const rec = (await storage.getAccount(USER_ID))!;
      const { keyIds: _gone, ...rest } = rec;
      await storage.putAccount(rest as typeof rec);
    }
    const signOutElsewhere = async () => {
      const oldValue = localStorage.getItem(LAST_USER_KEY);
      await two.s.logout(() => true);
      expect(await new IdbStorage(db).getAccount(USER_ID)).toBeNull();
      again.events.dispatchEvent(new StorageEvent("storage", { key: LAST_USER_KEY, oldValue, newValue: null }));
    };
    return { server, storage, one: again.s, two: two.s, db, signOutElsewhere };
  }
  it("a record from before key fingerprints isn't written back", async () => {
    const w = await world(true);
    const h = hold(w.storage, "putAccount");
    const run = w.one.unlock(w.server.password).then(() => "opened", (e: unknown) => String(e));
    await vi.waitFor(() => expect(h.reached).toHaveBeenCalled());
    await w.signOutElsewhere();
    await settle();
    h.release();
    expect(await run).not.toBe("opened");
    await settle();
    expect(w.one.state()).toMatchObject({ phase: "anon", userId: null });
    const left = await new IdbStorage(w.db).getAccount(USER_ID);
    w.one.dispose();
    w.two.dispose();
    expect(left && Object.keys(left)).toBeNull();
  });
  it("a sign-out while the vault opens leaves nothing", async () => {
    const w = await world(false);
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    const reached = vi.fn();
    const real = w.storage.load.bind(w.storage);
    vi.spyOn(w.storage, "load").mockImplementation(async (...a) => {
      reached();
      await wait;
      return real(...a);
    });
    const run = w.one.unlock(w.server.password).then(() => "opened", (e: unknown) => String(e));
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
    await w.signOutElsewhere();
    await settle();
    release();
    const outcome = await run;
    await settle(150);
    const left = { outcome: outcome === "opened", phase: w.one.state().phase, record: await new IdbStorage(w.db).getAccount(USER_ID), spaces: await new IdbStorage(w.db).listSpaces(USER_ID) };
    w.one.dispose();
    w.two.dispose();
    expect(left).toEqual({ outcome: false, phase: "anon", record: null, spaces: [] });
  });
});

it.each([false, true])("a sign-out ends the session whose tokens it removes, or says it may be open (request lost: %s)", async (lost) => {
  const server = await fakeServer();
  const open = new Set<string>();
  let last = 0;
  let endFails = true;
  const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const refused = () => json(401, { code: "unauthorized", message: "Unknown session" });
  const tokens = (id: string) => ({ accessToken: `access.${id}`, refreshToken: `refresh.${id}`, signOutToken: `out.${id}` });
  const idOf = (t: string | null | undefined) => (t ?? "").split(".")[1] ?? "";
  const f: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input), "http://x").pathname;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
    const access = idOf(new Headers(init?.headers).get("authorization"));
    if (path === "/api/auth/login") {
      const res = await server.fetch(input, init);
      if (!res.ok) return res;
      const id = `S${++last}`;
      open.add(id);
      return json(200, { ...((await res.json()) as object), ...tokens(id) });
    }
    if (path === "/api/auth/refresh") return open.has(idOf(body.refreshToken)) ? json(200, tokens(idOf(body.refreshToken))) : refused();
    if (path === "/api/auth/end-session") {
      if (endFails) throw new TypeError("Failed to fetch"); // one lost request
      return open.delete(idOf(body.signOutToken)) ? json(204, null) : refused();
    }
    if (path === "/api/auth/logout") return open.delete(access) ? json(204, null) : refused();
    if (path === "/api/sync" && !open.has(access)) return refused();
    return server.fetch(input, init);
  };
  const locks = browserLocks();
  const db = `eighth-two-sessions-${n++}`;
  const two = await tab({ ...server, fetch: f } as unknown as Server, new IdbStorage(db), locks); // left on the sign-in page
  const one = await tab({ ...server, fetch: f } as unknown as Server, new IdbStorage(db), locks);
  await signIn(one.s, server);
  await one.s.syncAndWait();
  await signIn(two.s, server); // the same user again: S2 replaces S1's tokens
  await settle();
  endFails = lost;
  await one.s.logout(() => true);
  await settle();
  expect(Object.keys(localStorage).filter((k) => /refresh|signOut/i.test(k))).toEqual([]);
  expect([...open]).toEqual(lost ? ["S2"] : []);
  expect(one.s.signInNotice()).toBe(lost ? SIGN_OUT_UNSURE_NOTICE : null);
  one.s.dispose();
  two.s.dispose();
});
