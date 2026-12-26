import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KdfParamsError, newItemPayload } from "@vault/core";
import { CONFLICT_FIELD, KEY_WENT_BACK, Vault, VaultAccount } from "@vault/vault-client";
import { BIOMETRIC_LOCKOUT_NOTICE, BIOMETRIC_PROMPT, BIOMETRICS_CHANGED_NOTICE, PASSWORD_EVERY_MS } from "./biometric-unlock";
import { formFromRow, newItemDefaults } from "./item-form";
import { DEFAULT_SETTINGS, FileSettings } from "./platform/settings";
import { MobileSession, NetworkError, SESSION_ENDED_NOTICE, SIGN_OUT_UNSURE_NOTICE, WrongPasswordError } from "./session";
import { rotateSignKeyFromEnv } from "./rotate-sign-key";
import { FileVaultStorage } from "./storage";
import { FakeSecrets } from "./test/fake-secrets";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";
import { NodeFs } from "./test/node-fs";

type Server = Awaited<ReturnType<typeof fakeServer>>;
type Env = { storage: FileVaultStorage; secrets: FakeSecrets; settings: FileSettings };
const EMAIL = "a@example.com";
const DEFAULT_SERVER = "https://vault.gekophetweb.nl";

const pathOf = (input: unknown) => new URL(String(input), "http://x").pathname;
const unauthorized = () =>
  new Response(JSON.stringify({ code: "unauthorized", message: "no" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });

let dir: string;
let env: Env;

function freshEnv(): Env {
  const fs = new NodeFs();
  return {
    storage: new FileVaultStorage(fs, join(dir, "vault")),
    secrets: new FakeSecrets(),
    settings: new FileSettings(fs, join(dir, "settings.json")),
  };
}

function newSession(o: { fetch?: typeof globalThis.fetch; env?: Env; allowDevHttp?: boolean; now?: () => number; uptime?: () => number } = {}) {
  const e = o.env ?? env;
  return new MobileSession({
    ...e,
    deviceName: "Pixel 8",
    allowDevHttp: o.allowDevHttp ?? false,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.now ? { now: o.now } : {}),
    ...(o.uptime ? { uptime: o.uptime } : {}),
  });
}

async function signedIn(server: Server, fetch: typeof globalThis.fetch = server.fetch, now?: () => number) {
  const s = newSession({ fetch, ...(now ? { now } : {}) });
  await s.ready;
  await s.signIn(EMAIL, server.password);
  // Let the first sync settle.
  await s.account()!.personal.idle();
  return s;
}

