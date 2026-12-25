import { beforeEach, describe, expect, it, vi } from "vitest";
import { IdbStorage } from "./idb-storage";
import { Session, type WriterLocks } from "./session";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";
import { teamWorld, type TeamWorld } from "./test/teams";

// Security review 2026-12-25, seventh round.
const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  installFastArgon2();
  localStorage.clear();
});

describe("a space list upload the server answers late", () => {
  /** Holds the answer to the next space list upload of the signed-in user. */
  function holdPut(w: TeamWorld) {
    const api = (w.session as unknown as { deps: { accountApi: { putSpaceList: (b: { enc: string; baseRevision: number }) => Promise<{ revision: number }> } } }).deps.accountApi;
    const real = api.putSpaceList;
    let release!: () => void;
    let reached!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    const arrived = new Promise<void>((r) => (reached = r));
    api.putSpaceList = async (b) => {
      api.putSpaceList = real;
      const res = await real(b);
      reached();
      await wait;
      return res;
    };
    return { release, arrived };
  }

  it("a sign-out meanwhile leaves nothing of the teams behind", async () => {
    const w = await teamWorld();
    const h = holdPut(w);
    const creating = w.session.account!.createTeam("Secret project").catch(() => undefined);
    await h.arrived;
    expect(await w.session.logout(() => true)).toBe(true);
    h.release();
    await creating;
    await settle();
    expect(await w.storage.loadTeams(USER_ID)).toBeNull();
    w.session.dispose();
  });

  it("after a lock and an unlock, the record of the account open now stays", async () => {
    const w = await teamWorld();
    const h = holdPut(w);
    const creating = w.session.account!.createTeam("One").catch(() => undefined);
    await h.arrived;
    w.session.lock();
    await w.session.unlock(w.server.password);
    await w.session.syncAndWait();
    await w.session.account!.createTeam("Two");
    const stored = await w.storage.loadTeams(USER_ID);
    h.release();
    await creating;
    await settle();
    expect(await w.storage.loadTeams(USER_ID)).toEqual(stored);
    w.session.dispose();
  });
});

type Server = Awaited<ReturnType<typeof fakeServer>>;
type FetchArgs = Parameters<typeof fetch>;
const USER_B = "0190a000-0000-7000-8000-0000000000b2";
let n = 0;
const json = (status: number, body: unknown) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refused = () => json(401, { code: "unauthorized", message: "Unknown session" });

/** The fake server with its sessions, as in session-sixth-round.test.ts, and a second user (b@example.com). */
function withSessions(server: Server) {
  const open = new Map<string, string>();
  let last = 0;
  const tokens = (id: string) => ({ accessToken: `access.${id}`, refreshToken: `refresh.${id}`, signOutToken: `out.${id}` });
  const ofToken = (t: string) => t.split(".")[1] ?? "";
  const answer = { logout: null as null | ((id: string) => Promise<Response> | null) };
  const fetch = async (...[input, init]: FetchArgs): Promise<Response> => {
    const path = new URL(String(input), "http://x").pathname;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
    const access = ofToken(new Headers(init?.headers).get("authorization") ?? "");
    if (path === "/api/auth/login") {
      const res = await server.fetch(input, init);
      if (!res.ok) return res;
      const id = `S${++last}`;
      open.set(id, body.email!);
      const userId = body.email === "b@example.com" ? USER_B : USER_ID;
      const answered = (await res.json()) as { keys: Record<string, unknown> | null };
      // User B has no keys yet (the fake server keeps one account, whose signature names user A).
      const keys = userId === USER_B ? null : answered.keys;
      return json(200, { ...answered, keys, userId, ...tokens(id) });
    }
    if (path === "/api/auth/refresh") return open.has(ofToken(body.refreshToken!)) ? json(200, tokens(ofToken(body.refreshToken!))) : refused();
    if (path === "/api/auth/end-session") return open.delete(ofToken(body.signOutToken!)) ? json(204, null) : refused();
    if (path === "/api/auth/logout") {
      const held = answer.logout?.(access);
      if (held) return held;
      return open.delete(access) ? json(204, null) : refused();
    }
    if (path === "/api/sync" && !open.has(access)) return refused();
    return server.fetch(input, init);
  };
  return { fetch: fetch as typeof globalThis.fetch, open, answer };
}

