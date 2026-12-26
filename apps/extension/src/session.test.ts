import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { KdfParamsError, newItemPayload } from "@vault/core";
import { KEY_WENT_BACK, Vault, VaultAccount } from "@vault/vault-client";
import { ExtensionSession, deviceName, rotateSignKeyFromEnv } from "./session";
import { IdbStorage } from "./storage/idb";
import { local, session } from "./storage/stores";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

let dbCounter = 0;
const freshStorage = () => new IdbStorage(`ext-session-test-${++dbCounter}`);
type Server = Awaited<ReturnType<typeof fakeServer>>;
const EMAIL = "a@example.com";

const pathOf = (input: unknown) => new URL(String(input), "http://x").pathname;
const unauthorized = () =>
  new Response(JSON.stringify({ code: "unauthorized", message: "no" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });

function newSession(fetch: typeof globalThis.fetch, storage = freshStorage()) {
  return new ExtensionSession({ storage, fetch, deviceName: "Chrome extension" });
}

async function signedIn(server: Server, storage = freshStorage(), fetch: typeof globalThis.fetch = server.fetch) {
  const s = newSession(fetch, storage);
  await s.ready;
  await s.signIn(EMAIL, server.password);
  // Let the first background sync settle.
  await s.account()!.personal.idle();
  return s;
}

describe("ExtensionSession", () => {
  let argon: { n: number };
  beforeEach(() => {
    argon = installFastArgon2();
  });

  it("signs in and opens the account", async () => {
    const server = await fakeServer();
    const s = newSession(server.fetch);
    await s.ready;
    argon.n = 0;
    expect(s.state()).toMatchObject({ phase: "anon", server: "https://vault.gekophetweb.nl", notice: null });
    await s.signIn(EMAIL, server.password);
    expect(s.state()).toMatchObject({ phase: "unlocked", userId: USER_ID, email: EMAIL, totpRequired: false });
    expect(s.account()).not.toBeNull();
    const login = server.state.requests.find((r) => r.path === "/api/auth/login")!;
    expect(login.body).toMatchObject({ deviceType: "extension", deviceName: "Chrome extension" });
    expect(server.fetch.mock.calls[0]![0]).toBe("https://vault.gekophetweb.nl/api/auth/prelogin");
    const unlocked = await session.getUnlocked();
    expect(unlocked).toMatchObject({ userId: USER_ID, accessToken: "access-1" });
    expect(unlocked!.accountKey).toHaveLength(32);
    expect(await local.getRefreshToken(USER_ID)).toBe("refresh-1");
    expect(await local.getLastUser()).toEqual({ userId: USER_ID, email: EMAIL });
    // No key material in persistent storage, and the refresh token only sealed.
    expect(JSON.stringify(await browser.storage.local.get())).not.toContain("access-1");
    expect(JSON.stringify(await browser.storage.local.get())).not.toContain("refresh-1");
    expect(Object.keys((await browser.storage.local.get("refreshTokensEnc")).refreshTokensEnc as object)).toEqual([USER_ID]);
    expect(argon.n).toBe(1);
  });

  it("starts over from the 2FA step", async () => {
    const server = await fakeServer({ totp: "123456" });
    const s = newSession(server.fetch);
    await s.ready;
    await s.signIn(EMAIL, server.password);
    expect(s.state().totpRequired).toBe(true);
    await s.cancelSignIn();
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: false });
    await expect(s.submitTotp("123456")).rejects.toMatchObject({ code: "no_login" });
    await s.cancelSignIn(); // no attempt: no-op
    expect(s.state().phase).toBe("anon");
  });

  // Security review 2026-12-23, fourth round (L9): the vault opened after all, for whoever sat there by then.
  it.each(["the sign-in", "the vault opening"])("starting over while %s is still running opens nothing", async (what) => {
    const server = await fakeServer({ totp: "123456" });
    const storage = freshStorage();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const reached = vi.fn();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const res = await server.fetch(input, init);
      if (what === "the sign-in" && pathOf(input) === "/api/auth/login" && res.status === 200) {
        reached();
        await held;
      }
      return res;
    };
    if (what === "the vault opening") {
      const put = storage.putAccount.bind(storage);
      vi.spyOn(storage, "putAccount").mockImplementation(async (r) => (reached(), await held, put(r)));
    }
    const s = newSession(fetch, storage);
    await s.ready;
    await s.signIn(EMAIL, server.password);
    const phases: string[] = [];
    s.subscribe(() => phases.push(s.state().phase));
    const code = s.submitTotp("123456");
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
    const over = s.cancelSignIn();
    release();
    await Promise.all([code, over]);
    expect(phases).not.toContain("unlocked");
    expect(s.state()).toMatchObject({ phase: "anon", userId: null, totpRequired: false });
    expect(s.account()).toBeNull();
    expect(await local.getRefreshToken(USER_ID)).toBeNull();
    expect(server.state.requests.map((r) => r.path)).toContain("/api/auth/logout");
    // The next sign-in works as usual.
    await s.signIn(EMAIL, server.password);
    await s.submitTotp("123456");
    expect(s.state().phase).toBe("unlocked");
  });

  it("a 2FA step left open past 5 minutes takes no code: the password is asked again", async () => {
    const server = await fakeServer({ totp: "123456" });
    let now = 1_000_000;
    const s = new ExtensionSession({ storage: freshStorage(), fetch: server.fetch, deviceName: "Chrome extension", now: () => now });
    await s.ready;
    await s.signIn(EMAIL, server.password);
    expect(s.state().totpRequired).toBe(true);
    now += 5 * 60_000 + 1;
    await expect(s.submitTotp("123456")).rejects.toMatchObject({ code: "login_expired" });
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: false });
    await expect(s.submitTotp("123456")).rejects.toMatchObject({ code: "no_login" });
  });

  it("a lock (the auto-lock) ends a 2FA step left open", async () => {
    const server = await fakeServer({ totp: "123456" });
    const s = newSession(server.fetch);
    await s.ready;
    await s.signIn(EMAIL, server.password);
    await s.lock();
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: false });
    await expect(s.submitTotp("123456")).rejects.toMatchObject({ code: "no_login" });
  });

  it("a login reply with another salt than pre-login gave is refused, and its session ended", async () => {
    const server = await fakeServer();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const res = await server.fetch(input, init);
      if (pathOf(input) !== "/api/auth/login" || res.status !== 200) return res;
      const body = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...body, salt: "AAAAAAAAAAAAAAAAAAAAAA" }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const s = newSession(fetch);
    await s.ready;
    await expect(s.signIn(EMAIL, server.password)).rejects.toMatchObject({ code: "login_mismatch" });
    expect(s.state()).toMatchObject({ phase: "anon" });
    expect(server.state.requests.some((r) => r.path === "/api/auth/logout")).toBe(true);
  });

  it("lock and sign-out empty the clipboard", async () => {
    const server = await fakeServer();
    const clear = vi.fn(async () => undefined);
    const s = new ExtensionSession({ storage: freshStorage(), fetch: server.fetch, deviceName: "Chrome extension", clearClipboard: clear });
    await s.ready;
    await s.signIn(EMAIL, server.password);
    await s.account()!.personal.idle();
    await s.lock();
    expect(clear).toHaveBeenCalledTimes(1);
    await s.signOut();
    expect(clear).toHaveBeenCalledTimes(2);
  });

  it("a clipboard clear that hangs doesn't keep the vault open: the key goes first (eighth review)", async () => {
    const server = await fakeServer();
    let calledWithKey: boolean | null = null;
    const clear = vi.fn(async () => {
      calledWithKey = Object.keys(await browser.storage.session.get()).length > 0;
      await new Promise(() => undefined);
    });
    const s = new ExtensionSession({ storage: freshStorage(), fetch: server.fetch, deviceName: "Chrome extension", clearClipboard: clear });
    await s.ready;
    await s.signIn(EMAIL, server.password);
    await s.account()!.personal.idle();
    vi.useFakeTimers();
    try {
      const locking = s.lock();
      await vi.waitFor(() => expect(clear).toHaveBeenCalled());
      expect(calledWithKey).toBe(false);
      expect(s.state().phase).toBe("locked");
      await vi.advanceTimersByTimeAsync(2_000);
      await locking;
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for the 2FA code", async () => {
    const server = await fakeServer({ totp: "123456" });
    const s = newSession(server.fetch);
    await s.ready;
    argon.n = 0;
    await s.signIn(EMAIL, server.password);
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: true });
    expect(argon.n).toBe(1);
    await expect(s.submitTotp("000000")).rejects.toMatchObject({ code: "totp_invalid" });
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: true });
    await s.submitTotp("123456");
    expect(s.state()).toMatchObject({ phase: "unlocked", totpRequired: false });
    expect(argon.n).toBe(1);
    const logins = server.state.requests.filter((r) => r.path === "/api/auth/login");
    expect(logins).toHaveLength(3);
    expect(logins[2]!.body.authKey).toBe(logins[0]!.body.authKey);
    expect(logins[2]!.body.totpCode).toBe("123456");
  });

  it("refuses weak KDF params", async () => {
    const server = await fakeServer({ kdf: { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 } });
    const s = newSession(server.fetch);
    await s.ready;
    argon.n = 0;
    await expect(s.signIn(EMAIL, server.password)).rejects.toBeInstanceOf(KdfParamsError);
    expect(server.paths()).not.toContain("/api/auth/login");
    expect(argon.n).toBe(0);
    expect(s.state().phase).toBe("anon");
  });

  it("a wrong password at sign-in is refused by the server and leaves anon", async () => {
    const server = await fakeServer();
    const s = newSession(server.fetch);
    await s.ready;
    await expect(s.signIn(EMAIL, "wrong")).rejects.toMatchObject({ code: "invalid_credentials" });
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: false });
    expect(await session.getUnlocked()).toBeNull();
  });

  it("reopens after the background restarts", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s1 = await signedIn(server, storage);
    await s1.account()!.personal.saveItem(null, newItemPayload({ name: "Mail" }), null);
    await s1.account()!.personal.idle();

    // The browser stopped the background: a new session over the same stores.
    const before = server.state.requests.length;
    const s2 = newSession(server.fetch, storage);
    expect(s2.state().phase).toBe("loading");
    await s2.ready;
    expect(s2.state()).toMatchObject({ phase: "unlocked", userId: USER_ID, email: EMAIL });
    expect(s2.account()!.personal.items().map((i) => i.payload.name)).toEqual(["Mail"]);
    const after = server.state.requests.slice(before).map((r) => r.path);
    expect(after).not.toContain("/api/auth/login");
    expect(after).not.toContain("/api/auth/prelogin");
    // The key stays in storage.session until lock.
    expect(await session.getUnlocked()).not.toBeNull();
  });

  it("restarts locked when the key is gone from storage.session (browser restarted)", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    await signedIn(server, storage);
    await browser.storage.session.clear();
    const s2 = newSession(server.fetch, storage);
    await s2.ready;
    expect(s2.state()).toMatchObject({ phase: "locked", userId: USER_ID, email: EMAIL });
    expect(s2.account()).toBeNull();
  });

  it("unlock after lock", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.lock();
    expect(s.state()).toMatchObject({ phase: "locked", userId: USER_ID });
    expect(s.account()).toBeNull();
    expect(await session.getUnlocked()).toBeNull();
    expect(await browser.storage.session.get()).toEqual({});

    server.state.offline = true;
    await expect(s.unlock("wrong password")).rejects.toMatchObject({ code: "wrong_password" });
    expect(s.state().phase).toBe("locked");
    await s.unlock(server.password);
    expect(s.state().phase).toBe("unlocked");
    expect(s.account()).not.toBeNull();
    expect(await session.getUnlocked()).toMatchObject({ userId: USER_ID });
  });

  it("a sign-in as another user from the lock screen does not reuse the locked account", async () => {
    const server = await fakeServer();
    const OTHER = "0190a000-0000-7000-8000-0000000000ff";
    let other = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await server.fetch(input, init);
      if (!other || pathOf(input) !== "/api/auth/login" || !res.ok) return res;
      const body = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...body, userId: OTHER }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const s = await signedIn(server, freshStorage(), fetch);
    const first = s.account()!;
    await s.lock();
    other = true;
    server.state.keys = { publicKey: server.state.keys!.publicKey, privateKeyEnc: server.state.keys!.privateKeyEnc }; // the signing key vouches for the first user id
    // The same email and key under another user id is what a server that made the id up would send: asked first.
    await expect(s.signIn(EMAIL, server.password)).rejects.toMatchObject({ code: KEY_WENT_BACK });
    await s.signIn(EMAIL, server.password, { olderKey: true });
    expect(s.state()).toMatchObject({ phase: "unlocked", userId: OTHER });
    expect(s.account()).not.toBe(first);
    expect(first.personal.isClosed()).toBe(true);
    // Only the signed-in user's refresh token is kept.
    expect(await local.getRefreshToken(USER_ID)).toBeNull();
    expect(await local.getRefreshToken(OTHER)).toBe("refresh-1");
  });

  it("drops other users' refresh tokens at sign-in", async () => {
    const server = await fakeServer();
    await local.setRefreshToken("someone-else", "old");
    await signedIn(server);
    expect(await local.getRefreshToken("someone-else")).toBeNull();
    expect(await local.getRefreshToken(USER_ID)).toBe("refresh-1");
  });

  it("restarts locked when storage.session holds another user's key", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    await signedIn(server, storage);
    await session.setUnlocked({ userId: "someone-else", accountKey: new Uint8Array(32).fill(7), accessToken: "x" });
    const s2 = newSession(server.fetch, storage);
    await s2.ready;
    expect(s2.state()).toMatchObject({ phase: "locked", userId: USER_ID });
    expect(s2.account()).toBeNull();
    expect(await browser.storage.session.get()).toEqual({});
  });

  it("online, an unlock with a password changed elsewhere signs out with a notice", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.lock();
    server.state.newSalt = "c29tZSBvdGhlciBzYWx0IG9mIDE2Yg";
    await expect(s.unlock(server.password)).rejects.toMatchObject({ code: "password_changed_elsewhere" });
    expect(s.state()).toMatchObject({ phase: "anon", notice: expect.stringMatching(/changed on another device/) });
    expect(s.account()).toBeNull();
    expect(await session.getUnlocked()).toBeNull();
    expect(await local.getRefreshToken(USER_ID)).toBeFalsy();
  });

  it("sign out during unlock leaves nothing open", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = await signedIn(server, storage);
    await s.lock();
    const unlocking = s.unlock(server.password);
    const signingOut = s.signOut();
    await Promise.allSettled([unlocking, signingOut]);
    expect(s.state()).toMatchObject({ phase: "anon", userId: null });
    expect(s.account()).toBeNull();
    expect(await browser.storage.session.get()).toEqual({});
    expect(await local.getRefreshToken(USER_ID)).toBeNull();
    expect(await storage.getAccount(USER_ID)).toBeNull();
  });

  it("two unlocks at once open one account, and lock locks it", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    await (await signedIn(server, storage)).lock();
    // After a restart while locked there is no kept account: each unlock would open one.
    const s = newSession(server.fetch, storage);
    await s.ready;
    const open = vi.spyOn(VaultAccount, "open");
    await Promise.all([s.unlock(server.password), s.unlock(server.password)]);
    expect(open).toHaveBeenCalledTimes(1);
    const account = s.account()!;
    await s.lock();
    expect(() => account.personal.items()).toThrow();
    expect(await browser.storage.session.get()).toEqual({});
  });

  it("lock during unlock ends locked", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.lock();
    const unlocking = s.unlock(server.password);
    await s.lock();
    await unlocking;
    expect(s.state().phase).toBe("locked");
    expect(s.account()).toBeNull();
    expect(await browser.storage.session.get()).toEqual({});
  });

  it("lock during sign-in ends locked", async () => {
    const server = await fakeServer();
    const s = newSession(server.fetch);
    const signingIn = s.signIn(EMAIL, server.password);
    await s.lock();
    await signingIn;
    expect(s.state().phase).toBe("locked");
    expect(await browser.storage.session.get()).toEqual({});
  });

  it("sign-out drops the key in session storage before the server answers (sixth review)", async () => {
    const server = await fakeServer();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let asked = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (pathOf(input) === "/api/auth/logout") {
        asked = true;
        await held;
      }
      return server.fetch(input, init);
    });
    const s = await signedIn(server, freshStorage(), fetch);
    expect(await browser.storage.session.get()).not.toEqual({});
    const signingOut = s.signOut();
    await vi.waitFor(() => expect(asked).toBe(true));
    expect(await browser.storage.session.get()).toEqual({});
    // Not "unlocked" while waiting: timers and alarms see a closed vault (seventh review).
    expect(s.state().phase).not.toBe("unlocked");
    release();
    await signingOut;
    expect(s.state()).toMatchObject({ phase: "anon", userId: null });
  });

  it("a refresh finishing during sign-out puts no token back", async () => {
    const server = await fakeServer();
    let armed = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (armed && path === "/api/sync" && new Headers(init?.headers).get("Authorization") !== "Bearer access-2") {
        return unauthorized();
      }
      if (armed && path === "/api/auth/refresh") await gate;
      return server.fetch(input, init);
    });
    const s = await signedIn(server, freshStorage(), fetch);
    armed = true;
    s.syncNow();
    await vi.waitFor(() => expect(fetch.mock.calls.some((c) => pathOf(c[0]) === "/api/auth/refresh")).toBe(true));
    const signingOut = s.signOut();
    release();
    await signingOut;
    await new Promise((r) => setTimeout(r, 20));
    expect(await local.getRefreshToken(USER_ID)).toBeNull();
    expect(await browser.storage.local.get("refreshTokens")).toEqual({});
    expect(await browser.storage.session.get()).toEqual({});
  });

  describe("a failure after the server accepted the login ends that session", () => {
    async function expectAborted(server: Server, s: ExtensionSession, error: unknown) {
      await expect(s.signIn(EMAIL, server.password)).rejects.toMatchObject(error as object);
      expect(server.paths()).toContain("/api/auth/logout");
      expect(s.state()).toMatchObject({ phase: "anon", userId: null });
      expect(s.account()).toBeNull();
      expect(await local.getRefreshToken(USER_ID)).toBeNull();
      expect(await browser.storage.session.get()).toEqual({});
    }
    const rewriteLogin = (server: Server, patch: Record<string, unknown>) =>
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await server.fetch(input, init);
        if (pathOf(input) !== "/api/auth/login" || !res.ok) return res;
        const body = (await res.json()) as Record<string, unknown>;
        return new Response(JSON.stringify({ ...body, ...patch }), { status: 200, headers: { "content-type": "application/json" } });
      });

    it("a wrapped key that does not open", async () => {
      const server = await fakeServer();
      const other = await fakeServer({ password: "another password entirely" });
      const s = newSession(rewriteLogin(server, { wrappedAccountKey: other.state.acct.registration.wrappedAccountKey }));
      await expectAborted(server, s, { code: "wrong_password" });
    });

    it("weak KDF params in the login answer", async () => {
      const server = await fakeServer();
      const s = newSession(rewriteLogin(server, { kdf: { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 } }));
      await expectAborted(server, s, { name: "KdfParamsError" });
    });

    it("the cache cannot be written", async () => {
      const server = await fakeServer();
      const storage = freshStorage();
      vi.spyOn(storage, "putAccount").mockRejectedValue(new Error("disk full"));
      const s = newSession(server.fetch, storage);
      await expectAborted(server, s, { message: "disk full" });
    });

    it("the keypair changed on another device", async () => {
      const server = await fakeServer();
      server.state.keys = null;
      server.state.keysConflict = true;
      const s = newSession(server.fetch);
      await expectAborted(server, s, { code: "user_keys_changed" });
    });
  });

  it("unlocks after a restart while locked (offline, from the account record)", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s1 = await signedIn(server, storage);
    await s1.lock();
    server.state.offline = true;
    const s2 = newSession(server.fetch, storage);
    await s2.ready;
    expect(s2.state().phase).toBe("locked");
    await s2.unlock(server.password);
    expect(s2.state().phase).toBe("unlocked");
  });

  it("sign out wipes this browser", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = await signedIn(server, storage);
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Mail" }), null);
    await s.account()!.personal.idle();
    // This browser's team state, here a team whose key it holds and the account doesn't trust.
    await storage.saveTeams(USER_ID, { userId: USER_ID, teams: [], sealedKeys: [], anchorMismatch: ["t9"], trustedAt: [{ teamId: "t9", at: "2026-12-10T00:00:00.000Z" }] });
    expect(await storage.loadTeams(USER_ID)).not.toBeNull();
    await s.signOut();
    expect(s.state()).toMatchObject({ phase: "anon", userId: null, email: null, notice: null });
    // Team keys, trust and mismatches go too: signing in again starts this browser's teams afresh.
    expect(await storage.loadTeams(USER_ID)).toBeNull();
    expect(s.account()).toBeNull();
    expect(server.paths()).toContain("/api/auth/logout");
    expect(await local.getRefreshToken(USER_ID)).toBeNull();
    expect(await session.getUnlocked()).toBeNull();
    expect(await storage.getAccount(USER_ID)).toBeNull();
    expect(await storage.load(USER_ID, "personal")).toBeNull();
    // A restart stays signed out.
    const s2 = newSession(server.fetch, storage);
    await s2.ready;
    expect(s2.state().phase).toBe("anon");
  });

  it("counts unsynced changes, unlocked and locked, and the sign-out then drops them", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = await signedIn(server, storage);
    expect(await s.pendingCount()).toBe(0);
    server.state.offline = true;
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Offline" }), null);
    await s.account()!.personal.idle();
    expect(await s.pendingCount()).toBeGreaterThan(0);
    await s.lock();
    expect(await s.pendingCount()).toBeGreaterThan(0);
    await s.signOut();
    expect(await s.pendingCount()).toBe(0);
  });

  it("counts the changes of a team that is closed here (security review 2026-12-23, fourth round)", async () => {
    const team = "0190a000-0000-7000-8000-0000000000e1";
    const storage = freshStorage();
    const s = await signedIn(await fakeServer(), storage);
    const mine = (await storage.load(USER_ID, "personal"))!;
    await storage.save(USER_ID, team, { ...mine, spaceId: team, pending: [{ op: "deleteItem", id: team, baseRevision: 1, queuedAt: "2026-12-23T00:00:00.000Z" }] });
    expect(s.account()!.teams()).toEqual([]);
    expect(await s.pendingCount()).toBe(1);
  });

  it("counts a change the server refused as unsynced: signing out would drop it (security review 2026-12-23)", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = await signedIn(server, storage);
    const vault = s.account()!.personal;
    const real = vault.status.bind(vault);
    vi.spyOn(vault, "status").mockImplementation(() => ({ ...real(), pending: 0, rejected: 1 }));
    expect(await s.pendingCount()).toBe(1);
    await s.lock();
    vi.spyOn(Vault, "peekStatus").mockResolvedValue({ pending: 0, rejected: 1 });
    expect(await s.pendingCount()).toBe(1);
  });

  it("recovers to locked when restoring from storage throws", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s1 = await signedIn(server, storage);
    const spy = vi.spyOn(session, "getLockDeadline").mockRejectedValueOnce(new Error("storage broke"));
    const s2 = newSession(server.fetch, storage);
    await s2.ready;
    expect(s2.state().phase).toBe("locked");
    expect(await session.getUnlocked()).toBeNull();
    spy.mockRestore();
    await s2.unlock(server.password);
    expect(s2.state().phase).toBe("unlocked");
    void s1;
  });

  it("recovers to signed out when the very first storage read throws", async () => {
    const server = await fakeServer();
    const spy = vi.spyOn(local, "getLastUser").mockRejectedValueOnce(new Error("storage broke"));
    const s = newSession(server.fetch);
    await s.ready;
    expect(s.state().phase).toBe("anon");
    spy.mockRestore();
  });

  it("can still sign in when reading the stored server throws during restore", async () => {
    const server = await fakeServer();
    const spy = vi.spyOn(local, "getServer").mockRejectedValueOnce(new Error("storage broke"));
    const s = newSession(server.fetch);
    await s.ready;
    expect(s.state().phase).toBe("anon");
    spy.mockRestore();
    await s.signIn(EMAIL, server.password);
    expect(s.state().phase).toBe("unlocked");
  });

  it("signs out offline too", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    server.state.offline = true;
    await s.signOut();
    expect(s.state().phase).toBe("anon");
    expect(await local.getRefreshToken(USER_ID)).toBeNull();
  });

  it("server ends the session", async () => {
    const server = await fakeServer();
    let armed = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (armed && (path === "/api/auth/refresh" || path === "/api/sync")) return unauthorized();
      return server.fetch(input, init);
    });
    const s = await signedIn(server, freshStorage(), fetch);
    armed = true;
    s.syncNow();
    await vi.waitFor(() => expect(s.state().phase).toBe("anon"));
    expect(s.state()).toMatchObject({ userId: null, notice: "Your session ended. Sign in again." });
    expect(s.account()).toBeNull();
    await vi.waitFor(async () => expect(await session.getUnlocked()).toBeNull());
    await vi.waitFor(async () => expect(await local.getRefreshToken(USER_ID)).toBeNull());
    // The next sign-in clears the notice.
    armed = false;
    await s.signIn(EMAIL, server.password);
    expect(s.state()).toMatchObject({ phase: "unlocked", notice: null });
  });

  it("after the account key was rotated elsewhere, the next sign-in keeps what was queued here", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = await signedIn(server, storage);
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Bank" }), null);
    await s.account()!.sync();
    server.state.offline = true;
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Queued" }), null);
    await s.lock();
    server.state.offline = false;
    await server.rotateElsewhere();

    // Signed in from the lock screen, with the old account still held.
    await s.signIn(EMAIL, server.password);
    expect(s.state()).toMatchObject({ phase: "unlocked", notice: expect.stringContaining("re-encrypted with a new key") });
    await s.account()!.sync();
    expect(s.account()!.personal.items().map((i) => i.payload.name).sort()).toEqual(["Bank", "Queued"]);
    expect(s.account()!.personal.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
    expect(server.state.items.size).toBe(2);
    expect((await storage.getAccount(USER_ID))!.accountKeyVersion).toBe(2);
  });

  it("stops when the server offers a key this device already replaced, until the user says it's right", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = await signedIn(server, storage);
    const rec = (await storage.getAccount(USER_ID))!;
    expect(rec.keyIds).toHaveLength(1);
    await s.lock();
    const newer = { ...rec, accountKeyVersion: 2, keyIds: [...rec.keyIds!, "the-newer-key"] };
    await storage.putAccount(newer);
    await expect(s.signIn(EMAIL, server.password)).rejects.toMatchObject({ code: KEY_WENT_BACK });
    expect(s.state().phase).toBe("anon");
    expect(await storage.getAccount(USER_ID)).toEqual(newer);
    await s.signIn(EMAIL, server.password, { olderKey: true });
    expect(s.state().phase).toBe("unlocked");
    expect(s.state().notice).toContain("before your last key change");
    s.dismissNotice();
    expect(s.state().notice).toBeNull();
  });

  it("after a browser restart the sealed refresh token opens at the unlock, and the vault syncs with it", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    let armed = false;
    const refreshedWith: unknown[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (armed && path === "/api/auth/refresh") refreshedWith.push(JSON.parse(String(init?.body ?? "{}")).refreshToken);
      if (armed && path === "/api/sync" && new Headers(init?.headers).get("Authorization") !== "Bearer access-2") return unauthorized();
      return server.fetch(input, init);
    });
    await signedIn(server, storage, fetch);
    // The browser closes: storage.session is gone, storage.local (with the sealed token) stays.
    await browser.storage.session.clear();
    const s2 = newSession(fetch, storage);
    await s2.ready;
    expect(s2.state()).toMatchObject({ phase: "locked", userId: USER_ID });
    // Locked, there is no token to send: it needs the account key.
    expect(await local.getRefreshToken(USER_ID)).toBeNull();
    armed = true;
    await s2.unlock(server.password);
    // No access token after the restart: the sync's 401 refreshed with the token the unlock opened.
    await vi.waitFor(async () => expect(await local.getRefreshToken(USER_ID)).toBe("refresh-2"));
    expect(refreshedWith).toEqual(["refresh-1"]);
    expect(s2.state()).toMatchObject({ phase: "unlocked", userId: USER_ID });
  });

  it("an older version's plaintext refresh token is sealed at the next unlock, and the plaintext goes", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = await signedIn(server, storage);
    await s.lock();
    // What an older version left: the token in the clear on disk, nothing sealed.
    await browser.storage.local.remove("refreshTokensEnc");
    await browser.storage.local.set({ refreshTokens: { [USER_ID]: "refresh-1" } });
    await browser.storage.session.clear();
    const s2 = newSession(server.fetch, storage);
    await s2.ready;
    expect(s2.state()).toMatchObject({ phase: "locked", userId: USER_ID });
    await s2.unlock(server.password);
    expect(await browser.storage.local.get("refreshTokens")).toEqual({});
    expect(JSON.stringify(await browser.storage.local.get())).not.toContain("refresh-1");
    expect(await local.getRefreshToken(USER_ID)).toBe("refresh-1");
  });

  it("a refresh that finishes after lock writes no access token", async () => {
    const server = await fakeServer();
    let armed = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (armed && path === "/api/sync") {
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth !== "Bearer access-2") return unauthorized();
      }
      if (armed && path === "/api/auth/refresh") await gate;
      return server.fetch(input, init);
    });
    const s = await signedIn(server, freshStorage(), fetch);
    armed = true;
    s.syncNow();
    await vi.waitFor(() => expect(fetch.mock.calls.some((c) => pathOf(c[0]) === "/api/auth/refresh")).toBe(true));
    await s.lock();
    release();
    // The rotated refresh token is still stored (the user is signed in, only locked) ...
    await vi.waitFor(async () => expect(await local.getRefreshToken(USER_ID)).toBe("refresh-2"));
    // ... in memory only (it can't be sealed while locked): no key and no access token land in storage.session.
    await new Promise((r) => setTimeout(r, 20));
    expect(await browser.storage.session.get()).toEqual({ refreshTokens: { [USER_ID]: "refresh-2" } });
    expect(JSON.stringify(await browser.storage.local.get())).not.toContain("refresh-");
    // The next unlock seals it to disk.
    await s.unlock(server.password);
    expect(JSON.stringify(await browser.storage.local.get())).not.toContain("refresh-2");
    expect(await local.getRefreshToken(USER_ID)).toBe("refresh-2");
  });

  it("refreshed tokens go to storage while unlocked", async () => {
    const server = await fakeServer();
    let armed = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (armed && pathOf(input) === "/api/sync" && new Headers(init?.headers).get("Authorization") !== "Bearer access-2") {
        return unauthorized();
      }
      return server.fetch(input, init);
    });
    const s = await signedIn(server, freshStorage(), fetch);
    armed = true;
    s.syncNow();
    await vi.waitFor(async () => expect((await session.getUnlocked())?.accessToken).toBe("access-2"));
    expect(await local.getRefreshToken(USER_ID)).toBe("refresh-2");
  });

  it("changes the server only while signed out", async () => {
    const server = await fakeServer();
    const s = newSession(server.fetch);
    await s.ready;
    await s.setServer("http://localhost:8787");
    expect(s.state().server).toBe("http://localhost:8787");
    expect(await local.getServer()).toBe("http://localhost:8787");
    await s.signIn(EMAIL, server.password);
    expect(server.fetch.mock.calls[0]![0]).toBe("http://localhost:8787/api/auth/prelogin");
    await expect(s.setServer("https://other.example")).rejects.toThrow();
    expect(s.state().server).toBe("http://localhost:8787");
  });

  it("accepts http only for localhost addresses", async () => {
    const server = await fakeServer();
    const s = newSession(server.fetch);
    await s.ready;
    for (const bad of ["http://example.com", "ftp://localhost", "not a url"]) {
      await expect(s.setServer(bad)).rejects.toMatchObject({ code: "bad_server" });
    }
    expect(s.state().server).not.toBe("http://example.com");
    await s.setServer("https://example.com");
    for (const ok of ["http://localhost:3000", "http://127.0.0.1:8787", "http://[::1]:8787"]) {
      await s.setServer(ok);
      expect(s.state().server).toBe(ok);
    }
  });

  it("tells subscribers about changes", async () => {
    const server = await fakeServer();
    const s = newSession(server.fetch);
    const fn = vi.fn();
    const off = s.subscribe(fn);
    await s.ready;
    expect(fn).toHaveBeenCalled();
    fn.mockClear();
    await s.signIn(EMAIL, server.password);
    expect(fn).toHaveBeenCalled();
    off();
    fn.mockClear();
    await s.lock();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("deviceName", () => {
  it("names the browser", () => {
    expect(deviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0")).toBe("Firefox extension");
    expect(
      deviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"),
    ).toBe("Edge extension");
    expect(deviceName("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")).toBe(
      "Chrome extension",
    );
    expect(deviceName("")).toBe("Chrome extension");
  });
});

describe("ExtensionSession.regions", () => {
  const TWO = {
    current: "eu",
    regions: [
      { id: "eu", name: "EU", origin: "https://vault.gekophetweb.nl" },
      { id: "usa", name: "USA", origin: "https://usa.vault.example.test" },
    ],
  };
  beforeEach(() => {
    fakeBrowser.reset();
    installFastArgon2();
  });

  it("returns the server's list and keeps it for that server", async () => {
    const server = await fakeServer({ regions: TWO });
    const s = newSession(server.fetch);
    await s.ready;
    expect(await s.regions()).toEqual(TWO);
    expect(await local.getRegions()).toEqual({ server: "https://vault.gekophetweb.nl", info: TWO });
  });

  it("falls back to the kept list when the server fails", async () => {
    const server = await fakeServer({ regions: TWO });
    const s = newSession(server.fetch);
    await s.ready;
    await s.regions();
    server.state.regions = "fail";
    expect(await s.regions()).toEqual(TWO);
  });

  it("does not use another server's kept list", async () => {
    const server = await fakeServer({ regions: TWO });
    const s = newSession(server.fetch);
    await s.ready;
    await s.regions();
    server.state.regions = "fail";
    await s.setServer("https://usa.vault.example.test");
    expect(await s.regions()).toBeNull();
  });

  it("gives null for an older server without the endpoint, and sign-in still works", async () => {
    const server = await fakeServer({ regions: "404" });
    const s = newSession(server.fetch);
    await s.ready;
    expect(await s.regions()).toBeNull();
    await s.signIn(EMAIL, server.password);
    expect(s.state().phase).toBe("unlocked");
  });
});

describe("ExtensionSession: changing server mid sign-in", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("drops a pending 2FA login, so its credential never reaches the new server", async () => {
    const server = await fakeServer({ totp: "123456" });
    const s = newSession(server.fetch);
    await s.ready;
    await s.signIn(EMAIL, server.password);
    expect(s.state().totpRequired).toBe(true);
    await s.setServer("https://usa.vault.example.test");
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: false, server: "https://usa.vault.example.test" });
    const before = server.fetch.mock.calls.length;
    await expect(s.submitTotp("123456")).rejects.toMatchObject({ code: "no_login" });
    expect(server.fetch.mock.calls.slice(before).map((c) => String(c[0]))).not.toContain("https://usa.vault.example.test/api/auth/login");
  });
});

describe("rotateSignKey", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("is on unless switched off with 0 or false", () => {
    expect(rotateSignKeyFromEnv(undefined)).toBe(true);
    expect(rotateSignKeyFromEnv("")).toBe(true);
    expect(rotateSignKeyFromEnv("1")).toBe(true);
    expect(rotateSignKeyFromEnv("true")).toBe(true);
    expect(rotateSignKeyFromEnv("false")).toBe(false);
    expect(rotateSignKeyFromEnv("0")).toBe(false);
    // The build in tests sets none: on.
    expect(rotateSignKeyFromEnv(import.meta.env.WXT_ROTATE_SIGN_KEY)).toBe(true);
  });

  it("reaches the account the session opens, and is off when left out", async () => {
    const server = await fakeServer();
    for (const flag of [true, false, undefined]) {
      const s = new ExtensionSession({
        storage: freshStorage(),
        fetch: server.fetch,
        deviceName: "Chrome extension",
        ...(flag === undefined ? {} : { rotateSignKey: flag }),
      });
      await s.ready;
      await s.signIn(EMAIL, server.password);
      expect(s.account()!.rotateSignKey).toBe(flag ?? false);
      await s.account()!.personal.idle();
    }
  });
});