/** Every file under the temp dir, as text. */
async function diskText(): Promise<string> {
  const out: string[] = [];
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) out.push(await readFile(join(e.parentPath, e.name), "utf8"));
  }
  return out.join("\n");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vault-session-"));
  env = freshEnv();
});
afterEach(async () => {
  vi.restoreAllMocks();
  // A background cache write may still be landing.
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("MobileSession", () => {
  let argon: { n: number };
  beforeEach(() => {
    argon = installFastArgon2();
  });

  it("signs in and opens the account", async () => {
    const server = await fakeServer();
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    argon.n = 0;
    expect(s.state()).toMatchObject({ phase: "anon", server: DEFAULT_SERVER, notice: null, biometric: "off", totpRequired: false });
    await s.signIn(EMAIL, server.password);
    expect(s.state()).toMatchObject({ phase: "unlocked", userId: USER_ID, email: EMAIL, totpRequired: false });
    expect(s.account()).not.toBeNull();
    const login = server.state.requests.find((r) => r.path === "/api/auth/login")!;
    expect(login.body).toMatchObject({ deviceType: "android", deviceName: "Pixel 8" });
    expect(server.fetch.mock.calls[0]![0]).toBe(`${DEFAULT_SERVER}/api/auth/prelogin`);
    expect(await env.secrets.getRefreshToken(USER_ID)).toBe("refresh-1");
    expect((await env.settings.get()).userId).toBe(USER_ID);
    expect(argon.n).toBe(1);
    await s.account()!.personal.idle();
    // Only the refresh token is kept, and only in Secrets: no token or password on disk.
    expect([...env.secrets.values.keys()]).toEqual([`refresh.${USER_ID}`]);
    const disk = await diskText();
    for (const secret of ["access-1", "refresh-1", server.password]) expect(disk).not.toContain(secret);
  });

  it("asks for the 2FA code and runs the KDF once", async () => {
    const server = await fakeServer({ totp: "123456" });
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    argon.n = 0;
    await s.signIn(EMAIL, server.password);
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: true });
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

  it("a 2FA step past 5 minutes takes no code, and coming back to the app after that ends it", async () => {
    const server = await fakeServer({ totp: "123456" });
    let now = 1_000_000;
    const s = newSession({ fetch: server.fetch, now: () => now });
    await s.ready;
    await s.signIn(EMAIL, server.password);
    // Going to the authenticator app and back keeps it.
    s.onAppState("background");
    s.onAppState("active");
    expect(s.state().totpRequired).toBe(true);
    now += 5 * 60_000 + 1;
    await expect(s.submitTotp("123456")).rejects.toMatchObject({ code: "login_expired" });
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: false });

    await s.signIn(EMAIL, server.password);
    s.onAppState("background");
    now += 5 * 60_000 + 1;
    s.onAppState("active");
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: false });
    expect(s.state().notice).toContain("took too long");
    await expect(s.submitTotp("123456")).rejects.toMatchObject({ code: "no_login" });
  });

  it("a login reply with another salt than pre-login gave is refused", async () => {
    const server = await fakeServer();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const res = await server.fetch(input, init);
      if (!String(input).endsWith("/api/auth/login") || res.status !== 200) return res;
      const body = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...body, salt: "AAAAAAAAAAAAAAAAAAAAAA" }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const s = newSession({ fetch });
    await s.ready;
    await expect(s.signIn(EMAIL, server.password)).rejects.toMatchObject({ code: "login_mismatch" });
    expect(s.state().phase).toBe("anon");
  });

  it("starts over from the 2FA step", async () => {
    const server = await fakeServer({ totp: "123456" });
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    await s.signIn(EMAIL, server.password);
    expect(s.state().totpRequired).toBe(true);
    await s.cancelSignIn();
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: false });
    await expect(s.submitTotp("123456")).rejects.toMatchObject({ code: "no_login" });
    await s.cancelSignIn(); // no attempt: no-op
    expect(s.state().phase).toBe("anon");
  });

  it("refuses weak KDF params", async () => {
    const server = await fakeServer({ kdf: { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 } });
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    argon.n = 0;
    await expect(s.signIn(EMAIL, server.password)).rejects.toBeInstanceOf(KdfParamsError);
    expect(server.paths()).not.toContain("/api/auth/login");
    expect(argon.n).toBe(0);
    expect(s.state().phase).toBe("anon");
  });

  it("a wrong password at sign-in is refused by the server and leaves anon", async () => {
    const server = await fakeServer();
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    await expect(s.signIn(EMAIL, "wrong")).rejects.toMatchObject({ code: "invalid_credentials" });
    expect(s.state()).toMatchObject({ phase: "anon", totpRequired: false });
    expect(env.secrets.values.size).toBe(0);
  });

  it("offline sign-in is a network error", async () => {
    const s = newSession({ fetch: () => Promise.reject(new TypeError("Network request failed")) });
    await s.ready;
    const err = await s.signIn("a@example.com", "pw").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject({ code: "network", message: "Can't reach the server" });
    expect(s.state().phase).toBe("anon");
  });

  it("a network failure while sending the 2FA code is a network error", async () => {
    const server = await fakeServer({ totp: "123456" });
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    await s.signIn(EMAIL, server.password);
    server.state.offline = true;
    await expect(s.submitTotp("123456")).rejects.toBeInstanceOf(NetworkError);
  });

  it("restarts locked (the key lives in memory only)", async () => {
    const server = await fakeServer();
    const s1 = await signedIn(server);
    await s1.account()!.personal.saveItem(null, newItemPayload({ name: "Mail" }), null);
    await s1.account()!.personal.idle();

    const before = server.state.requests.length;
    const s2 = newSession({ fetch: server.fetch });
    expect(s2.state().phase).toBe("loading");
    await s2.ready;
    expect(s2.state()).toMatchObject({ phase: "locked", userId: USER_ID, email: EMAIL, server: DEFAULT_SERVER });
    expect(s2.account()).toBeNull();
    expect(server.state.requests.length).toBe(before);
  });

  it("restarts signed out without a refresh token", async () => {
    const server = await fakeServer();
    await signedIn(server);
    await env.secrets.deleteRefreshToken(USER_ID);
    const s2 = newSession({ fetch: server.fetch });
    await s2.ready;
    expect(s2.state()).toMatchObject({ phase: "anon", userId: null, email: null });
  });

  it("unlocks offline after a restart, from the cache", async () => {
    const server = await fakeServer();
    const s1 = await signedIn(server);
    await s1.account()!.personal.saveItem(null, newItemPayload({ name: "Mail" }), null);
    await s1.account()!.personal.idle();
    const offline = vi.fn(() => Promise.reject(new TypeError("Network request failed")));
    const s2 = newSession({ fetch: offline });
    await s2.ready;
    expect(s2.state().phase).toBe("locked");
    await s2.unlock(server.password);
    expect(s2.state().phase).toBe("unlocked");
    expect(s2.account()!.personal.items().map((i) => i.payload.name)).toEqual(["Mail"]);
    // The refresh token survives a failed (offline) sync.
    await s2.account()!.personal.idle();
    expect(await env.secrets.getRefreshToken(USER_ID)).toBe("refresh-1");
  });

  it("lock drops the account; a wrong password does not unlock", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const account = s.account()!;
    await s.lock();
    expect(s.state()).toMatchObject({ phase: "locked", userId: USER_ID, email: EMAIL });
    expect(s.account()).toBeNull();
    expect(() => account.personal.items()).toThrow();

    server.state.offline = true;
    const err = await s.unlock("wrong password").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WrongPasswordError);
    expect(err).toMatchObject({ code: "wrong_password", message: "Wrong master password" });
    expect(s.state().phase).toBe("locked");
    await s.unlock(server.password);
    expect(s.state().phase).toBe("unlocked");
    expect(s.account()).not.toBeNull();
  });

  it("online, an unlock with a password changed elsewhere signs out with a notice", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.lock();
    server.state.newSalt = "c29tZSBvdGhlciBzYWx0IG9mIDE2Yg";
    await expect(s.unlock(server.password)).rejects.toMatchObject({ code: "password_changed_elsewhere" });
    expect(s.state()).toMatchObject({ phase: "anon", notice: expect.stringMatching(/changed on another device/) });
    expect(s.account()).toBeNull();
  });

  it("two unlocks at once open one account, and lock locks it", async () => {
    const server = await fakeServer();
    await (await signedIn(server)).lock();
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    const open = vi.spyOn(VaultAccount, "open");
    await Promise.all([s.unlock(server.password), s.unlock(server.password)]);
    expect(open).toHaveBeenCalledTimes(1);
    const account = s.account()!;
    await s.lock();
    expect(() => account.personal.items()).toThrow();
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
  });

  it("sign out during unlock leaves nothing open", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.lock();
    const unlocking = s.unlock(server.password);
    const signingOut = s.signOut();
    await Promise.allSettled([unlocking, signingOut]);
    expect(s.state()).toMatchObject({ phase: "anon", userId: null });
    expect(s.account()).toBeNull();
    expect(env.secrets.values.size).toBe(0);
    expect(await env.storage.getAccount(USER_ID)).toBeNull();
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
    const s = await signedIn(server, fetch);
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
    expect(await env.secrets.getRefreshToken(USER_ID)).toBeNull();
    expect(await env.secrets.getRefreshToken(OTHER)).toBe("refresh-1");
    expect((await env.settings.get()).userId).toBe(OTHER);
  });

  describe("a failure after the server accepted the login ends that session", () => {
    async function expectAborted(server: Server, s: MobileSession, error: unknown) {
      await s.ready;
      await expect(s.signIn(EMAIL, server.password)).rejects.toMatchObject(error as object);
      expect(server.paths()).toContain("/api/auth/logout");
      expect(s.state()).toMatchObject({ phase: "anon", userId: null });
      expect(s.account()).toBeNull();
      expect(env.secrets.values.size).toBe(0);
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
      const s = newSession({ fetch: rewriteLogin(server, { wrappedAccountKey: other.state.acct.registration.wrappedAccountKey }) });
      await s.ready;
      const err = await s.signIn(EMAIL, server.password).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WrongPasswordError);
      expect(server.paths()).toContain("/api/auth/logout");
      expect(s.state()).toMatchObject({ phase: "anon", userId: null });
      expect(env.secrets.values.size).toBe(0);
    });

    it("weak KDF params in the login answer", async () => {
      const server = await fakeServer();
      const s = newSession({ fetch: rewriteLogin(server, { kdf: { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 } }) });
      await expectAborted(server, s, { name: "KdfParamsError" });
    });

    it("the cache cannot be written", async () => {
      const server = await fakeServer();
      vi.spyOn(env.storage, "putAccount").mockRejectedValue(new Error("disk full"));
      const s = newSession({ fetch: server.fetch });
      await expectAborted(server, s, { message: "disk full" });
    });

    it("the keypair changed on another device", async () => {
      const server = await fakeServer();
      server.state.keys = null;
      server.state.keysConflict = true;
      const s = newSession({ fetch: server.fetch });
      await expectAborted(server, s, { code: "user_keys_changed" });
    });
  });

  it("sign out revokes the session and wipes this phone", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Mail" }), null);
    await s.account()!.personal.idle();
    await s.signOut();
    expect(s.state()).toMatchObject({ phase: "anon", userId: null, email: null, notice: null });
    expect(s.account()).toBeNull();
    expect(server.paths()).toContain("/api/auth/logout");
    expect(env.secrets.values.size).toBe(0);
    expect(await env.storage.getAccount(USER_ID)).toBeNull();
    expect(await env.storage.load(USER_ID, "personal")).toBeNull();
    expect((await env.settings.get()).userId).toBeNull();
    const s2 = newSession({ fetch: server.fetch });
    await s2.ready;
    expect(s2.state().phase).toBe("anon");
  });

  it("signs out when the revoke fails", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    server.state.offline = true;
    await s.signOut();
    expect(s.state().phase).toBe("anon");
    // Said on the sign-in screen: the session may still be open (security review 2026-12-24, sixth round).
    expect(s.state().notice).toBe(SIGN_OUT_UNSURE_NOTICE);
    expect(env.secrets.values.size).toBe(0);
    expect(await env.storage.getAccount(USER_ID)).toBeNull();
  });

  it("a sign-out of a session that was over already says nothing", async () => {
    const server = await fakeServer();
    const over = () => new Response(JSON.stringify({ code: "unauthorized", message: "Unknown session" }), { status: 401 });
    let ended = false;
    const fetch = (async (input, init) =>
      ended && /\/api\/auth\/(logout|refresh)$/.test(String(input)) ? over() : server.fetch(input, init)) as typeof globalThis.fetch;
    const s = await signedIn(server, fetch);
    ended = true;
    await s.signOut();
    expect(s.state()).toMatchObject({ phase: "anon", notice: null });
  });

  it("counts unsynced changes, unlocked and locked, and the sign-out then drops them", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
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
    const s = await signedIn(await fakeServer());
    const { storage } = env;
    const mine = (await storage.load(USER_ID, "personal"))!;
    await storage.save(USER_ID, team, { ...mine, spaceId: team, pending: [{ op: "deleteItem", id: team, baseRevision: 1, queuedAt: "2026-12-23T00:00:00.000Z" }] });
    expect(s.account()!.teams()).toEqual([]);
    expect(await s.pendingCount()).toBe(1);
  });

  it("counts a change the server refused as unsynced: signing out would drop it (security review 2026-12-23)", async () => {
    const s = await signedIn(await fakeServer());
    const vault = s.account()!.personal;
    const real = vault.status.bind(vault);
    vi.spyOn(vault, "status").mockImplementation(() => ({ ...real(), pending: 0, rejected: 1 }));
    expect(await s.pendingCount()).toBe(1);
  });

  it("the server ends the session: the cache with its pending write stays and is pushed after the next sign-in", async () => {
    const server = await fakeServer();
    let armed = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (armed && (path === "/api/auth/refresh" || path === "/api/sync" || path.startsWith("/api/items/"))) return unauthorized();
      return server.fetch(input, init);
    });
    const s = await signedIn(server, fetch);
    armed = true;
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Queued" }), null);
    await s.account()!.personal.idle();
    s.syncNow();
    await vi.waitFor(() => expect(s.state().phase).toBe("anon"));
    expect(s.state()).toMatchObject({ userId: null, email: null, notice: SESSION_ENDED_NOTICE });
    expect(s.account()).toBeNull();
    await vi.waitFor(async () => expect(await env.secrets.getRefreshToken(USER_ID)).toBeNull());
    expect((await Vault.peekStatus(env.storage, USER_ID, "personal")).pending).toBeGreaterThan(0);
    expect(server.state.items.size).toBe(0);

    armed = false;
    await s.signIn(EMAIL, server.password);
    expect(s.state()).toMatchObject({ phase: "unlocked", notice: null });
    await vi.waitFor(() => expect(server.state.items.size).toBe(1));
    expect(s.account()!.personal.items().map((i) => i.payload.name)).toEqual(["Queued"]);
    await s.account()!.personal.idle();
  });

  it("after the account key was rotated elsewhere, the next sign-in keeps what was queued here; biometrics go off", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Bank" }), null);
    await s.account()!.sync();
    await s.enableBiometrics();
    expect(s.state().biometric).toBe("on");
    server.state.offline = true;
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Queued" }), null);
    await s.lock();
    server.state.offline = false;
    await server.rotateElsewhere();

    await s.signIn(EMAIL, server.password);
    expect(s.state()).toMatchObject({ phase: "unlocked", notice: expect.stringContaining("re-encrypted with a new key"), biometric: "off" });
    await s.account()!.sync();
    expect(s.account()!.personal.items().map((i) => i.payload.name).sort()).toEqual(["Bank", "Queued"]);
    expect(s.account()!.personal.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
    expect((await env.storage.getAccount(USER_ID))!.accountKeyVersion).toBe(2);
  });

  it("stops when the server offers a key this device already replaced, until the user says it's right", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const { storage } = env;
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

  it("a refresh finishing during sign-out puts no token back", async () => {
    const server = await fakeServer();
    let armed = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let releaseLogout!: () => void;
    const logoutGate = new Promise<void>((r) => (releaseLogout = r));
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (armed && path === "/api/sync" && new Headers(init?.headers).get("Authorization") !== "Bearer access-2") {
        return unauthorized();
      }
      if (armed && path === "/api/auth/refresh") await gate;
      if (armed && path === "/api/auth/logout") await logoutGate;
      return server.fetch(input, init);
    });
    const s = await signedIn(server, fetch);
    armed = true;
    s.syncNow();
    await vi.waitFor(() => expect(fetch.mock.calls.some((c) => pathOf(c[0]) === "/api/auth/refresh")).toBe(true));
    // The refresh answers while the sign-out waits for its logout: only the epoch (a new ApiClient) keeps the
    // stale token from being written.
    const writes = vi.spyOn(env.secrets, "setRefreshToken");
    const signingOut = s.signOut();
    await vi.waitFor(() => expect(fetch.mock.calls.some((c) => pathOf(c[0]) === "/api/auth/logout")).toBe(true));
    // Shown locked while the server is told (eighth review).
    expect(s.state().phase).toBe("locked");
    release();
    await vi.waitFor(() => expect(server.paths()).toContain("/api/auth/refresh"));
    await new Promise((r) => setTimeout(r, 50));
    releaseLogout();
    await signingOut;
    expect(writes.mock.calls.map((c) => c[1])).not.toContain("refresh-2");
    expect(env.secrets.values.size).toBe(0);
  });

  it("stores the user before its refresh token, and reads the token from Secrets only on restore", async () => {
    const server = await fakeServer();
    const order: string[] = [];
    const update = env.settings.update.bind(env.settings);
    vi.spyOn(env.settings, "update").mockImplementation(async (p) => {
      if (p.userId) order.push("settings.userId");
      await update(p);
    });
    const set = vi.spyOn(env.secrets, "setRefreshToken");
    set.mockImplementation(async (u, t) => {
      order.push("secrets.refresh");
      env.secrets.values.set(`refresh.${u}`, t);
    });
    const get = vi.spyOn(env.secrets, "getRefreshToken");
    const s = await signedIn(server);
    expect(order).toEqual(["settings.userId", "secrets.refresh"]);
    s.syncNow();
    await s.account()!.personal.idle();
    await s.lock();
    await s.unlock(server.password);
    await s.account()!.personal.idle();
    expect(get).not.toHaveBeenCalled();
    const s2 = newSession({ fetch: server.fetch });
    await s2.ready;
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("a rotated refresh token is stored, also when the refresh finishes after lock", async () => {
    const server = await fakeServer();
    let armed = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (armed && path === "/api/sync" && new Headers(init?.headers).get("Authorization") !== "Bearer access-2") return unauthorized();
      if (armed && path === "/api/auth/refresh") await gate;
      return server.fetch(input, init);
    });
    const s = await signedIn(server, fetch);
    armed = true;
    s.syncNow();
    await vi.waitFor(() => expect(fetch.mock.calls.some((c) => pathOf(c[0]) === "/api/auth/refresh")).toBe(true));
    await s.lock();
    release();
    await vi.waitFor(async () => expect(await env.secrets.getRefreshToken(USER_ID)).toBe("refresh-2"));
    expect(await diskText()).not.toContain("access-2");
  });

  it("syncSoon syncs once, a second after the last call", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    vi.useFakeTimers();
    try {
      const syncs = () => server.paths().filter((p) => p === "/api/sync").length;
      const before = syncs();
      s.syncSoon();
      await vi.advanceTimersByTimeAsync(600);
      s.syncSoon();
      await vi.advanceTimersByTimeAsync(600);
      expect(syncs()).toBe(before);
      await vi.advanceTimersByTimeAsync(500);
      expect(syncs()).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers to signed out when reading the settings throws during restore, and can still sign in", async () => {
    const server = await fakeServer();
    const spy = vi.spyOn(env.settings, "get").mockRejectedValueOnce(new Error("storage broke"));
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    expect(s.state()).toMatchObject({ phase: "anon", server: DEFAULT_SERVER });
    spy.mockRestore();
    await s.signIn(EMAIL, server.password);
    expect(s.state().phase).toBe("unlocked");
  });

  it("recovers to locked when reading the account record throws during restore", async () => {
    const server = await fakeServer();
    await signedIn(server);
    vi.spyOn(env.storage, "getAccount").mockRejectedValueOnce(new Error("storage broke"));
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    expect(s.state()).toMatchObject({ phase: "locked", userId: USER_ID });
    await s.unlock(server.password);
    expect(s.state().phase).toBe("unlocked");
  });

  it("changes the server only while signed out", async () => {
    const server = await fakeServer();
    const s = newSession({ fetch: server.fetch, allowDevHttp: true });
    await s.ready;
    await s.setServer(" http://10.0.2.2:3000/ ");
    expect(s.state().server).toBe("http://10.0.2.2:3000");
    expect((await env.settings.get()).server).toBe("http://10.0.2.2:3000");
    await s.signIn(EMAIL, server.password);
    expect(server.fetch.mock.calls[0]![0]).toBe("http://10.0.2.2:3000/api/auth/prelogin");
    await expect(s.setServer("https://other.example")).rejects.toMatchObject({ code: "signed_in" });
    expect(s.state().server).toBe("http://10.0.2.2:3000");
    // A restart uses the stored server.
    const s2 = newSession({ fetch: server.fetch });
    await s2.ready;
    expect(s2.state().server).toBe("http://10.0.2.2:3000");
  });

  it("refuses a server address that is not allowed", async () => {
    const server = await fakeServer();
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    for (const bad of ["http://10.0.2.2:3000", "http://example.com", "ftp://x", ""]) {
      await expect(s.setServer(bad)).rejects.toMatchObject({ code: "bad_server" });
    }
    expect(s.state().server).toBe(DEFAULT_SERVER);
    await s.setServer("vault.example.com");
    expect(s.state().server).toBe("https://vault.example.com");
  });

  it("tells subscribers about changes", async () => {
    const server = await fakeServer();
    const s = newSession({ fetch: server.fetch });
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

describe("MobileSession.regions", () => {
  const TWO = {
    current: "eu",
    regions: [
      { id: "eu", name: "EU", origin: "https://vault.gekophetweb.nl" },
      { id: "usa", name: "USA", origin: "https://usa.vault.example.test" },
    ],
  };
  beforeEach(() => {
    installFastArgon2();
  });

  it("returns the server's list and keeps it for that server", async () => {
    const server = await fakeServer({ regions: TWO });
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    expect(await s.regions()).toEqual(TWO);
    expect((await env.settings.get()).regions).toEqual({ server: DEFAULT_SERVER, info: TWO });
  });

  it("falls back to the kept list when the server fails", async () => {
    const server = await fakeServer({ regions: TWO });
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    await s.regions();
    server.state.regions = "fail";
    expect(await s.regions()).toEqual(TWO);
    server.state.offline = true;
    expect(await s.regions()).toEqual(TWO);
  });

  it("does not use another server's kept list", async () => {
    const server = await fakeServer({ regions: TWO });
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    await s.regions();
    server.state.regions = "fail";
    await s.setServer("https://usa.vault.example.test");
    expect(await s.regions()).toBeNull();
  });

  it("gives null for an older server without the endpoint, and sign-in still works", async () => {
    const server = await fakeServer({ regions: "404" });
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    expect(await s.regions()).toBeNull();
    await s.signIn(EMAIL, server.password);
    expect(s.state().phase).toBe("unlocked");
  });
});

describe("MobileSession: changing server mid sign-in", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("drops a pending 2FA login, so its credential never reaches the new server", async () => {
    const server = await fakeServer({ totp: "123456" });
    const s = newSession({ fetch: server.fetch });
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

describe("MobileSession: auto-lock and the sync loop", () => {
  beforeEach(() => {
    installFastArgon2();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const syncsOf = (server: Server) => server.paths().filter((p) => p === "/api/sync").length;

  it("locks on return from the background after the chosen time", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.setAutoLock(5);
    vi.useFakeTimers();
    s.onAppState("background");
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1000);
    s.onAppState("active");
    await vi.advanceTimersByTimeAsync(0);
    expect(s.state().phase).toBe("unlocked");
    s.onAppState("background");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    s.onAppState("active");
    await vi.advanceTimersByTimeAsync(0);
    expect(s.state().phase).toBe("locked");
    expect(s.account()).toBeNull();
  });

  it("locks before any sync when returning past the deadline, and stops the loop", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.setAutoLock("immediately");
    vi.useFakeTimers();
    s.onAppState("background");
    const before = syncsOf(server);
    s.onAppState("active");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(s.state().phase).toBe("locked");
    expect(syncsOf(server)).toBe(before);
  });

  it("syncs when the app comes to the front and every 60 s while active, not in the background", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.setAutoLock("never");
    vi.useFakeTimers();
    const base = syncsOf(server);
    s.onAppState("background");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(syncsOf(server)).toBe(base);
    s.onAppState("active");
    await vi.advanceTimersByTimeAsync(0);
    await s.account()!.personal.idle();
    expect(syncsOf(server)).toBe(base + 1);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(syncsOf(server)).toBe(base + 1);
    await vi.advanceTimersByTimeAsync(1000);
    await s.account()!.personal.idle();
    expect(syncsOf(server)).toBe(base + 2);
    await vi.advanceTimersByTimeAsync(60_000);
    await s.account()!.personal.idle();
    expect(syncsOf(server)).toBe(base + 3);
    s.onAppState("background");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(syncsOf(server)).toBe(base + 3);
  });

  it("timers run while unlocked and in front, and a lock, a sign-out or a server-ended session stops them", async () => {
    vi.useFakeTimers();
    const server = await fakeServer();
    let armed = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (armed && (path === "/api/auth/refresh" || path === "/api/sync")) return unauthorized();
      return server.fetch(input, init);
    });
    const s = await signedIn(server, fetch);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const running = vi.getTimerCount();
    s.onAppState("active");
    s.onAppState("active");
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(running);

    s.onAppState("background");
    expect(vi.getTimerCount()).toBe(0);
    s.onAppState("active");
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(running);

    await s.lock();
    expect(vi.getTimerCount()).toBe(0);
    const base = syncsOf(server);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(syncsOf(server)).toBe(base);

    await s.unlock(server.password);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await s.signOut();
    expect(vi.getTimerCount()).toBe(0);

    await s.signIn(EMAIL, server.password);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    armed = true;
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Queued" }), null);
    await s.account()!.personal.idle();
    s.syncNow();
    await vi.waitFor(() => expect(s.state().phase).toBe("anon"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a second active event does not extend the foreground inactivity lock", async () => {
    vi.useFakeTimers();
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.setAutoLock(1);
    s.touch();
    await vi.advanceTimersByTimeAsync(50_000);
    s.onAppState("active");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.state().phase).toBe("locked");
  });

  it("a sign-out during the inactivity time ends signed out with no timers, even when logout is slow", async () => {
    vi.useFakeTimers();
    const server = await fakeServer();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let armed = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (armed && pathOf(input) === "/api/auth/logout") await gate;
      return server.fetch(input, init);
    });
    const s = await signedIn(server, fetch);
    await s.setAutoLock(1);
    s.touch();
    await vi.advanceTimersByTimeAsync(59_000);
    armed = true;
    const out = s.signOut();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);
    open();
    await out;
    expect(s.state().phase).toBe("anon");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("an unlock that was waiting while time passed ends unlocked with fresh timers, then the inactivity lock locks it", async () => {
    vi.useFakeTimers();
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.setAutoLock(1);
    await vi.advanceTimersByTimeAsync(59_000);
    await s.lock();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const { setArgon2id } = await import("@vault/core");
    setArgon2id(async ({ password, salt }) => {
      await gate;
      const buf = new Uint8Array(password.length + salt.length);
      buf.set(password);
      buf.set(salt, password.length);
      return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
    });
    const unlocking = s.unlock(server.password);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);
    open();
    await unlocking;
    expect(s.state().phase).toBe("unlocked");
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.state().phase).toBe("locked");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("locks in the foreground after the time without a touch", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.setAutoLock(1);
    vi.useFakeTimers();
    s.touch();
    await vi.advanceTimersByTimeAsync(50_000);
    s.touch();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(s.state().phase).toBe("unlocked");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.state().phase).toBe("locked");
  });

  it("a system dialog hold keeps 'immediately' from locking; the release makes the next background count", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.setAutoLock("immediately");
    vi.useFakeTimers();
    const release = s.holdForSystemUi();
    s.onAppState("background");
    s.onAppState("active");
    await vi.advanceTimersByTimeAsync(10);
    expect(s.state().phase).toBe("unlocked");
    release();
    release();
    s.onAppState("background");
    s.onAppState("active");
    await vi.advanceTimersByTimeAsync(10);
    expect(s.state().phase).toBe("locked");
  });

  it("'immediately' stays unlocked when the picker result (the release) arrives before 'active'", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.setAutoLock("immediately");
    vi.useFakeTimers();
    const release = s.holdForSystemUi();
    s.onAppState("background");
    await vi.advanceTimersByTimeAsync(15_000);
    release();
    await vi.advanceTimersByTimeAsync(50);
    s.onAppState("active");
    await vi.advanceTimersByTimeAsync(10);
    expect(s.state().phase).toBe("unlocked");
  });

  it("the setting is stored and read after a restart", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.setAutoLock(15);
    expect((await env.settings.get()).autoLock).toBe(15);
    const s2 = newSession({ fetch: server.fetch });
    await s2.ready;
    await s2.unlock(server.password);
    vi.useFakeTimers();
    s2.onAppState("background");
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    s2.onAppState("active");
    await vi.advanceTimersByTimeAsync(0);
    expect(s2.state().phase).toBe("unlocked");
  });

  it("backgrounded during unlock ends locked", async () => {
    const server = await fakeServer();
    await (await signedIn(server)).lock();
    const s = newSession({ fetch: server.fetch });
    await s.ready;
    await s.setAutoLock("immediately");
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const { setArgon2id } = await import("@vault/core");
    setArgon2id(async ({ password, salt }) => {
      await gate;
      const buf = new Uint8Array(password.length + salt.length);
      buf.set(password);
      buf.set(salt, password.length);
      return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
    });
    const unlocking = s.unlock(server.password);
    s.onAppState("background");
    const before = syncsOf(server);
    open();
    await unlocking;
    await s.account()!.personal.idle();
    expect(syncsOf(server)).toBe(before);
    s.onAppState("active");
    await vi.waitFor(() => expect(s.state().phase).toBe("locked"));
    expect(s.account()).toBeNull();
  });
});