function browserLocks(): WriterLocks & { names: string[] } {
  const held = new Set<string>();
  const names: string[] = [];
  return {
    names,
    async request(name, _o, cb) {
      if (held.has(name)) return cb(null);
      held.add(name);
      names.push(name);
      try {
        return await cb({});
      } finally {
        held.delete(name);
      }
    },
  };
}

/** localStorage as one tab sees it: every write tells the other tabs, as a browser does. */
class Browser {
  tabs = new Map<Storage, EventTarget>();
  storageFor(): Storage {
    const self: Storage = {
      get length() {
        return localStorage.length;
      },
      key: (i) => localStorage.key(i),
      getItem: (k) => localStorage.getItem(k),
      clear: () => localStorage.clear(),
      setItem: (k, v) => {
        const oldValue = localStorage.getItem(k);
        localStorage.setItem(k, v);
        if (oldValue !== v) this.tell(self, k, oldValue, v);
      },
      removeItem: (k) => {
        const oldValue = localStorage.getItem(k);
        localStorage.removeItem(k);
        if (oldValue !== null) this.tell(self, k, oldValue, null);
      },
    } as Storage;
    this.tabs.set(self, new EventTarget());
    return self;
  }
  private tell(from: Storage, key: string, oldValue: string | null, newValue: string | null) {
    for (const [s, events] of this.tabs) {
      if (s !== from) setTimeout(() => events.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue })), 0);
    }
  }
}

async function tab(b: Browser, fetch: typeof globalThis.fetch, db: string, locks: WriterLocks) {
  const local = b.storageFor();
  const storage = new IdbStorage(db);
  const s = new Session({ storage, local, fetch, baseUrl: "", locks, signedRosters: false, events: b.tabs.get(local)! });
  await s.ready;
  return { s, storage };
}
const signIn = async (s: Session, server: Server, email = "a@example.com") => s.completeLogin(await s.prepareLogin(email, server.password));
const stored = () => Object.keys(localStorage).filter((k) => /refresh|signOut|lastUser/i.test(k)).sort();

async function twoTabs() {
  const server = await fakeServer();
  const srv = withSessions(server);
  const b = new Browser();
  const db = `seventh-tabs-${n++}`;
  const locks = browserLocks();
  const one = await tab(b, srv.fetch, db, locks); // left on the sign-in page
  const two = await tab(b, srv.fetch, db, locks);
  await signIn(two.s, server);
  await two.s.syncAndWait();
  await settle();
  return { server, srv, one, two, locks, db };
}


const recordOf = (db: string, userId: string) => new IdbStorage(db).getAccount(userId);

