import { beforeEach, describe, expect, it, vi } from "vitest";
import { IdbStorage } from "./idb-storage";
import { RECOVERED_KEY_UNSEEN, Session, refreshKey, unsavedRecoveryFlag } from "./session";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-23, fourth round (L9, L10, L11).
beforeEach(() => {
  installFastArgon2();
  localStorage.clear();
});

const OTHER = "0190a000-0000-7000-8000-0000000000ff";
let n = 0;
const storage = () => new IdbStorage(`fourth-round-${n++}`);
type Fetch = typeof fetch;
const open = async (fetch: unknown, store = storage()) => {
  const s = new Session({ storage: store, local: localStorage, fetch: fetch as Fetch, baseUrl: "", signedRosters: false });
  await s.ready;
  return s;
};
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

/** One server with two accounts: a@ (USER_ID) and b@ (OTHER). `hold(path)` keeps A's requests to it waiting. */
async function twoUsers() {
  const [a, b] = [await fakeServer(), await fakeServer({ password: "bobs own long password here" })];
  const holds = new Map<string, Promise<void>>();
  const seen: string[] = [];
  let bToken: string | null = null;
  const fetch = async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input), "http://x").pathname;
    const body = typeof init?.body === "string" ? init.body : "";
    const auth = new Headers(init?.headers).get("authorization");
    const isB = body.includes("b@example.com") || (bToken !== null && (auth === `Bearer ${bToken}` || body.includes(bToken)));
    if (isB) {
      const r = (await b.fetch(input as never, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...(auth ? { authorization: auth.replace(/b-/, "") } : {}) }, ...(body ? { body: body.replaceAll("b@example.com", "a@example.com") } : {}) } as never)) as Response;
      const text = (await r.text()).replaceAll(USER_ID, OTHER);
      if (path === "/api/auth/login" && r.ok) {
        const o = JSON.parse(text) as { accessToken: string };
        bToken = `b-${o.accessToken}`;
        return new Response(JSON.stringify({ ...o, accessToken: bToken }), { status: r.status, headers: { "content-type": "application/json" } });
      }
      return new Response(r.status === 204 ? null : text, { status: r.status, headers: { "content-type": "application/json" } });
    }
    const r = (await a.fetch(input as never, init as never)) as Response;
    seen.push(path);
    await holds.get(path);
    return r;
  };
  return { a, b, fetch, seen, hold: (path: string, p: Promise<void>) => holds.set(path, p), free: (path: string) => holds.delete(path) };
}

describe("a late sign-in (L9)", () => {
  it("doesn't take the place of the user who signed in after it, and its server session ends", async () => {
    const w = await twoUsers();
    const s = await open(w.fetch);
    const g = gate();
    w.hold("/api/auth/login", g.wait);
    const late = s.completeLogin(await s.prepareLogin("a@example.com", w.a.password)).then(
      () => "opened",
      () => "ended",
    );
    await vi.waitFor(() => expect(w.seen).toContain("/api/auth/login"));
    await s.completeLogin(await s.prepareLogin("b@example.com", w.b.password));
    const account = s.account;
    g.open();
    expect(await late).toBe("ended");
    expect(s.state()).toMatchObject({ phase: "unlocked", userId: OTHER, email: "b@example.com" });
    expect(s.account).toBe(account);
    expect(account!.personal.isClosed()).toBe(false);
    expect(localStorage.getItem(refreshKey(USER_ID))).toBeNull();
    expect(localStorage.getItem(refreshKey(OTHER))).not.toBeNull();
    await vi.waitFor(() => expect(w.seen).toContain("/api/auth/logout"));
    s.dispose();
  });

  it("opens nothing once the sign-in page was left, before or after the server answered", async () => {
    for (const when of ["before", "after"]) {
      localStorage.clear();
      const server = await fakeServer();
      const store = storage();
      const s = await open(server.fetch, store);
      const g = gate();
      const attempt = await s.prepareLogin("a@example.com", server.password);
      if (when === "after") {
        const put = store.putAccount.bind(store);
        vi.spyOn(store, "putAccount").mockImplementation(async (r) => (await g.wait, put(r)));
      }
      if (when === "before") s.cancelLogin();
      const run = s.completeLogin(attempt).then(
        () => "opened",
        () => "ended",
      );
      if (when === "after") {
        await vi.waitFor(() => expect(store.putAccount).toHaveBeenCalled());
        s.cancelLogin();
        g.open();
      }
      expect(await run).toBe("ended");
      expect(s.state()).toMatchObject({ phase: "anon", userId: null });
      expect(s.account).toBeNull();
      expect(localStorage.getItem(refreshKey(USER_ID))).toBeNull();
      s.dispose();
    }
  });

  it("a session that ends slowly doesn't sign out the next user", async () => {
    const w = await twoUsers();
    const s = await open(w.fetch);
    await s.completeLogin(await s.prepareLogin("a@example.com", w.a.password));
    const g = gate();
    w.hold("/api/auth/logout", g.wait);
    const ending = (s as unknown as { abortLogin(id: string): Promise<void> }).abortLogin(USER_ID);
    await vi.waitFor(() => expect(w.seen).toContain("/api/auth/logout"));
    w.free("/api/auth/logout");
    await s.logout(() => true);
    await s.completeLogin(await s.prepareLogin("b@example.com", w.b.password));
    g.open();
    await ending;
    expect(s.state()).toMatchObject({ phase: "unlocked", userId: OTHER });
    expect(s.account).not.toBeNull();
    s.dispose();
  });
});