describe("MobileSession: biometric unlock", () => {
  let argon: { n: number };
  beforeEach(() => {
    argon = installFastArgon2();
  });

  const bioKey = `bio.${USER_ID}`;
  const prefs = async () => (await env.settings.get()).biometric;

  /** Signed in, biometrics turned on, then locked. */
  async function enabledAndLocked(server: Server, now?: () => number) {
    const s = await signedIn(server, server.fetch, now);
    await s.enableBiometrics();
    await s.lock();
    return s;
  }

  it("offers biometrics once after the first password unlock", async () => {
    const server = await fakeServer();
    // The sign-in is the first master-password entry on this phone: the offer shows.
    const s = await signedIn(server);
    expect(s.state()).toMatchObject({ biometric: "off", offerBiometrics: true });
    expect(await prefs()).toMatchObject({ enabled: false, offered: true });
    await s.declineBiometricOffer();
    expect(s.state().offerBiometrics).toBe(false);
    await s.lock();
    await s.unlock(server.password);
    expect(s.state().offerBiometrics).toBe(false);
    await s.account()!.personal.idle();
    // A sign-out forgets the user, the offer included: the next sign-in offers again.
    await s.signOut();
    await s.signIn(EMAIL, server.password);
    expect(s.state().offerBiometrics).toBe(true);
    await s.account()!.personal.idle();
  });

  describe("a fingerprint prompt that never answers (security review 2026-12-23)", () => {
    /** Unlocked, with the prompt for turning biometrics on open; `answer` ends it. */
    async function prompting() {
      let up = 1_000;
      const server = await fakeServer();
      const s = await signedIn(server);
      const kept = env.secrets.setBiometricKey.bind(env.secrets);
      let answer!: () => void;
      let stored: Uint8Array | undefined;
      env.secrets.setBiometricKey = async (userId, key) => {
        await new Promise<void>((r) => (answer = r));
        stored = key.slice();
        await kept(userId, key);
      };
      const account = s.account()!;
      const enabling = s.enableBiometrics();
      await vi.waitFor(() => expect(answer).toBeDefined());
      return { server, s, account, enabling, answer: () => answer(), stored: () => stored, up: (ms: number) => (up += ms) };
    }

    it("doesn't hold up a lock; answered later, biometrics are on with the right key", async () => {
      const { server, s, account, enabling, answer, stored } = await prompting();
      const locking = s.lock();
      expect(s.state().phase).toBe("locked");
      expect(() => account.personal.items()).toThrow();
      answer();
      await Promise.all([enabling, locking]);
      expect(s.state()).toMatchObject({ phase: "locked", biometric: "on" });
      expect(stored()!.some((b) => b !== 0)).toBe(true);
      await s.unlockWithBiometrics();
      expect(s.state().phase).toBe("unlocked");
      expect(server).toBeDefined();
    });

    it("doesn't keep the vault open through a sign-out", async () => {
      const { s, account, enabling, answer } = await prompting();
      const leaving = s.signOut();
      expect(s.state().phase).toBe("locked");
      expect(() => account.personal.items()).toThrow();
      answer();
      await Promise.allSettled([enabling, leaving]);
      expect(s.state()).toMatchObject({ phase: "anon", userId: null });
      expect(env.secrets.values.size).toBe(0);
    });
  });

  it("without a strong biometric nothing is offered, and the one offer is not used up", async () => {
    const server = await fakeServer();
    env.secrets.available = false;
    const s = await signedIn(server);
    expect(s.state().offerBiometrics).toBe(false);
    expect(await prefs()).toMatchObject({ offered: false });
    await s.lock();
    env.secrets.available = true;
    await s.unlock(server.password);
    expect(s.state().offerBiometrics).toBe(true);
    await s.lock();
    await s.unlock(server.password);
    expect(s.state().offerBiometrics).toBe(false);
  });

  it("turning biometrics on while on is a no-op; a failed turn-on leaves them off", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.enableBiometrics();
    const stored = env.secrets.values.get(bioKey);
    const sets = env.secrets.setCalls;
    await s.enableBiometrics();
    expect(env.secrets.setCalls).toBe(sets);
    expect(env.secrets.values.get(bioKey)).toBe(stored);
    expect(s.state().biometric).toBe("on");
    await s.disableBiometrics();
    env.secrets.failSet = true;
    await expect(s.enableBiometrics()).rejects.toThrow();
    expect(s.state().biometric).toBe("off");
    expect(env.secrets.values.has(bioKey)).toBe(false);
    expect(await prefs()).toMatchObject({ enabled: false });
  });

  it("biometric unlock opens the vault without Argon2", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Mail" }), null);
    await s.account()!.personal.idle();
    await s.enableBiometrics();
    expect(s.state()).toMatchObject({ biometric: "on", offerBiometrics: false });
    expect(env.secrets.values.has(bioKey)).toBe(true);
    expect(await prefs()).toMatchObject({ enabled: true });
    await s.lock();
    // The session's copy of the account key went with the lock.
    expect(env.secrets.lastSet!.every((b) => b === 0)).toBe(true);
    expect(s.state().biometric).toBe("on");
    argon.n = 0;
    await s.unlockWithBiometrics();
    expect(s.state().phase).toBe("unlocked");
    expect(argon.n).toBe(0);
    expect(env.secrets.prompts).toEqual([BIOMETRIC_PROMPT]);
    // The key read from the Keystore is wiped once the account is open.
    expect(env.secrets.lastRead!.every((b) => b === 0)).toBe(true);
    expect(s.account()!.personal.items().map((i) => i.payload.name)).toEqual(["Mail"]);
    await s.account()!.personal.idle();
    await s.lock();
    // After a restart too.
    const s2 = newSession({ fetch: server.fetch });
    await s2.ready;
    expect(s2.state()).toMatchObject({ phase: "locked", biometric: "on" });
    await s2.unlockWithBiometrics();
    expect(s2.state().phase).toBe("unlocked");
    expect(argon.n).toBe(0);
    await s2.account()!.personal.idle();
  });

  it("turning biometrics on needs an unlocked vault", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.lock();
    await expect(s.enableBiometrics()).rejects.toMatchObject({ code: "locked" });
    expect(env.secrets.values.has(bioKey)).toBe(false);
    await expect(s.unlockWithBiometrics()).rejects.toMatchObject({ code: "biometrics_off" });
    expect(env.secrets.prompts).toEqual([]);
  });

  it("invalidated key turns biometrics off with a notice", async () => {
    const server = await fakeServer();
    const s = await enabledAndLocked(server);
    env.secrets.failReads.push("invalidated");
    await s.unlockWithBiometrics();
    expect(s.state()).toMatchObject({ phase: "locked", biometric: "off", notice: BIOMETRICS_CHANGED_NOTICE });
    expect(env.secrets.values.has(bioKey)).toBe(false);
    expect(await prefs()).toMatchObject({ enabled: false });
    // The master password still works, and clears the notice.
    await s.unlock(server.password);
    expect(s.state()).toMatchObject({ phase: "unlocked", biometric: "off", notice: null });
    await s.account()!.personal.idle();
  });

  it("cancelled and lockout keep biometrics on and fall back to the password", async () => {
    const server = await fakeServer();
    const s = await enabledAndLocked(server);
    env.secrets.failReads.push("cancelled");
    await s.unlockWithBiometrics();
    expect(s.state()).toMatchObject({ phase: "locked", biometric: "on", notice: null });
    env.secrets.failReads.push("lockout");
    await s.unlockWithBiometrics();
    expect(s.state()).toMatchObject({ phase: "locked", biometric: "on", notice: BIOMETRIC_LOCKOUT_NOTICE });
    expect(env.secrets.values.has(bioKey)).toBe(true);
    expect(await prefs()).toMatchObject({ enabled: true });
    await s.unlock(server.password);
    expect(s.state()).toMatchObject({ phase: "unlocked", biometric: "on", notice: null });
    await s.account()!.personal.idle();
  });

  it("master password required after 14 days", async () => {
    const server = await fakeServer();
    const t = Date.UTC(2026, 11, 1);
    let clock = t;
    const s = await enabledAndLocked(server, () => clock);
    expect(await prefs()).toMatchObject({ lastPasswordUnlockAt: t });
    clock = t + PASSWORD_EVERY_MS - 1;
    await s.unlockWithBiometrics();
    expect(s.state().phase).toBe("unlocked");
    await s.account()!.personal.idle();
    await s.lock();
    // A biometric unlock does not restart the 14 days.
    expect(await prefs()).toMatchObject({ lastPasswordUnlockAt: t });
    clock = t + PASSWORD_EVERY_MS;
    const s2 = newSession({ fetch: server.fetch, now: () => clock });
    await s2.ready;
    expect(s2.state().biometric).toBe("password_required");
    // The first session, whose state was computed before the deadline, refuses as well.
    const prompts = env.secrets.prompts.length;
    await expect(s.unlockWithBiometrics()).rejects.toMatchObject({ code: "password_required" });
    expect(s.state()).toMatchObject({ phase: "locked", biometric: "password_required" });
    expect(env.secrets.prompts.length).toBe(prompts);
    await s.unlock(server.password);
    expect(s.state().biometric).toBe("on");
    expect(await prefs()).toMatchObject({ enabled: true, lastPasswordUnlockAt: clock });
    await s.account()!.personal.idle();
    await s.lock();
    await s.unlockWithBiometrics();
    expect(s.state().phase).toBe("unlocked");
    await s.account()!.personal.idle();
  });

  it("setting the phone's clock back doesn't put the auto-lock off: it runs on the time since boot (security review 2026-12-23)", async () => {
    const server = await fakeServer();
    let clock = Date.UTC(2026, 11, 1);
    let up = 5_000_000;
    const s = newSession({ fetch: server.fetch, now: () => clock, uptime: () => up });
    await s.ready;
    await s.signIn("a@example.com", server.password);
    await s.setAutoLock(5);
    s.onAppState("background");
    // Ten minutes away, and the clock set back by about as much before the app comes to the front.
    up += 600_000;
    clock += 1_000;
    s.onAppState("active");
    await vi.waitFor(() => expect(s.state().phase).toBe("locked"));
  });

  it("clock moved back requires the master password", async () => {
    const server = await fakeServer();
    const t = Date.UTC(2026, 11, 1);
    let clock = t;
    const s = await enabledAndLocked(server, () => clock);
    clock = t - 1000;
    await expect(s.unlockWithBiometrics()).rejects.toMatchObject({ code: "password_required" });
    expect(s.state()).toMatchObject({ phase: "locked", biometric: "password_required" });
    const s2 = newSession({ fetch: server.fetch, now: () => clock });
    await s2.ready;
    expect(s2.state().biometric).toBe("password_required");
  });

  it("sign out, disable and session ended delete the biometric key", async () => {
    const server = await fakeServer();
    // Disable.
    const s = await signedIn(server);
    await s.enableBiometrics();
    await s.disableBiometrics();
    expect(s.state().biometric).toBe("off");
    expect(env.secrets.values.has(bioKey)).toBe(false);
    expect(await prefs()).toMatchObject({ enabled: false });
    // Sign out: the phone forgets the user, the one-time offer included.
    await s.enableBiometrics();
    await s.signOut();
    expect(s.state()).toMatchObject({ phase: "anon", biometric: "off", offerBiometrics: false });
    expect(env.secrets.values.has(bioKey)).toBe(false);
    expect(await prefs()).toEqual(DEFAULT_SETTINGS.biometric);
    // Session ended by the server.
    let armed = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (armed && (path === "/api/auth/refresh" || path === "/api/sync")) return unauthorized();
      return server.fetch(input, init);
    });
    const s2 = await signedIn(server, fetch);
    await s2.enableBiometrics();
    expect(env.secrets.values.has(bioKey)).toBe(true);
    armed = true;
    s2.syncNow();
    await vi.waitFor(() => expect(s2.state().phase).toBe("anon"));
    await vi.waitFor(() => expect(env.secrets.values.has(bioKey)).toBe(false));
    expect(s2.state()).toMatchObject({ biometric: "off", notice: SESSION_ENDED_NOTICE });
    expect(await prefs()).toMatchObject({ enabled: false });
  });

  it("a sign-in as another user from the lock screen removes the previous user's biometric key", async () => {
    const server = await fakeServer();
    const OTHER = "0190a000-0000-7000-8000-0000000000ff";
    let other = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await server.fetch(input, init);
      if (!other || pathOf(input) !== "/api/auth/login" || !res.ok) return res;
      const body = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...body, userId: OTHER }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const s = await signedIn(server, fetch);
    await s.enableBiometrics();
    await s.lock();
    other = true;
    server.state.keys = { publicKey: server.state.keys!.publicKey, privateKeyEnc: server.state.keys!.privateKeyEnc }; // the signing key vouches for the first user id
    await s.signIn(EMAIL, server.password, { olderKey: true });
    expect(s.state()).toMatchObject({ phase: "unlocked", userId: OTHER, biometric: "off" });
    expect(env.secrets.values.has(bioKey)).toBe(false);
    // The new user gets the one-time offer on their own sign-in.
    expect(await prefs()).toMatchObject({ enabled: false, offered: true });
    expect(s.state().offerBiometrics).toBe(true);
    await s.account()!.personal.idle();
  });

  it("a sign-in restarts the 14 days", async () => {
    const server = await fakeServer();
    const t = Date.UTC(2026, 11, 1);
    await signedIn(server, server.fetch, () => t);
    expect(await prefs()).toMatchObject({ lastPasswordUnlockAt: t });
  });
});