describe("a sign-in in one tab while another tab's sign-out waits for the server", () => {
  /** Tab two signs out of S1; its answer waits until `answer` is called. */
  async function slowSignOut() {
    const w = await twoTabs();
    let answer!: (r: Response) => void;
    w.srv.answer.logout = (id) => (id === "S1" ? new Promise((r) => (answer = r)) : null);
    const out = w.two.s.logout(() => true);
    await settle();
    return { ...w, out, answer: (r: Response) => answer(r), done: () => (w.one.s.dispose(), w.two.s.dispose()) };
  }

  it("leaves another user's new sign-in alone, and still removes what it was asked to", async () => {
    const w = await slowSignOut();
    await signIn(w.one.s, w.server, "b@example.com");
    expect(w.one.s.state()).toMatchObject({ phase: "unlocked", userId: USER_B });
    w.srv.open.delete("S1");
    w.answer(json(204, null));
    await w.out;
    await settle(100);
    expect(w.one.s.state()).toMatchObject({ phase: "unlocked", userId: USER_B });
    expect(w.one.s.lastUser()?.userId).toBe(USER_B);
    expect(stored()).toHaveLength(3);
    expect(stored().filter((k) => k.includes(USER_ID))).toEqual([]);
    expect([...w.srv.open.keys()]).toEqual(["S2"]);
    expect(await recordOf(w.db, USER_ID)).toBeNull();
    expect(w.two.s.state().phase).toBe("anon");
    w.done();
  });

  it("leaves the same user's new sign-in alone, with what this device holds for it", async () => {
    const w = await slowSignOut();
    await signIn(w.one.s, w.server);
    w.answer(json(204, null));
    await w.out;
    await settle(100);
    expect(w.one.s.state().userId).toBe(USER_ID);
    expect(w.one.s.lastUser()?.userId).toBe(USER_ID);
    expect(stored()).toHaveLength(3);
    expect(await recordOf(w.db, USER_ID)).not.toBeNull();
    expect([...w.srv.open.keys()]).toEqual(["S2"]);
    expect(w.two.s.state().phase).toBe("anon");
    w.done();
  });

  it("doesn't end the new session at the server when its own is refused as over", async () => {
    const w = await slowSignOut();
    await signIn(w.one.s, w.server);
    w.answer(refused());
    await w.out;
    await settle(100);
    expect([...w.srv.open.keys()]).toEqual(["S2"]);
    expect(stored()).toHaveLength(3);
    w.done();
  });

  it("control: with no new sign-in, everything goes", async () => {
    const w = await slowSignOut();
    w.answer(json(204, null));
    await w.out;
    await settle();
    expect(stored()).toEqual([]);
    expect(await recordOf(w.db, USER_ID)).toBeNull();
    w.done();
  });
});

it("a sign-out clears the vaults here when the browser doesn't give this site its storage any more", async () => {
  const w = await twoTabs();
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new DOMException("denied", "SecurityError");
  });
  try {
    await w.two.s.logout(() => true);
  } finally {
    read.mockRestore();
  }
  expect(await recordOf(w.db, USER_ID)).toBeNull();
  expect(w.two.s.state().phase).toBe("anon");
  w.one.s.dispose();
  w.two.s.dispose();
});

describe("a sign-out in another tab while this tab is finishing its sign-in", () => {
  /** Tab one's sign-in, held while it writes the account record; tab two is locked, so tab one may write. */
  async function finishing(email?: string) {
    const w = await twoTabs();
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    const reached = vi.fn();
    const real = w.one.storage.putAccount.bind(w.one.storage);
    vi.spyOn(w.one.storage, "putAccount").mockImplementation(async (r) => {
      reached();
      await wait;
      return real(r);
    });
    w.two.s.lock();
    await settle();
    const run = signIn(w.one.s, w.server, email).then(
      () => "opened",
      (e: unknown) => String(e),
    );
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
    return { ...w, run, release, done: () => (w.one.s.dispose(), w.two.s.dispose()) };
  }

  it("the sign-in ends, and nothing of the account comes back", async () => {
    const w = await finishing();
    await w.two.s.logout(() => true);
    await settle();
    w.release();
    expect(await w.run).toContain("cancelled");
    await settle(100);
    expect(await recordOf(w.db, USER_ID)).toBeNull();
    expect(stored()).toEqual([]);
    expect(w.one.s.state()).toMatchObject({ phase: "anon", userId: null });
    expect([...w.srv.open.keys()]).toEqual([]);
    w.done();
  });

  it("the sign-in of someone else goes on", async () => {
    const w = await finishing("b@example.com");
    await w.two.s.logout(() => true);
    await settle();
    w.release();
    expect(await w.run).toBe("opened");
    await settle(100);
    expect(w.one.s.state()).toMatchObject({ phase: "unlocked", userId: USER_B });
    expect(stored().filter((k) => k.includes(USER_ID))).toEqual([]);
    expect(await recordOf(w.db, USER_ID)).toBeNull();
    expect([...w.srv.open.keys()]).toEqual(["S2"]);
    w.done();
  });
});
