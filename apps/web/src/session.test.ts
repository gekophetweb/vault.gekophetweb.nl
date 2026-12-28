import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@vault/api-client";
import { KdfParamsError, deriveLoginKeys, deriveRecoveryAuth, newItemPayload, recoverAccount, rewrapForNewPassword } from "@vault/core";
import {
  KEY_WENT_BACK,
  OLD_PASSWORD_NEEDED,
  PASSWORD_CHANGED_ELSEWHERE,
  SIGN_KEY_MISMATCH,
  type KeyChangeAnswer,
} from "@vault/vault-client";
import { PENDING_CHANGES, ROTATED_KEY_UNSEEN, Session, WrongPasswordError, createIdleLock, AUTO_LOCK_KEY, getAutoLockMinutes, rotateSignKeyFromEnv, signedRostersFromEnv, unsavedRecoveryFlag } from "./session";
import { IdbStorage } from "./idb-storage";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";
import { teamWorld } from "./test/teams";

// `rotateAccountKey` passes through to the real one unless a test swaps it (to look at what the session hands it).
const rotation = vi.hoisted(() => ({ swap: null as null | ((i: never) => Promise<unknown>), real: null as null | ((i: never) => Promise<unknown>) }));
vi.mock("@vault/vault-client", async (orig) => {
  const m = await orig<typeof import("@vault/vault-client")>();
  rotation.real = m.rotateAccountKey as never;
  return { ...m, rotateAccountKey: (i: Parameters<typeof m.rotateAccountKey>[0]) => (rotation.swap ? rotation.swap(i as never) : m.rotateAccountKey(i)) };
});

let dbCounter = 0;
const freshStorage = () => new IdbStorage(`vault-test-${++dbCounter}`);
type Server = Awaited<ReturnType<typeof fakeServer>>;

function newSession(server: Server, storage = freshStorage()) {
  return new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "" });
}

/** Another browser profile's localStorage. */
function otherLocal(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    clear: () => m.clear(),
    get length() {
      return m.size;
    },
  };
}

const pathOf = (input: unknown) => new URL(String(input), "http://x").pathname;