describe("MobileSession: vault data for the screens", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("keeps the vault choice, in the state and in the settings, and restores it", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    expect(s.state().vaultChoice).toBe("all");
    const heard = vi.fn();
    s.subscribe(heard);
    await s.setVaultChoice("personal");
    expect(s.state().vaultChoice).toBe("personal");
    expect(heard).toHaveBeenCalled();
    expect((await env.settings.get()).vaultChoice).toBe("personal");
    await s.account()!.personal.idle();

    const again = newSession({ fetch: server.fetch });
    await again.ready;
    expect(again.state().vaultChoice).toBe("personal");
  });

  it("keeps the appearance through a lock, a sign-out and a restart", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    expect(s.state().appearance).toBe("system");
    await s.setAppearance("dark");
    await s.lock();
    expect(s.state().appearance).toBe("dark");
    await s.signOut();
    expect(s.state()).toMatchObject({ phase: "anon", appearance: "dark" });

    const again = newSession({ fetch: server.fetch });
    await again.ready;
    expect(again.state()).toMatchObject({ phase: "anon", appearance: "dark" });
  });

  it("rows, folders, item, delete and the sync status come from the open account", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const account = s.account()!;
    const folderId = await account.personal.saveFolder(null, "Work", null);
    const id = await account.personal.saveItem(null, newItemPayload({ name: "Mail", username: "jan" }), folderId);
    expect(s.rows("all").map((r) => [r.id, r.vault, r.vaultName, r.folderId])).toEqual([[id, "personal", "My vault", folderId]]);
    expect(s.folders("all")).toEqual([{ id: folderId, name: "Work", parentId: null, vault: "personal" }]);
    expect(s.item("personal", id)?.payload.username).toBe("jan");
    expect(s.syncStatus().pending).toBeGreaterThan(0);

    const heard = vi.fn();
    const off = s.subscribeData(heard);
    await s.deleteItem("personal", id);
    expect(heard).toHaveBeenCalled();
    off();
    expect(s.rows("all")).toEqual([]);
    expect(s.item("personal", id)).toBeNull();
    await account.personal.idle();
    // The delete is synced soon after, not left queued for the loop.
    await vi.waitFor(() => expect(s.syncStatus().pending).toBe(0), { timeout: 5000 });
    await account.personal.idle();
  });

  it("resetTeamAnchor checks the master password first: a wrong one never reaches the account", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const account = s.account()!;
    vi.spyOn(account, "mismatchedTeams").mockReturnValue(["t9"]);
    const reset = vi.spyOn(account, "resetTeamAnchor").mockResolvedValue(undefined);
    await expect(s.resetTeamAnchor("t9", "not the password")).rejects.toBeInstanceOf(WrongPasswordError);
    expect(reset).not.toHaveBeenCalled();
    await s.resetTeamAnchor("t9", server.password);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledWith("t9");
  });

  it("checkTeamAgain needs no master password and reaches the account", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const account = s.account()!;
    vi.spyOn(account, "mismatchedTeamDetails").mockReturnValue([{ id: "t9", name: null, role: "member", memberCount: 1, canCheckAgain: true, heldKeyMismatch: true }]);
    const check = vi.spyOn(account, "checkTeamAgain").mockResolvedValue(undefined);
    await s.checkTeamAgain("t9");
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith("t9");
  });

  it("has no data while locked", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Mail" }), null);
    await s.lock();
    expect(s.rows("all")).toEqual([]);
    expect(s.teamsToConfirm()).toEqual([]);
    await expect(s.deleteItem("personal", "x")).rejects.toMatchObject({ code: "locked" });
  });

  it("totp gives the code and the seconds left by the session's clock", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, server.fetch, () => 59_000);
    const cfg = { secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", algorithm: "SHA1" as const, digits: 8 as const, period: 30 };
    expect(await s.totp(cfg)).toEqual({ code: "94287082", remaining: 1 });
    await s.account()!.personal.idle();
  });

  it("syncNow resolves when the sync is done", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.account()!.personal.saveItem(null, newItemPayload({ name: "Queued" }), null);
    await s.syncNow();
    expect(server.state.items.size).toBe(1);
    await s.account()!.personal.idle();
  });
});

