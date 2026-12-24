import { beforeEach, describe, expect, it } from "vitest";
import { IdbStorage } from "./idb-storage";
import { LAST_USER_KEY, SIGN_OUT_UNSURE_NOTICE, Session, type WriterLocks } from "./session";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-24, sixth round: a sign-out ends every session this browser had, or says that it isn't sure.
type Server = Awaited<ReturnType<typeof fakeServer>>;
type FetchArgs = Parameters<typeof fetch>;
let n = 0;

beforeEach(() => {
  installFastArgon2();
  localStorage.clear();
});

const json = (status: number, body: unknown) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refused = () => json(401, { code: "unauthorized", message: "Unknown session" });

/** The fake server with the sessions of a real one: each sign-in opens one, with tokens of its own. */
function withSessions(server: Server, opts: { signOutTokens?: boolean } = {}) {
  const open = new Set<string>();
  let last = 0;
  const tokens = (id: string) => ({
    accessToken: `access.${id}`,
    refreshToken: `refresh.${id}`,
    ...(opts.signOutTokens === false ? {} : { signOutToken: `out.${id}` }),
  });
  const ofToken = (t: string) => t.split(".")[1] ?? "";
  const answer = { logout: null as null | (() => Promise<Response>) };
  const fetch = async (...[input, init]: FetchArgs): Promise<Response> => {
    const path = new URL(String(input), "http://x").pathname;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
    const access = ofToken(new Headers(init?.headers).get("authorization") ?? "");
    if (path === "/api/auth/login") {
      const res = await server.fetch(input, init);
      if (!res.ok) return res;
      const id = `S${++last}`;
      open.add(id);
      return json(200, { ...((await res.json()) as object), ...tokens(id) });
    }
    if (path === "/api/auth/refresh") return open.has(ofToken(body.refreshToken!)) ? json(200, tokens(ofToken(body.refreshToken!))) : refused();
    if (path === "/api/auth/end-session") return open.delete(ofToken(body.signOutToken!)) ? json(204, null) : refused();
    if (path === "/api/auth/logout") {
      if (answer.logout) return answer.logout();
      return open.delete(access) ? json(204, null) : refused();
    }
    if (path === "/api/sync" && !open.has(access)) return refused();
    return server.fetch(input, init);
  };
  return { fetch: fetch as typeof globalThis.fetch, open, answer };
}

/** navigator.locks of one browser. */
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

async function tab(fetch: typeof globalThis.fetch, db: string, locks = browserLocks()) {
  const events = new EventTarget();
  const s = new Session({ storage: new IdbStorage(db), local: localStorage, fetch, baseUrl: "", locks, signedRosters: false, events });
  await s.ready;
  return { s, events };
}
const signIn = async (s: Session, server: Server) => s.completeLogin(await s.prepareLogin("a@example.com", server.password));
const settle = () => new Promise((r) => setTimeout(r, 50));
const stored = () => Object.keys(localStorage).filter((k) => /refresh|signOut/i.test(k));

describe("signing in from two tabs that were both on the sign-in page", () => {
  it("leaves one session, and signing out in the first tab ends it", async () => {
    const server = await fakeServer();
    const srv = withSessions(server);
    const [db, locks] = [`sixth-${n++}`, browserLocks()];
    const one = await tab(srv.fetch, db, locks);
    const two = await tab(srv.fetch, db, locks);
    await signIn(one.s, server);
    await one.s.syncAndWait();
    await signIn(two.s, server);
    await settle();
    expect(two.s.inOtherTab()).toBe(true);
    expect([...srv.open]).toEqual(["S2"]);
    // The first tab goes on with the session that is left.
    await one.s.syncAndWait();
    expect(one.s.state().phase).toBe("unlocked");

    const oldValue = localStorage.getItem(LAST_USER_KEY);
    await one.s.logout(() => true);
    two.events.dispatchEvent(new StorageEvent("storage", { key: LAST_USER_KEY, oldValue, newValue: null }));
    await settle();
    expect([...srv.open]).toEqual([]);
    expect(stored()).toEqual([]);
    expect(one.s.signInNotice()).toBeNull();
    one.s.dispose();
    two.s.dispose();
  });

  it("ends the session of another user who was signed in", async () => {
    const server = await fakeServer();
    const srv = withSessions(server);
    srv.open.add("other");
    localStorage.setItem("vault.refresh.someone-else", "refresh.other");
    localStorage.setItem("vault.signOut.someone-else", "out.other");
    const one = await tab(srv.fetch, `sixth-${n++}`);
    await signIn(one.s, server);
    await settle();
    expect([...srv.open]).toEqual(["S1"]);
    expect(stored().sort()).toEqual([`vault.refresh.${USER_ID}`, `vault.signOut.${USER_ID}`]);
    one.s.dispose();
  });

  it("works with a server that gives no sign-out tokens", async () => {
    const server = await fakeServer();
    const srv = withSessions(server, { signOutTokens: false });
    const one = await tab(srv.fetch, `sixth-${n++}`);
    await signIn(one.s, server);
    expect(one.s.state().phase).toBe("unlocked");
    expect(stored()).toEqual([`vault.refresh.${USER_ID}`]);
    one.s.dispose();
  });
});

describe("a sign-out the server doesn't confirm", () => {
  const signedIn = async () => {
    const server = await fakeServer();
    const srv = withSessions(server);
    const { s } = await tab(srv.fetch, `sixth-${n++}`);
    await signIn(s, server);
    return { srv, s };
  };

  it.each([
    ["offline", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a server error", async () => json(500, { code: "internal", message: "down" })],
  ])("says so on the sign-in page (%s)", async (_what, logout) => {
    const { srv, s } = await signedIn();
    srv.answer.logout = logout;
    expect(await s.logout(() => true)).toBe(true);
    expect(s.state().phase).toBe("anon");
    expect(stored()).toEqual([]);
    expect(s.signInNotice()).toBe(SIGN_OUT_UNSURE_NOTICE);
    s.dispose();
  });

  it("says nothing when it is confirmed, or the session was over already", async () => {
    const first = await signedIn();
    await first.s.logout(() => true);
    expect(first.s.signInNotice()).toBeNull();
    first.s.dispose();
    const second = await signedIn();
    second.srv.open.clear();
    await second.s.logout(() => true);
    expect(second.s.state().phase).toBe("anon");
    expect(second.s.signInNotice()).toBeNull();
    second.s.dispose();
  });
});