describe("Session login", () => {
  let argon: { n: number };
  beforeEach(() => {
    argon = installFastArgon2();
  });

  it("logs in, keeps the refresh token per user, and opens the vault", async () => {
    const server = await fakeServer();
    const s = newSession(server);
    argon.n = 0;
    const attempt = await s.prepareLogin("a@example.com", server.password);
    await s.completeLogin(attempt);
    expect(s.state().phase).toBe("unlocked");
    expect(s.vault).not.toBeNull();
    expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).toBe("refresh-1");
    expect(JSON.parse(localStorage.getItem("vault.lastUser")!)).toEqual({ userId: USER_ID, email: "a@example.com" });
    // Only the refresh token and the user record live in localStorage: no key material.
    const all = JSON.stringify({ ...localStorage });
    expect(all).not.toContain(server.state.acct.registration.wrappedAccountKey);
    expect(all).not.toContain("access-1");
    expect(argon.n).toBe(1);
  });

  it("a 2FA code more than 5 minutes after the password is refused: the password is asked again", async () => {
    const server = await fakeServer({ totp: "123456" });
    let now = 1_000_000;
    const s = new Session({ storage: freshStorage(), local: localStorage, fetch: server.fetch, baseUrl: "", now: () => now });
    const attempt = await s.prepareLogin("a@example.com", server.password);
    await expect(s.completeLogin(attempt)).rejects.toMatchObject({ code: "totp_required" });
    now += 5 * 60_000 + 1;
    const before = server.state.requests.length;
    await expect(s.completeLogin(attempt, "123456")).rejects.toMatchObject({ code: "login_expired" });
    expect(server.state.requests.length).toBe(before);
    expect(s.state().phase).toBe("anon");
  });

  it("a login reply with other KDF settings than pre-login gave is refused, and its session ended", async () => {
    const server = await fakeServer();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const res = await server.fetch(input, init);
      if (pathOf(input) !== "/api/auth/login" || res.status !== 200) return res;
      const body = (await res.json()) as { kdf: { iterations: number } };
      return new Response(JSON.stringify({ ...body, kdf: { ...body.kdf, iterations: body.kdf.iterations + 1 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const s = new Session({ storage: freshStorage(), local: localStorage, fetch, baseUrl: "" });
    const attempt = await s.prepareLogin("a@example.com", server.password);
    await expect(s.completeLogin(attempt)).rejects.toMatchObject({ code: "login_mismatch" });
    expect(s.state().phase).toBe("anon");
    expect(server.state.requests.some((r) => r.path === "/api/auth/logout")).toBe(true);
  });

  it("a sign-out in another tab closes the vault in this one too", async () => {
    const server = await fakeServer();
    const events = new EventTarget();
    const s = new Session({ storage: freshStorage(), local: localStorage, fetch: server.fetch, baseUrl: "", events });
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    expect(s.state().phase).toBe("unlocked");
    // Another key changing is nothing to this tab.
    events.dispatchEvent(new StorageEvent("storage", { key: "vault.autoLock", newValue: null }));
    expect(s.state().phase).toBe("unlocked");
    events.dispatchEvent(new StorageEvent("storage", { key: "vault.lastUser", newValue: null }));
    expect(s.state()).toMatchObject({ phase: "anon", userId: null });
    expect(s.vault).toBeNull();
  });

  it("a sign-in as someone else in another tab closes the vault in this one (eighth review)", async () => {
    const server = await fakeServer();
    const events = new EventTarget();
    const s = new Session({ storage: freshStorage(), local: localStorage, fetch: server.fetch, baseUrl: "", events });
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    // The same user in another tab is nothing to this one.
    events.dispatchEvent(new StorageEvent("storage", { key: "vault.lastUser", newValue: JSON.stringify({ userId: USER_ID, email: "a@example.com" }) }));
    expect(s.state().phase).toBe("unlocked");
    events.dispatchEvent(new StorageEvent("storage", { key: "vault.lastUser", newValue: JSON.stringify({ userId: "someone-else", email: "b@example.com" }) }));
    expect(s.state()).toMatchObject({ phase: "anon", userId: null });
    expect(s.vault).toBeNull();
  });

  it("an unlock still running when another tab signs out opens nothing (seventh review)", async () => {
    const server = await fakeServer();
    const events = new EventTarget();
    const storage = freshStorage();
    const s = new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "", events });
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    s.lock();
    // The other tab signs out once this unlock has read the account, while its key derivation runs.
    const get = storage.getAccount.bind(storage);
    storage.getAccount = async (id: string) => {
      const r = await get(id);
      events.dispatchEvent(new StorageEvent("storage", { key: "vault.lastUser", newValue: null }));
      return r;
    };
    const unlocking = s.unlock(server.password);
    await expect(unlocking).rejects.toMatchObject({ code: "not_signed_in" });
    expect(s.state()).toMatchObject({ phase: "anon", userId: null });
    expect(s.vault).toBeNull();
  });

  it("re-uses the same authKey on totp_required and runs Argon2 once", async () => {
    const server = await fakeServer({ totp: "123456" });
    const s = newSession(server);
    argon.n = 0;
    const attempt = await s.prepareLogin("a@example.com", server.password);
    await expect(s.completeLogin(attempt)).rejects.toMatchObject({ code: "totp_required" });
    await s.completeLogin(attempt, "123456");
    const logins = server.state.requests.filter((r) => r.path === "/api/auth/login");
    expect(logins).toHaveLength(2);
    expect(logins[0]!.body.authKey).toBe(logins[1]!.body.authKey);
    expect(logins[1]!.body.totpCode).toBe("123456");
    expect(logins[1]!.body.deviceType).toBe("web");
    expect(argon.n).toBe(1);
    expect(s.state().phase).toBe("unlocked");
  });

  it("aborts when prelogin returns weak KDF parameters", async () => {
    const server = await fakeServer({ kdf: { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 } });
    const s = newSession(server);
    argon.n = 0;
    await expect(s.prepareLogin("a@example.com", server.password)).rejects.toBeInstanceOf(KdfParamsError);
    expect(server.paths()).not.toContain("/api/auth/login");
    expect(argon.n).toBe(0);
  });

  it("unlocks offline from the cached KDF params after a reload", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s1 = newSession(server, storage);
    await s1.completeLogin(await s1.prepareLogin("a@example.com", server.password));

    // A reload: a fresh session, and no network at all.
    server.state.offline = true;
    const s2 = newSession(server, storage);
    await s2.ready;
    expect(s2.state()).toMatchObject({ phase: "locked", userId: USER_ID, email: "a@example.com" });
    const before = server.fetch.mock.calls.length;
    await expect(s2.unlock("wrong password")).rejects.toMatchObject({ code: "wrong_password" });
    await s2.unlock(server.password);
    expect(s2.state().phase).toBe("unlocked");
    expect(s2.vault!.items()).toEqual([]);
    // No login round trip: only the stale-cache check, which fails offline (and background syncs).
    const paths = server.fetch.mock.calls.slice(before).map((c) => pathOf(c[0]));
    expect(paths.filter((p) => p.startsWith("/api/auth"))).toEqual(["/api/auth/prelogin"]);
    s2.dispose();
  });

  it("online, an unlock with a password changed elsewhere signs this device out", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s1 = newSession(server, storage);
    await s1.completeLogin(await s1.prepareLogin("a@example.com", server.password));
    s1.lock();
    // Another device changed the master password: the server now has another salt.
    server.state.newSalt = "c29tZSBvdGhlciBzYWx0IG9mIDE2Yg";
    await expect(s1.unlock(server.password)).rejects.toMatchObject({ code: "password_changed_elsewhere" });
    expect(s1.state().phase).toBe("anon");
    expect(s1.signInNotice()).toMatch(/changed on another device/);
    // The old password opens nothing here any more (the cache waits for a sign-in with the new one).
    await expect(s1.unlock(server.password)).rejects.toMatchObject({ code: "not_signed_in" });
    s1.dispose();
  });

  it("a failed logout doesn't stop a failed sign-in's cleanup: the token goes, the device is signed out (eighth review)", async () => {
    const server = await fakeServer();
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/auth/logout")) return new Response("oops", { status: 500 });
      return server.fetch(input, init);
    };
    const s1 = new Session({ storage: freshStorage(), local: localStorage, fetch, baseUrl: "" });
    await s1.completeLogin(await s1.prepareLogin("a@example.com", server.password));
    s1.lock();
    server.state.newSalt = "c29tZSBvdGhlciBzYWx0IG9mIDE2Yg";
    await expect(s1.unlock(server.password)).rejects.toMatchObject({ code: "password_changed_elsewhere" });
    expect(s1.state().phase).toBe("anon");
    expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).toBeNull();
    s1.dispose();
  });

  it("opens the account with the login's keys and caches them for an offline unlock", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s1 = newSession(server, storage);
    await s1.completeLogin(await s1.prepareLogin("a@example.com", server.password));
    expect(s1.account).not.toBeNull();
    expect(s1.vault).toBe(s1.account!.personal);
    expect((await storage.getAccount(USER_ID))!.keys).toEqual(server.state.keys);
    expect(server.paths()).not.toContain("/api/account/keys");
    s1.dispose();
  });

  it("signed member lists are on unless the build turns them off (release B; VITE_SIGNED_ROSTERS=false builds release A)", async () => {
    expect(signedRostersFromEnv({})).toBe(true);
    expect(signedRostersFromEnv({ VITE_SIGNED_ROSTERS: "" })).toBe(true);
    expect(signedRostersFromEnv({ VITE_SIGNED_ROSTERS: "true" })).toBe(true);
    expect(signedRostersFromEnv({ VITE_SIGNED_ROSTERS: "false" })).toBe(false);
    // This test run is built without it.
    expect(signedRostersFromEnv(import.meta.env)).toBe(true);

    const server = await fakeServer();
    const on = newSession(server);
    await on.ready;
    await on.completeLogin(await on.prepareLogin("a@example.com", server.password));
    expect(on.account!.signedRosters).toBe(true);
    on.dispose();
    const off = new Session({ storage: freshStorage(), local: localStorage, fetch: server.fetch, baseUrl: "", signedRosters: false });
    await off.ready;
    await off.completeLogin(await off.prepareLogin("a@example.com", server.password));
    expect(off.account!.signedRosters).toBe(false);
    off.dispose();
  });

  it("an account without keys gets one on login; it is cached, so the next unlock uploads nothing", async () => {
    const server = await fakeServer();
    server.state.keys = null;
    const storage = freshStorage();
    const s1 = newSession(server, storage);
    await s1.completeLogin(await s1.prepareLogin("a@example.com", server.password));
    expect(server.paths().filter((p) => p === "/api/account/keys")).toHaveLength(1);
    const uploaded = server.state.keys;
    expect((await storage.getAccount(USER_ID))!.keys).toEqual(uploaded);
    const fp = await s1.account!.myFingerprint();
    s1.lock();
    await s1.unlock(server.password);
    expect(server.paths().filter((p) => p === "/api/account/keys")).toHaveLength(1);
    expect(await s1.account!.myFingerprint()).toBe(fp);
    s1.dispose();
  });

  it("a keypair upload that loses to another device ends the login with the sign-in-again message", async () => {
    const server = await fakeServer();
    server.state.keys = null;
    server.state.keysConflict = true;
    const s = newSession(server);
    await expect(s.completeLogin(await s.prepareLogin("a@example.com", server.password))).rejects.toThrow(
      "Your account keys changed on another device. Sign in again.",
    );
    expect(s.state().phase).toBe("anon");
    expect(s.account).toBeNull();
    s.dispose();
  });

  it("an unlock that hits changed keys signs out to sign in again, with the message for the login page", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s1 = newSession(server, storage);
    await s1.completeLogin(await s1.prepareLogin("a@example.com", server.password));
    s1.dispose();
    // A cache written before keypairs existed: no keys in it, and the server already has some.
    const { keys: _keys, ...legacy } = (await storage.getAccount(USER_ID))!;
    void _keys;
    await storage.putAccount(legacy);
    server.state.keysConflict = true;
    const s2 = newSession(server, storage);
    await s2.ready;
    await expect(s2.unlock(server.password)).rejects.toThrow("Your account keys changed on another device. Sign in again.");
    expect(s2.state().phase).toBe("anon");
    expect(s2.signInNotice()).toBe("Your account keys changed on another device. Sign in again.");
    s2.dispose();
  });

  it("lock() drops the vault's key and goes to the locked phase", async () => {
    const server = await fakeServer();
    const s = newSession(server);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    s.lock();
    expect(s.state().phase).toBe("locked");
    expect(() => s.vault!.items()).toThrow();
    s.dispose();
  });
});