describe("MobileSession: saving items", () => {
  const valuesOf = (name: string, over: Partial<ReturnType<typeof newItemDefaults>> = {}) => ({ ...newItemDefaults("all"), name, ...over });

  it("lists the vaults a new item can go into", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    expect(s.writableVaults()).toEqual([{ id: "personal", name: "My vault", kind: "mine" }]);
    await s.account()!.personal.idle();
  });

  it("saves a new item into the vault, and syncs it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const server = await fakeServer();
    const s = await signedIn(server);
    const id = await s.saveItem(valuesOf("Mail", { username: "jan", password: "pw", totp: "JBSWY3DPEHPK3PXP", urls: [{ url: "https://mail.example", match: "host" }] }));
    expect(s.rows("all")).toMatchObject([{ id, vault: "personal", payload: { name: "Mail", username: "jan", password: "pw", totp: { secret: "JBSWY3DPEHPK3PXP", digits: 6 }, urls: [{ url: "https://mail.example", match: "host" }] } }]);
    await vi.advanceTimersByTimeAsync(1500);
    vi.useRealTimers();
    await s.account()!.personal.idle();
    expect(server.state.items.size).toBe(1);
  });

  it("refuses a vault that is not there, and a locked vault", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await expect(s.saveItem(valuesOf("X", { vault: "nope" }))).rejects.toMatchObject({ code: "unknown_vault" });
    const id = await s.saveItem(valuesOf("Y"));
    const row = s.item("personal", id)!;
    await s.account()!.personal.deleteItem(id);
    await expect(s.saveItem(valuesOf("Y"), row)).rejects.toMatchObject({ code: "unknown_item" });
    await s.account()!.personal.idle();
    await s.lock();
    await expect(s.saveItem(valuesOf("X"))).rejects.toMatchObject({ code: "locked" });
  });

  it("an edit keeps the custom fields and the password history, and adds the old password to the history", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const id = await s.account()!.personal.saveItem(
      null,
      newItemPayload({ name: "Bank", password: "p1", fields: [{ name: "PIN", value: "1234", hidden: true }], passwordHistory: [{ password: "p0", changedAt: "2026-01-01T00:00:00.000Z" }] }),
      null,
    );
    const row = s.item("personal", id)!;
    await s.saveItem({ ...formFromRow(row), password: "p2" }, row);
    const after = s.item("personal", id)!.payload;
    expect(after.password).toBe("p2");
    expect(after.fields).toEqual([{ name: "PIN", value: "1234", hidden: true }]);
    expect(after.passwordHistory.map((h) => h.password)).toEqual(["p1", "p0"]);
    await s.account()!.personal.idle();
  });

  it("an edit carries the version it started from: a remote change in between becomes a conflict copy", async () => {
    const server = await fakeServer();
    const a = await signedIn(server);
    const dirB = join(dir, "b");
    const fsB = new NodeFs();
    const b = newSession({ fetch: server.fetch, env: { storage: new FileVaultStorage(fsB, join(dirB, "vault")), secrets: new FakeSecrets(), settings: new FileSettings(fsB, join(dirB, "settings.json")) } });
    await b.ready;
    await b.signIn(EMAIL, server.password);
    const id = await a.saveItem(valuesOf("Bank", { password: "base" }));
    await a.account()!.personal.sync();
    await b.account()!.personal.sync();
    // The form opens the item on A ...
    const row = a.item("personal", id)!;
    const form = { ...formFromRow(row), password: "draft-a" };
    // ... a remote edit from B lands and A pulls it ...
    const rowB = b.item("personal", id)!;
    await b.saveItem({ ...formFromRow(rowB), password: "from-b" }, rowB);
    await b.account()!.personal.sync();
    await a.account()!.personal.sync();
    // ... then the form saves.
    await a.saveItem(form, row);
    await a.account()!.personal.sync();
    await a.account()!.personal.sync();
    const rows = a.rows("all");
    expect(rows.find((r) => r.id === id)!.payload.password).toBe("from-b");
    const copies = rows.filter((r) => r.payload.fields.some((f) => f.name === CONFLICT_FIELD && f.value === id));
    expect(copies.map((c) => c.payload.password)).toEqual(["draft-a"]);
    await a.account()!.personal.idle();
    await b.account()!.personal.idle();
  });
});