describe("the warning about an unsaved recovery key (L10)", () => {
  it.each(["offline", "refused"])("stays when a re-encryption changed nothing (%s)", async (how) => {
    const server = await fakeServer();
    const s = await open(server.fetch);
    localStorage.setItem("vault.recoveryUnsaved.email.a@example.com", "1");
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    const mark = localStorage.getItem(unsavedRecoveryFlag(USER_ID));
    expect(mark).not.toBeNull();
    await s.syncAndWait();
    let committed = false;
    if (how === "offline") server.state.offline = true;
    else {
      const real = server.fetch.getMockImplementation()!;
      server.fetch.mockImplementation(async (input, init) => {
        if (!String(input).endsWith("/commit")) return real(input, init);
        committed = true;
        return new Response(JSON.stringify({ code: "validation", message: "No" }), { status: 400, headers: { "content-type": "application/json" } });
      });
    }
    await expect(s.rotateAccountKey(server.password)).rejects.toBeDefined();
    expect(committed).toBe(how === "refused");
    expect(localStorage.getItem(unsavedRecoveryFlag(USER_ID))).toBe(mark);
    s.dispose();
    const later = await open(server.fetch);
    expect(later.keyNotice()).toBe(RECOVERED_KEY_UNSEEN);
    later.dispose();
  });

  it("isn't made up when there was none", async () => {
    const server = await fakeServer();
    const s = await open(server.fetch);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    await s.syncAndWait();
    server.state.offline = true;
    await expect(s.rotateAccountKey(server.password)).rejects.toBeDefined();
    expect(localStorage.getItem(unsavedRecoveryFlag(USER_ID))).toBeNull();
    s.dispose();
  });
});

describe("signing out during a re-encryption (L11)", () => {
  it.each(["the cache", "the record"])("leaves no account record behind (%s)", async (held) => {
    const server = await fakeServer();
    const store = storage();
    const s = await open(server.fetch, store);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    await s.syncAndWait();
    const g = gate();
    const reached = vi.fn();
    if (held === "the record") {
      const put = store.putAccount.bind(store);
      vi.spyOn(store, "putAccount").mockImplementation(async (r) => (reached(), await g.wait, put(r)));
    } else {
      // Any other write of the move to the new key.
      const save = store.save.bind(store);
      vi.spyOn(store, "save").mockImplementation(async (...a) => {
        if (server.state.rotated) {
          reached();
          await g.wait;
        }
        return save(...a);
      });
    }
    const run = s.rotateAccountKey(server.password).catch(() => undefined);
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
    const out = s.logout(() => true);
    setTimeout(g.open, 100);
    await Promise.all([out, run]);
    expect(s.state()).toMatchObject({ phase: "anon", userId: null });
    expect(await store.getAccount(USER_ID)).toBeNull();
    expect(await store.listSpaces(USER_ID)).toEqual([]);
    // The user can sign in again as usual.
    vi.restoreAllMocks();
    installFastArgon2();
    s.dispose();
  });
});