describe("Session logout", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  async function withPending() {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = newSession(server, storage);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    server.state.offline = true;
    await s.vault!.saveItem(null, newItemPayload({ name: "One" }), null);
    await s.vault!.saveItem(null, newItemPayload({ name: "Two" }), null);
    server.state.offline = false;
    return { server, storage, s };
  }

  it("asks for confirmation when changes are unsynced, and keeps everything when declined", async () => {
    const { s, storage, server } = await withPending();
    const confirm = vi.fn(() => false);
    expect(await s.logout(confirm)).toBe(false);
    expect(confirm).toHaveBeenCalledWith(2);
    expect(server.paths()).not.toContain("/api/auth/logout");
    expect(await storage.load(USER_ID)).not.toBeNull();
    expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).not.toBeNull();
    s.dispose();
  });

  it("closes the vault before the server answers the sign-out, and doesn't wait for it forever (sixth review)", async () => {
    const server = await fakeServer();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/auth/logout")) await held;
      return server.fetch(input, init);
    };
    const s = new Session({ storage: freshStorage(), local: localStorage, fetch, baseUrl: "" });
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    const vault = s.vault!;
    const out = s.logout(() => true);
    await vi.waitFor(() => expect(() => vault.items()).toThrow());
    // Shown locked while the server takes its time (eighth review).
    expect(s.state().phase).toBe("locked");
    release();
    expect(await out).toBe(true);
    expect(s.state().phase).toBe("anon");
  });

  it("clears the cache and the stored tokens when confirmed", async () => {
    const { s, storage, server } = await withPending();
    expect(await s.logout(() => true)).toBe(true);
    expect(server.paths()).toContain("/api/auth/logout");
    expect(await storage.load(USER_ID)).toBeNull();
    expect(await storage.getAccount(USER_ID)).toBeNull();
    expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).toBeNull();
    expect(localStorage.getItem("vault.lastUser")).toBeNull();
    expect(s.state().phase).toBe("anon");
    expect(s.vault).toBeNull();
  });

  it("does not ask when nothing is pending", async () => {
    const server = await fakeServer();
    const s = newSession(server);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    const confirm = vi.fn(() => true);
    expect(await s.logout(confirm)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("one tab, two users after each other", () => {
  const OTHER_ID = "0190a000-0000-7000-8000-0000000000b2";
  beforeEach(() => {
    installFastArgon2();
  });

  /**
   * A signs in and out, then B signs in on the same tab, all while the answer to A's request on `path` is held.
   * `release` lets it through; `sent` is every request with the access token it carried.
   */
  async function switched(path: string, answer: () => Response) {
    const [a, b] = [await fakeServer(), await fakeServer()];
    let current = a;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let hold = true;
    const sent: { path: string; token: string | null }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const p = pathOf(input);
      sent.push({ path: p, token: new Headers(init?.headers).get("authorization") });
      if (p === path && hold) {
        hold = false;
        await held;
        return answer();
      }
      if (p === "/api/account" && current === a) return unauthorized();
      const res = await current.fetch(input, init);
      if (current !== b || p !== "/api/auth/login") return res;
      const body = (await res.json()) as object;
      return Response.json({ ...body, userId: OTHER_ID, accessToken: "access-b", refreshToken: "refresh-b" });
    };
    const s = new Session({ storage: freshStorage(), local: localStorage, fetch, baseUrl: "" });
    await s.completeLogin(await s.prepareLogin("a@example.com", a.password));
    const late = s.api.getAccount().catch((e: unknown) => e);
    await vi.waitFor(() => expect(hold).toBe(false));
    expect(await s.logout(() => true)).toBe(true);
    current = b;
    await s.completeLogin(await s.prepareLogin("b@example.com", b.password));
    expect(s.state()).toMatchObject({ phase: "unlocked", userId: OTHER_ID });
    await s.syncAndWait();
    sent.length = 0;
    release();
    await late;
    return { s, sent };
  }
  const unauthorized = () => Response.json({ code: "unauthorized", message: "Authentication required" }, { status: 401 });

  it("a refresh for the first answered after the second signed in doesn't replace the second's tokens", async () => {
    const { s } = await switched("/api/auth/refresh", () => Response.json({ accessToken: "late-a", refreshToken: "late-refresh-a" }));
    expect(localStorage.getItem(`vault.refresh.${OTHER_ID}`)).toBe("refresh-b");
    expect(s.state()).toMatchObject({ phase: "unlocked", userId: OTHER_ID });
    s.dispose();
  });

  it("a request of the first refused after the second signed in isn't sent again as the second", async () => {
    const { s, sent } = await switched("/api/account", unauthorized);
    expect(sent.filter((r) => r.token === "Bearer access-b")).toEqual([]);
    expect(s.state()).toMatchObject({ phase: "unlocked", userId: OTHER_ID });
    s.dispose();
  });
});

describe("Session recover", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("replaces the recovery key in the same step and returns the new one (never sent)", async () => {
    const server = await fakeServer();
    const s = newSession(server);
    const rec = await s.startRecovery("a@example.com", server.state.acct.secrets.recoveryKey);
    const { recoveryKey } = await s.finishRecovery(rec, "a brand new master password");
    expect(recoveryKey).not.toBe(server.state.acct.secrets.recoveryKey);
    const [req] = server.state.requests.filter((r) => r.path === "/api/auth/recover");
    const sent = req!.body.newRecovery as { recoveryAuth: string; wrappedAccountKeyRecovery: string };
    expect(sent.recoveryAuth).toBe(await deriveRecoveryAuth(recoveryKey));
    expect(await recoverAccount(recoveryKey, sent.wrappedAccountKeyRecovery)).toEqual(
      await recoverAccount(server.state.acct.secrets.recoveryKey, server.state.acct.registration.wrappedAccountKeyRecovery),
    );
    expect(JSON.stringify(server.state.requests)).not.toContain(recoveryKey);
  });

  it("a recovery left open more than 5 minutes is refused and its keys wiped: the recovery key is asked again (ninth review)", async () => {
    const server = await fakeServer();
    let now = 1_000_000;
    const s = new Session({ storage: freshStorage(), local: localStorage, fetch: server.fetch, baseUrl: "", now: () => now });
    const rec = await s.startRecovery("a@example.com", server.state.acct.secrets.recoveryKey);
    now += 5 * 60_000 + 1;
    await expect(s.finishRecovery(rec, "a brand new master password")).rejects.toMatchObject({ code: "recovery_expired" });
    expect(rec.accountKey.every((b) => b === 0)).toBe(true);
    await expect(s.finishRecovery(rec, "a brand new master password")).rejects.toMatchObject({ code: "recovery_expired" });
    expect(server.state.requests.filter((r) => r.path === "/api/auth/recover")).toHaveLength(0);
  });

  it("resubmits with a TOTP code without recomputing the new keys", async () => {
    const server = await fakeServer({ totp: "654321" });
    const s = newSession(server);
    const rec = await s.startRecovery("a@example.com", server.state.acct.secrets.recoveryKey);
    await expect(s.finishRecovery(rec, "a brand new master password")).rejects.toBeInstanceOf(ApiError);
    // The new password is not kept while the code is awaited: only the keys made from it.
    expect(JSON.stringify(rec.rewrap)).not.toContain("a brand new master password");
    expect(Object.keys(rec.rewrap!)).toEqual(["material", "recovery"]);
    await s.finishRecovery(rec, null, "654321");
    const recs = server.state.requests.filter((r) => r.path === "/api/auth/recover");
    expect(recs).toHaveLength(2);
    expect(recs[0]!.body.authKey).toBe(recs[1]!.body.authKey);
    // The same new recovery key on the retry, too.
    expect(recs[0]!.body.newRecovery).toEqual(recs[1]!.body.newRecovery);
    expect(recs[0]!.body.wrappedAccountKey).toBe(recs[1]!.body.wrappedAccountKey);
    expect(recs[1]!.body.totpCode).toBe("654321");
    expect(JSON.stringify(server.state.requests)).not.toContain(server.state.acct.secrets.recoveryKey);
  });
});

describe("fix round 1: session hardening", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("recovery: a network failure, then a changed password, sends keys for the second password", async () => {
    const server = await fakeServer();
    const s = newSession(server);
    const rec = await s.startRecovery("a@example.com", server.state.acct.secrets.recoveryKey);
    server.state.failOnce.add("/api/auth/recover");
    await expect(s.finishRecovery(rec, "first new master password")).rejects.toMatchObject({ code: "network" });
    await s.finishRecovery(rec, "second new master password");
    const sent = server.state.requests.filter((r) => r.path === "/api/auth/recover").at(-1)!.body;
    const expected = await deriveLoginKeys("second new master password", String(sent.salt), sent.kdf as never);
    expect(sent.authKey).toBe(expected.authKey);
    const stale = await deriveLoginKeys("first new master password", String(sent.salt), sent.kdf as never);
    expect(sent.authKey).not.toBe(stale.authKey);
  });

  it("recovery: the same password re-sent after totp_required re-uses its keys, a new password does not", async () => {
    const server = await fakeServer({ totp: "111111" });
    const s = newSession(server);
    const rec = await s.startRecovery("a@example.com", server.state.acct.secrets.recoveryKey);
    await expect(s.finishRecovery(rec, "pw number one is long")).rejects.toMatchObject({ code: "totp_required" });
    await expect(s.finishRecovery(rec, "pw number two is long")).rejects.toMatchObject({ code: "totp_required" });
    const [a, b] = server.state.requests.filter((r) => r.path === "/api/auth/recover").map((r) => r.body);
    expect(a!.authKey).not.toBe(b!.authKey);
    // The same password given again (checked against the kept keys, not a kept copy of it) re-uses them.
    await expect(s.finishRecovery(rec, "pw number two is long")).rejects.toMatchObject({ code: "totp_required" });
    const c = server.state.requests.filter((r) => r.path === "/api/auth/recover").at(-1)!.body;
    expect(c.authKey).toBe(b!.authKey);
    expect(c.newRecovery).toEqual(b!.newRecovery);
  });

  it("recovery: re-sending without a password needs kept keys", async () => {
    const server = await fakeServer();
    const s = newSession(server);
    const rec = await s.startRecovery("a@example.com", server.state.acct.secrets.recoveryKey);
    await expect(s.finishRecovery(rec, null, "123456")).rejects.toMatchObject({ code: "recovery_password_needed" });
    expect(server.state.requests.filter((r) => r.path === "/api/auth/recover")).toHaveLength(0);
  });

  it("recovery: after a lost reply the same password re-sends the same keys", async () => {
    const server = await fakeServer();
    const s = newSession(server);
    const rec = await s.startRecovery("a@example.com", server.state.acct.secrets.recoveryKey);
    server.state.failOnce.add("/api/auth/recover");
    await expect(s.finishRecovery(rec, "the same new password")).rejects.toMatchObject({ code: "network" });
    await s.finishRecovery(rec, "the same new password");
    const recs = server.state.requests.filter((r) => r.path === "/api/auth/recover").map((r) => r.body);
    expect(recs.at(-1)!.authKey).toBe(recs[0]!.authKey);
    expect(rec.rewrap).toBeNull();
  });

  it("a failure after the server accepted the login revokes that session and resets to anon", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    storage.putAccount = async () => {
      throw new Error("disk full");
    };
    const s = newSession(server, storage);
    await expect(s.completeLogin(await s.prepareLogin("a@example.com", server.password))).rejects.toThrow("disk full");
    expect(server.paths()).toContain("/api/auth/logout");
    expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).toBeNull();
    expect(localStorage.getItem("vault.lastUser")).toBeNull();
    expect(s.state()).toEqual({ phase: "anon", userId: null, email: null });
    expect(s.vault).toBeNull();
  });

  it("wipes the wrap key once the login completes", async () => {
    const server = await fakeServer();
    const s = newSession(server);
    const attempt = await s.prepareLogin("a@example.com", server.password);
    await s.completeLogin(attempt);
    expect(attempt.wrapKey.every((b) => b === 0)).toBe(true);
    s.dispose();
  });

  it("logout waits for a running sync, so the cleared slot is not written back", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = newSession(server, storage);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    await s.vault!.sync();
    let release!: () => void;
    server.state.syncGate = new Promise((r) => (release = r));
    s.syncNow();
    await new Promise((r) => setTimeout(r, 0));
    expect(s.vault!.status().syncing).toBe(true);
    const out = s.logout(() => true);
    setTimeout(release, 20);
    expect(await out).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(await storage.load(USER_ID)).toBeNull();
  });

  it("lock and logout clear a copied secret", async () => {
    const server = await fakeServer();
    const clipboard = { clearNow: vi.fn() };
    const s = new Session({ storage: freshStorage(), local: localStorage, fetch: server.fetch, baseUrl: "", clipboard });
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    s.lock();
    expect(clipboard.clearNow).toHaveBeenCalledTimes(1);
    await s.logout(() => true);
    expect(clipboard.clearNow.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe("auto-lock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires after the idle timeout, and activity resets it", () => {
    const target = new EventTarget();
    const onIdle = vi.fn();
    const stop = createIdleLock({ timeoutMs: 60_000, onIdle, target });
    vi.advanceTimersByTime(59_000);
    target.dispatchEvent(new Event("keydown"));
    vi.advanceTimersByTime(59_000);
    expect(onIdle).not.toHaveBeenCalled();
    target.dispatchEvent(new Event("pointerdown"));
    vi.advanceTimersByTime(60_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
    stop();
  });

  it("stops listening once stopped", () => {
    const target = new EventTarget();
    const onIdle = vi.fn();
    createIdleLock({ timeoutMs: 1_000, onIdle, target })();
    vi.advanceTimersByTime(5_000);
    expect(onIdle).not.toHaveBeenCalled();
  });

  it("a tab hidden for longer than the timeout locks the moment it is shown (timers throttled)", () => {
    const target = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
    const onIdle = vi.fn();
    createIdleLock({ timeoutMs: 60_000, onIdle, target });
    target.visibilityState = "hidden";
    target.dispatchEvent(new Event("visibilitychange"));
    // Hidden tabs barely run timers: move the clock without letting any timer fire.
    vi.setSystemTime(Date.now() + 120_000);
    expect(onIdle).not.toHaveBeenCalled();
    target.visibilityState = "visible";
    target.dispatchEvent(new Event("visibilitychange"));
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("hiding the tab is not activity", () => {
    const target = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
    const onIdle = vi.fn();
    createIdleLock({ timeoutMs: 60_000, onIdle, target });
    vi.advanceTimersByTime(50_000);
    target.visibilityState = "hidden";
    target.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(10_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("the 15 s tick catches a deadline a delayed timer missed", () => {
    const target = new EventTarget();
    const onIdle = vi.fn();
    createIdleLock({ timeoutMs: 60_000, onIdle, target });
    vi.setSystemTime(Date.now() + 61_000);
    vi.advanceTimersByTime(15_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("setting the clock back doesn't put the lock off (security review 2026-12-23)", () => {
    const target = new EventTarget();
    const onIdle = vi.fn();
    let wall = 1_000_000_000;
    let mono = 0;
    createIdleLock({ timeoutMs: 60_000, onIdle, target, now: () => wall, monotonic: () => mono });
    const pass = (ms: number) => {
      wall += ms;
      mono += ms;
      vi.advanceTimersByTime(ms);
    };
    pass(30_000);
    wall -= 3_600_000;
    pass(29_000);
    expect(onIdle).not.toHaveBeenCalled();
    pass(1_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("time asleep counts, though the second clock stands still then, also when the clock is set back after it", () => {
    const target = new EventTarget();
    const onIdle = vi.fn();
    let wall = 1_000_000_000;
    let mono = 0;
    createIdleLock({ timeoutMs: 60_000, onIdle, target, now: () => wall, monotonic: () => mono });
    wall += 50_000;
    // Awake again: the next tick sees it.
    vi.advanceTimersByTime(15_000);
    wall -= 50_000;
    mono += 10_000;
    vi.advanceTimersByTime(15_000);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("never fires when the timeout is 0 (never)", () => {
    const onIdle = vi.fn();
    createIdleLock({ timeoutMs: 0, onIdle, target: new EventTarget() });
    vi.advanceTimersByTime(24 * 3600_000);
    expect(onIdle).not.toHaveBeenCalled();
  });

  it("defaults to 15 minutes and reads the setting from localStorage", () => {
    expect(getAutoLockMinutes(localStorage)).toBe(15);
    localStorage.setItem(AUTO_LOCK_KEY, "5");
    expect(getAutoLockMinutes(localStorage)).toBe(5);
    localStorage.setItem(AUTO_LOCK_KEY, "0");
    expect(getAutoLockMinutes(localStorage)).toBe(0);
    localStorage.setItem(AUTO_LOCK_KEY, "7");
    expect(getAutoLockMinutes(localStorage)).toBe(15);
  });
});

describe("signed out by the server (final review F3)", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  /** The server refuses the access token and the refresh; `onRefresh` runs before the refusal. */
  async function revoked(onRefresh: () => void) {
    const server = await fakeServer();
    let armed = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (!armed) return server.fetch(input, init);
      const no = () =>
        new Response(JSON.stringify({ code: "unauthorized", message: "no" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      if (path === "/api/auth/refresh") {
        onRefresh();
        return no();
      }
      if (path === "/api/sync") return no();
      return server.fetch(input, init);
    });
    const s = new Session({ storage: freshStorage(), local: localStorage, fetch, baseUrl: "" });
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    s.pauseBackground();
    await s.vault!.idle();
    armed = true;
    return s;
  }

  it("keeps a refresh token another tab stored after the one this tab presented", async () => {
    const s = await revoked(() => localStorage.setItem(`vault.refresh.${USER_ID}`, "tab2-refresh"));
    await s.syncAndWait();
    expect(s.state().phase).toBe("anon");
    expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).toBe("tab2-refresh");
  });

  it("removes the presented refresh token when it is still the stored one", async () => {
    const s = await revoked(() => undefined);
    await s.syncAndWait();
    expect(s.state().phase).toBe("anon");
    expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).toBeNull();
  });
});

describe("Session and team spaces", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  /** A signed-in session with one team (its admin) holding an item, and a personal item. */
  async function withTeam() {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await account.createTeam("Ops");
    await account.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "Shared" }), null);
    await account.personal.saveItem(null, newItemPayload({ name: "Mine" }), null);
    await w.session.syncAndWait();
    return { ...w, teamId };
  }

  it("lock() locks the team vaults too, not only the personal one; unlock opens them again", async () => {
    const { session, server, teamId } = await withTeam();
    const team = session.account!.team(teamId)!.vault;
    session.lock();
    expect(() => session.vault!.items()).toThrow();
    expect(() => team.items()).toThrow();
    await session.unlock(server.password);
    expect(session.account!.team(teamId)!.vault.items().map((i) => i.payload.name)).toEqual(["Shared"]);
    session.dispose();
  });

  it("sign-out closes and locks every team vault", async () => {
    const { session, teamId } = await withTeam();
    const account = session.account!;
    const team = account.team(teamId)!.vault;
    expect(await session.logout(() => true)).toBe(true);
    expect(session.account).toBeNull();
    expect(team.isClosed()).toBe(true);
    expect(() => team.items()).toThrow();
    expect(() => account.personal.items()).toThrow();
  });

  it("a failing key-cache write does not fail the login (best effort)", async () => {
    const server = await fakeServer();
    server.state.keys = null; // the login creates a keypair, which the session then caches
    const storage = freshStorage();
    const put = storage.putAccount.bind(storage);
    let calls = 0;
    vi.spyOn(storage, "putAccount").mockImplementation(async (rec) => {
      if (++calls > 1) throw new Error("idb broke");
      return put(rec);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = newSession(server, storage);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    expect(s.state().phase).toBe("unlocked");
    expect(calls).toBe(2);
    expect((await storage.getAccount(USER_ID))!.keys).toBeNull();
    s.dispose();
  });

  it("a failure after the account opened on unlock leaves every space locked, not unlocked behind the lock screen", async () => {
    const { session, server, teamId } = await withTeam();
    session.lock();
    const spy = vi
      .spyOn(session as unknown as { cacheKeys(): Promise<void> }, "cacheKeys")
      .mockRejectedValueOnce(new Error("late failure"));
    await expect(session.unlock(server.password)).rejects.toThrow("late failure");
    expect(spy).toHaveBeenCalled();
    expect(session.state().phase).toBe("locked");
    const account = session.account!;
    expect(() => account.personal.items()).toThrow();
    expect(() => account.team(teamId)!.vault.items()).toThrow();
    // A later unlock works.
    await session.unlock(server.password);
    expect(session.state().phase).toBe("unlocked");
    expect(session.account!.team(teamId)!.vault.items().map((i) => i.payload.name)).toEqual(["Shared"]);
    session.dispose();
  });
});

describe("Session.rotateAccountKey", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  async function signedIn() {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = newSession(server, storage);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    return { server, storage, s };
  }
  const rotationCalls = (server: Server) => server.paths().filter((p) => p.startsWith("/api/account/key-rotation"));

  it("re-encrypts the vault, opens it again under the new key and caches the new material", async () => {
    const { server, storage, s } = await signedIn();
    await s.vault!.saveItem(null, newItemPayload({ name: "Bank" }), null);
    await s.syncAndWait();
    const before = [...server.state.items.values()][0]!;

    const { recoveryKey } = await s.rotateAccountKey(server.password);
    // Held until the user saves it (the screen showing it remounts while the vault reopens).
    expect(s.unsavedRecoveryKey()).toBe(recoveryKey);
    const rotated = server.state.rotated!;
    expect(await recoverAccount(recoveryKey, String((rotated.newRecovery as Record<string, unknown>).wrappedAccountKeyRecovery))).toHaveLength(32);
    const after = [...server.state.items.values()][0]!;
    expect(after.wrappedItemKey).not.toBe(before.wrappedItemKey);
    expect(s.state().phase).toBe("unlocked");
    await s.syncAndWait();
    expect(s.vault!.items().map((i) => i.payload.name)).toEqual(["Bank"]);
    const cached = (await storage.getAccount(USER_ID))!;
    expect(cached.salt).toBe(rotated.salt);
    expect(cached.wrappedAccountKey).toBe(rotated.wrappedAccountKey);
    expect(cached.keys!.privateKeyEnc).toBe(rotated.privateKeyEnc);

    s.recoveryKeySaved();
    expect(s.unsavedRecoveryKey()).toBeNull();
    // The same password unlocks the cache again (the server's salt is the new one).
    s.lock();
    await s.unlock(server.password);
    expect(s.vault!.items().map((i) => i.payload.name)).toEqual(["Bank"]);
    s.dispose();
  });

  it("a sign-in whose answer drops the signing key this device had is refused, and nothing is cached", async () => {
    const { server, storage, s } = await signedIn();
    const had = (await storage.getAccount(USER_ID))!.keys!;
    expect(had.signPublicKey).toBeTruthy();
    s.dispose();
    server.state.keys = { publicKey: had.publicKey, privateKeyEnc: had.privateKeyEnc };
    const again = newSession(server, storage);
    await expect(again.completeLogin(await again.prepareLogin("a@example.com", server.password))).rejects.toMatchObject({ code: SIGN_KEY_MISMATCH });
    expect((await storage.getAccount(USER_ID))!.keys).toEqual(had);
    again.dispose();
  });

  it("refuses while changes on this device haven't reached the server, and starts nothing", async () => {
    const { server, s } = await signedIn();
    server.state.offline = true;
    await s.vault!.saveItem(null, newItemPayload({ name: "Draft" }), null);
    await expect(s.rotateAccountKey(server.password)).rejects.toMatchObject({ code: PENDING_CHANGES });
    expect(rotationCalls(server)).toEqual([]);
    expect(s.state().phase).toBe("unlocked");
    s.dispose();
  });

  it("a wrong password is refused on this device; a missing 2FA code comes back as totp_required, the vault still open", async () => {
    const { server, s } = await signedIn();
    await expect(s.rotateAccountKey("not my password")).rejects.toBeInstanceOf(WrongPasswordError);
    expect(rotationCalls(server)).toEqual([]);

    server.state.twoFactorEnabled = true;
    const err = await s.rotateAccountKey(server.password).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("totp_required");
    expect(server.state.rotated).toBeNull();
    expect(s.state().phase).toBe("unlocked");
    expect(s.vault).not.toBeNull();
    s.dispose();
  });
});

describe("rotateSignKeyFromEnv", () => {
  it("is on unless switched off with 0 or false", () => {
    expect(rotateSignKeyFromEnv({})).toBe(true);
    expect(rotateSignKeyFromEnv({ VITE_ROTATE_SIGN_KEY: "" })).toBe(true);
    expect(rotateSignKeyFromEnv({ VITE_ROTATE_SIGN_KEY: "1" })).toBe(true);
    expect(rotateSignKeyFromEnv({ VITE_ROTATE_SIGN_KEY: "true" })).toBe(true);
    expect(rotateSignKeyFromEnv({ VITE_ROTATE_SIGN_KEY: "false" })).toBe(false);
    expect(rotateSignKeyFromEnv({ VITE_ROTATE_SIGN_KEY: "0" })).toBe(false);
    // The build in tests sets none: on.
    expect(rotateSignKeyFromEnv(import.meta.env)).toBe(true);
  });
});

describe("Session.rotateAccountKey with rotateSignKey", () => {
  beforeEach(() => {
    installFastArgon2();
  });
  afterEach(() => {
    rotation.swap = null;
  });

  /** The team world's session (the account's teams and space list on the in-memory server), with the account's flag set. */
  async function world(rotateSignKey: boolean) {
    const w = await teamWorld();
    Object.defineProperty(w.session.account!, "rotateSignKey", { value: rotateSignKey });
    return { ...w, s: w.session };
  }

  it("opens the account with the build's flag", async () => {
    const server = await fakeServer();
    for (const flag of [true, false]) {
      const s = new Session({ storage: freshStorage(), local: localStorage, fetch: server.fetch, baseUrl: "", rotateSignKey: flag });
      await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
      expect(s.account!.rotateSignKey).toBe(flag);
      s.dispose();
    }
  });

  it("hands the key change the hand-overs and the former-key record, and the open account is closed and replaced after it", async () => {
    const { server, s } = await world(true);
    const old = s.account!;
    const closed = vi.spyOn(old, "close");
    const handovers = vi.spyOn(old, "handoverLists");
    const former = vi.spyOn(old, "addFormerSignKey");
    let seen: { rotateSignKey?: boolean; handovers?: unknown; recordFormerSignKey?: unknown } | null = null;
    // The fake auth server has no space list to check the former key against: the real key change runs without the flag.
    rotation.swap = async (i: never) => {
      seen = i;
      const { rotateSignKey: _a, handovers: _b, recordFormerSignKey: _c, ...rest } = i as Record<string, unknown>;
      return rotation.real!(rest as never);
    };
    await s.rotateAccountKey(server.password);
    expect(seen).toMatchObject({ rotateSignKey: true });
    const input = seen as unknown as { handovers: (n: never, o: never) => Promise<unknown>; recordFormerSignKey: (k: string) => Promise<void> };
    await input.recordFormerSignKey("former-key");
    expect(former).toHaveBeenCalledWith("former-key");
    await input.handovers({} as never, {} as never).catch(() => undefined);
    expect(handovers).toHaveBeenCalled();
    // The old account (and the old signing key in it) is gone: closed, and a new one holds the new keys.
    expect(closed).toHaveBeenCalled();
    expect(s.account).not.toBe(old);
    expect(s.account).not.toBeNull();
    expect(s.state().phase).toBe("unlocked");
    s.dispose();
  });

  it("with the flag off the key change gets neither", async () => {
    const { server, s } = await world(false);
    let seen: Record<string, unknown> | null = null;
    rotation.swap = async (i: never) => {
      seen = i as Record<string, unknown>;
      return rotation.real!(i);
    };
    await s.rotateAccountKey(server.password);
    expect(seen).not.toBeNull();
    expect(seen!.rotateSignKey).toBeUndefined();
    expect(seen!.handovers).toBeUndefined();
    expect(seen!.recordFormerSignKey).toBeUndefined();
    s.dispose();
  });
});

describe("Session.rotateAccountKey: things that go wrong meanwhile", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  async function signedIn() {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = newSession(server, storage);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    await s.vault!.saveItem(null, newItemPayload({ name: "Bank" }), null);
    await s.syncAndWait();
    return { server, storage, s };
  }
  const names = (s: ReturnType<typeof newSession>) => s.vault!.items().map((i) => i.payload.name).sort();

  it("a lock before the commit stops it: nothing changed", async () => {
    const { server, s } = await signedIn();
    const row = [...server.state.items.values()][0]!;
    const real = s.api.putKeyRotationRows;
    s.api.putKeyRotationRows = async (...a) => {
      const res = await real(...a);
      s.lock();
      return res;
    };
    await expect(s.rotateAccountKey(server.password)).rejects.toMatchObject({ code: "session_ended" });
    expect(server.state.rotated).toBeNull();
    expect([...server.state.items.values()][0]).toEqual(row);
    expect(s.state().phase).toBe("locked");
    await s.unlock(server.password);
    expect(names(s)).toEqual(["Bank"]);
    s.dispose();
  });

  it("a lock during the commit stays locked; the same password unlocks the vault under the new key, and the user is told", async () => {
    const { server, storage, s } = await signedIn();
    let unlocking: Promise<void> | null = null;
    server.state.afterCommit = () => {
      s.lock();
      // Typed right away: it waits for the rotation to settle.
      unlocking = s.unlock(server.password);
    };
    await s.rotateAccountKey(server.password);
    expect(s.unsavedRecoveryKey()).toBeNull();
    expect(s.keyNotice()).toBe(ROTATED_KEY_UNSEEN);
    expect((await storage.getAccount(USER_ID))!.accountKeyVersion).toBe(2);
    await unlocking;
    expect(s.state().phase).toBe("unlocked");
    await s.syncAndWait();
    expect(names(s)).toEqual(["Bank"]);
    s.dismissKeyNotice();
    expect(s.keyNotice()).toBeNull();
    // Writes go out under the new version.
    await s.vault!.saveItem(null, newItemPayload({ name: "After" }), null);
    await s.syncAndWait();
    expect(s.vault!.status()).toMatchObject({ pending: 0, lastError: null });
    s.dispose();
  });

  it("a sign-out during the commit leaves nothing on the device", async () => {
    const { server, storage, s } = await signedIn();
    server.state.afterCommit = () => s.logout(() => true);
    await s.rotateAccountKey(server.password);
    expect(s.state().phase).toBe("anon");
    expect(await storage.listSpaces(USER_ID)).toEqual([]);
    expect(await storage.getAccount(USER_ID)).toBeNull();
    expect(s.unsavedRecoveryKey()).toBeNull();
    s.dispose();
  });

  it("keeps an item saved while the commit was on its way", async () => {
    const { server, s } = await signedIn();
    server.state.afterCommit = () => s.vault!.saveItem(null, newItemPayload({ name: "Typed meanwhile" }), null);
    await s.rotateAccountKey(server.password);
    await s.syncAndWait();
    expect(names(s)).toEqual(["Bank", "Typed meanwhile"]);
    expect(s.vault!.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
    s.dispose();
  });

  it("a lost answer to the commit: the new recovery key is still shown", async () => {
    const { server, s } = await signedIn();
    server.state.afterCommit = () => {
      throw new TypeError("Failed to fetch");
    };
    const { recoveryKey } = await s.rotateAccountKey(server.password);
    expect(s.unsavedRecoveryKey()).toBe(recoveryKey);
    expect(s.state().phase).toBe("unlocked");
    await s.syncAndWait();
    expect(names(s)).toEqual(["Bank"]);
    s.dispose();
  });

  it("a queue from before a rotation made elsewhere survives the next sign-in", async () => {
    const { server, storage, s } = await signedIn();
    server.state.offline = true;
    await s.vault!.saveItem(null, newItemPayload({ name: "Made offline" }), null);
    await s.syncAndWait();
    s.lock();
    server.state.offline = false;

    // Another device rotates the key.
    const other = new Session({ storage: freshStorage(), local: otherLocal(), fetch: server.fetch, baseUrl: "", locks: null });
    await other.completeLogin(await other.prepareLogin("a@example.com", server.password));
    await other.rotateAccountKey(server.password);
    other.dispose();

    await expect(s.unlock(server.password)).rejects.toMatchObject({ code: PASSWORD_CHANGED_ELSEWHERE });
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    await s.syncAndWait();
    expect(names(s)).toEqual(["Bank", "Made offline"]);
    expect(s.vault!.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
    expect(s.keyNotice()).toContain("re-encrypted with a new key");
    expect((await storage.getAccount(USER_ID))!.accountKeyVersion).toBe(2);
    s.dispose();
  });

  /** This device holds an offline edit under the old key, from when the password was still `OLD_PW`; both changed elsewhere. */
  const OLD_PW = "the password from before";
  async function bothChanged(edit = true) {
    const { server, storage, s } = await signedIn();
    server.state.offline = edit;
    if (edit) await s.vault!.saveItem(null, newItemPayload({ name: "Made offline" }), null);
    await s.syncAndWait();
    const { accountKey } = await s.confirmPassword(server.password);
    await s.updateAccountCache(USER_ID, await rewrapForNewPassword(accountKey, OLD_PW));
    s.lock();
    server.state.offline = false;
    const other = new Session({ storage: freshStorage(), local: otherLocal(), fetch: server.fetch, baseUrl: "", locks: null });
    await other.completeLogin(await other.prepareLogin("a@example.com", server.password));
    const { recoveryKey } = await other.rotateAccountKey(server.password);
    other.dispose();
    await expect(s.unlock(OLD_PW)).rejects.toMatchObject({ code: PASSWORD_CHANGED_ELSEWHERE });
    return { server, storage, s, recoveryKey };
  }

  it("a queue from before both the password and the key changed waits for the old password", async () => {
    const { server, storage, s } = await bothChanged();
    const rec = await storage.getAccount(USER_ID);
    const signIn = async (answer?: KeyChangeAnswer) => s.completeLogin(await s.prepareLogin("a@example.com", server.password, answer));
    await expect(signIn()).rejects.toMatchObject({ code: OLD_PASSWORD_NEEDED, message: expect.stringContaining("1 change") });
    await expect(signIn({ previousPassword: "not that one" })).rejects.toMatchObject({ code: OLD_PASSWORD_NEEDED });
    expect(await storage.getAccount(USER_ID)).toEqual(rec);
    expect((await storage.load(USER_ID, "personal"))!.pending).toHaveLength(1);
    await signIn({ previousPassword: OLD_PW });
    await s.syncAndWait();
    expect(names(s)).toEqual(["Bank", "Made offline"]);
    s.dispose();
  });

  // Security audit 2026-12-27, twelfth round, finding 4.
  it("and so do the items held here, without any change waiting", async () => {
    const { server, storage, s } = await bothChanged(false);
    const signIn = async (answer?: KeyChangeAnswer) => s.completeLogin(await s.prepareLogin("a@example.com", server.password, answer));
    await expect(signIn()).rejects.toMatchObject({ code: OLD_PASSWORD_NEEDED, message: expect.stringContaining("1 item") });
    expect((await storage.load(USER_ID, "personal"))!.items).toHaveLength(1);
    await signIn({ previousPassword: OLD_PW });
    await s.syncAndWait();
    expect(names(s)).toEqual(["Bank"]);
    expect(s.vault!.status()).toMatchObject({ rejected: 0, lastError: null });
    s.dispose();
  });

  it("recovering an account that was re-encrypted elsewhere keeps the record the queue needs", async () => {
    const { storage, s, recoveryKey, server } = await bothChanged();
    const rec = await storage.getAccount(USER_ID);
    server.state.acct.registration.wrappedAccountKeyRecovery = String(
      (server.state.rotated!.newRecovery as Record<string, unknown>).wrappedAccountKeyRecovery,
    ) as typeof server.state.acct.registration.wrappedAccountKeyRecovery;
    server.state.recoveryAuth = await deriveRecoveryAuth(recoveryKey);
    await s.finishRecovery(await s.startRecovery("a@example.com", recoveryKey), "a brand new master password");
    expect(await storage.getAccount(USER_ID)).toEqual(rec);
    s.dispose();
  });

  it("stops when the server offers a key this device already replaced, until the user says it's right", async () => {
    const { server, storage, s } = await signedIn();
    const rec = (await storage.getAccount(USER_ID))!;
    s.lock();
    const newer = { ...rec, accountKeyVersion: 2, keyIds: [...rec.keyIds!, "the-newer-key"] };
    await storage.putAccount(newer);
    await expect(s.completeLogin(await s.prepareLogin("a@example.com", server.password))).rejects.toMatchObject({ code: KEY_WENT_BACK });
    expect(s.state().phase).toBe("anon");
    expect(await storage.getAccount(USER_ID)).toEqual(newer);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password, { olderKey: true }));
    expect(s.state().phase).toBe("unlocked");
    expect(s.keyNotice()).toContain("before your last key change");
    s.dispose();
  });

  it("also stops when the key is one this device knows for the same email under another user id", async () => {
    const { server, storage, s } = await signedIn();
    const rec = (await storage.getAccount(USER_ID))!;
    s.lock();
    // As if the server had made up a new user id for this email, and offered the key of the account this device knows.
    const OTHER = "0190a000-0000-7000-8000-0000000000ff";
    await storage.putAccount({ ...rec, userId: OTHER, accountKeyVersion: 2, keyIds: [...rec.keyIds!, "the-newer-key"] });
    await storage.save(OTHER, "personal", (await storage.load(USER_ID))!);
    await storage.clear(USER_ID);
    await expect(s.completeLogin(await s.prepareLogin("a@example.com", server.password))).rejects.toMatchObject({ code: KEY_WENT_BACK });
    expect(s.state().phase).toBe("anon");
    s.dispose();
  });

  it("signs out at once, keeping the change, when a write is refused because the key changed elsewhere", async () => {
    const { server, storage, s } = await signedIn();
    server.state.accountKeyVersion = 2;
    await s.vault!.saveItem(null, newItemPayload({ name: "Late" }), null);
    await s.syncAndWait();
    await vi.waitFor(() => expect(s.state().phase).toBe("anon"));
    expect(s.signInNotice()).toContain("changed on another device");
    expect((await storage.load(USER_ID, "personal"))!.pending).toHaveLength(1);
    s.dispose();
  });
});

describe("recovery with a lost answer", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("still gives the new recovery key when the server has the new password", async () => {
    const server = await fakeServer();
    const s = newSession(server);
    const rec = await s.startRecovery("a@example.com", server.state.acct.secrets.recoveryKey);
    server.state.loseResponse = true;
    const { recoveryKey } = await s.finishRecovery(rec, "a brand new master password");
    const sent = server.state.requests.filter((r) => r.path === "/api/auth/recover").at(-1)!.body;
    expect((sent.newRecovery as { recoveryAuth: string }).recoveryAuth).toBe(await deriveRecoveryAuth(recoveryKey));
  });

  it("also when the user had to send it again, and the old recovery key was refused by then", async () => {
    const server = await fakeServer();
    const s = newSession(server);
    const rec = await s.startRecovery("a@example.com", server.state.acct.secrets.recoveryKey);
    server.state.loseResponse = true;
    const prelogin = s.api.prelogin;
    s.api.prelogin = async () => {
      throw new ApiError("network", "offline");
    };
    await expect(s.finishRecovery(rec, "a brand new master password")).rejects.toMatchObject({ code: "network" });
    s.api.prelogin = prelogin;
    const { recoveryKey } = await s.finishRecovery(rec, "a brand new master password");
    expect(server.state.recoveryAuth).toBe(await deriveRecoveryAuth(recoveryKey));
  });
});

describe("Session.rotateAccountKey: the new recovery key", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("is dropped when the vault locks before it was saved, and the user is told, also after a reload", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = newSession(server, storage);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    await s.rotateAccountKey(server.password);
    expect(s.unsavedRecoveryKey()).not.toBeNull();
    // A closed tab: only the flag is left.
    const reloaded = newSession(server, storage);
    await reloaded.ready;
    expect(reloaded.keyNotice()).toBe(ROTATED_KEY_UNSEEN);
    reloaded.dispose();
    s.lock();
    expect(s.unsavedRecoveryKey()).toBeNull();
    expect(s.keyNotice()).toBe(ROTATED_KEY_UNSEEN);
    s.dismissKeyNotice();
    const later = newSession(server, storage);
    await later.ready;
    expect(later.keyNotice()).toBeNull();
    later.dispose();
    s.dispose();
  });

  it("the warning outlives a sign-out and a tab closed while the commit is on its way", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    const s = newSession(server, storage);
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    // The commit is on its way when the tab closes: the flag is already there.
    let flagged: string | null = null;
    const real = server.fetch.getMockImplementation()!;
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/key-rotation\/[^/]+\/commit$/.test(new URL(String(input), "http://x").pathname)) flagged = localStorage.getItem(unsavedRecoveryFlag(USER_ID));
      return real(input, init);
    });
    await s.rotateAccountKey(server.password);
    server.fetch.mockImplementation(real);
    expect(flagged).toBe("1");
    // Signed out before saving it: the next sign-in still says so.
    await s.logout(() => true);
    expect(s.keyNotice()).toBeNull();
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    expect(s.keyNotice()).toBe(ROTATED_KEY_UNSEEN);
    s.dismissKeyNotice();
    expect(localStorage.getItem(unsavedRecoveryFlag(USER_ID))).toBeNull();
    s.dispose();
  });
});