describe("MobileSession: settings the screens read", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("gives the auto-lock choice (5 minutes by default) and the one set", async () => {
    const s = newSession();
    await s.ready;
    expect(await s.autoLockChoice()).toBe(5);
    await s.setAutoLock("never");
    expect(await s.autoLockChoice()).toBe("never");
  });

  it("remembers the generator options", async () => {
    const s = newSession();
    await s.ready;
    expect(await s.generatorSettings()).toEqual(DEFAULT_SETTINGS.generator);
    const next = { ...DEFAULT_SETTINGS.generator, mode: "passphrase" as const, passphrase: { words: 7, separator: ".", capitalize: true, includeNumber: true } };
    await s.saveGeneratorSettings(next);
    expect(await s.generatorSettings()).toEqual(next);
    expect((await env.settings.get()).generator).toEqual(next);
  });

  it("tells whether a strong biometric is available, false when asking fails", async () => {
    const s = newSession();
    await s.ready;
    expect(await s.biometricsAvailable()).toBe(true);
    env.secrets.available = false;
    expect(await s.biometricsAvailable()).toBe(false);
    env.secrets.biometricsAvailable = async () => {
      throw new Error("no keystore");
    };
    expect(await s.biometricsAvailable()).toBe(false);
  });
});

describe("MobileSession: feedback", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("sends a feedback thread with the mobile context and returns its id", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const id = await s.sendFeedback({
      type: "bug",
      title: "Crash",
      body: "It closes.",
      context: { client: "mobile", appVersion: "0.1.0", userAgent: "Android 36" },
    });
    const thread = server.state.feedback.threads[0]!;
    expect(id).toBe(thread.id);
    expect(thread).toMatchObject({ type: "bug", title: "Crash", context: { client: "mobile", appVersion: "0.1.0" } });
  });

  it("refuses while locked", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.lock();
    await expect(s.sendFeedback({ type: "feature", title: "t", body: "b" })).rejects.toMatchObject({ code: "locked" });
    expect(server.state.feedback.threads).toHaveLength(0);
  });

  it("reports a network failure as one", async () => {
    const server = await fakeServer();
    let offline = false;
    const s = await signedIn(server, (input, init) => (offline ? Promise.reject(new TypeError("Network request failed")) : server.fetch(input, init)));
    offline = true;
    await expect(s.sendFeedback({ type: "feature", title: "t", body: "b" })).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("MobileSession: team check", () => {
  it("lists teams waiting for a check only with signed lists on, and starts the check on the account", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const account = s.account()!;
    vi.spyOn(account, "teamsAwaitingCheck").mockReturnValue([{ id: "t9", trustState: "conflict" }]);
    Object.defineProperty(account, "signedRosters", { value: false });
    expect(s.teamsToCheck()).toEqual([]);
    Object.defineProperty(account, "signedRosters", { value: true });
    expect(s.teamsToCheck()).toEqual([{ id: "t9", name: "A team", trustState: "conflict", admin: "an admin of this team" }]);
    const session = { groups: [], ask: [0, 1], qr: "q", submit: vi.fn(), submitQr: vi.fn(), admin: { userId: "u", email: "" } };
    const start = vi.spyOn(account, "checkWithAdmin").mockResolvedValue(session as never);
    const check = await s.startTeamCheck("t9");
    expect(start).toHaveBeenCalledWith("t9");
    expect(check.adminLabel).toBe("an admin of this team");
    await account.personal.idle();
  });

  it("has nothing while locked", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await s.lock();
    expect(s.teamsToCheck()).toEqual([]);
    await expect(s.startTeamCheck("t9")).rejects.toMatchObject({ code: "locked" });
  });
});

describe("rotateSignKey", () => {
  it("is on unless switched off with 0 or false", () => {
    expect(rotateSignKeyFromEnv(undefined)).toBe(true);
    expect(rotateSignKeyFromEnv("")).toBe(true);
    expect(rotateSignKeyFromEnv("1")).toBe(true);
    expect(rotateSignKeyFromEnv("true")).toBe(true);
    expect(rotateSignKeyFromEnv("false")).toBe(false);
    expect(rotateSignKeyFromEnv("0")).toBe(false);
  });

  it("reaches the account the session opens, and is off when left out", async () => {
    const server = await fakeServer();
    for (const flag of [true, false, undefined]) {
      const s = new MobileSession({
        ...freshEnv(),
        deviceName: "Pixel 8",
        allowDevHttp: false,
        fetch: server.fetch,
        ...(flag === undefined ? {} : { rotateSignKey: flag }),
      });
      await s.ready;
      await s.signIn(EMAIL, server.password);
      expect(s.account()!.rotateSignKey).toBe(flag ?? false);
      await s.account()!.personal.idle();
    }
  });

  it("lists the teams waiting for an admin to check the new key, with names, only with signed lists on", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const account = s.account()!;
    vi.spyOn(account, "teamsAwaitingReconfirm").mockReturnValue(["t9"]);
    Object.defineProperty(account, "signedRosters", { value: false });
    expect(s.teamsAwaitingReconfirm()).toEqual([]);
    Object.defineProperty(account, "signedRosters", { value: true });
    expect(s.teamsAwaitingReconfirm()).toEqual([{ id: "t9", name: "A team" }]);
    await account.personal.idle();
  });
});
