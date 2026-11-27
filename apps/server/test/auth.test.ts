import { createHash } from "node:crypto";
import { decode } from "hono/jwt";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_KDF,
  createAccount,
  deriveLoginKeys,
  deriveRecoveryAuth,
  fromB64url,
  openAccountKey,
  unlockAccount,
  type KdfParams,
} from "@vault/core";
import { createApp } from "../src/app.js";
import { MemoryMailer } from "../src/mail/mailer.js";
import { testConfig } from "./helpers/config.js";
import { withTestDb } from "./helpers/db.js";

const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const PASSWORD = "correct horse battery staple";
const EMAIL = "Alice@Example.com";

const { db } = withTestDb();

function setup(now = { t: Date.parse("2026-01-01T00:00:00Z") }) {
  const mailer = new MemoryMailer();
  const config = testConfig({ kdfMin: { memoryKiB: 1024, iterations: 1 } });
  const app = createApp({ config, db, mailer, clock: () => new Date(now.t) });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { app, mailer, post, now };
}

async function makeAccount(email = EMAIL, password = PASSWORD, kdf: KdfParams = FAST) {
  const acct = await createAccount(password, kdf);
  const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
  return { acct, body: { email, ...acct.registration, recoveryAuth } };
}

const tokenFrom = (text: string): string => {
  const m = /verify\?token=([A-Za-z0-9_-]+)/.exec(text);
  if (!m) throw new Error("no token in mail");
  return m[1]!;
};

async function registerAndVerify(s: ReturnType<typeof setup>, email = EMAIL) {
  const made = await makeAccount(email);
  const reg = await s.post("/api/auth/register", made.body);
  expect(reg.status).toBe(201);
  const token = tokenFrom(s.mailer.sent.at(-1)!.text);
  expect((await s.post("/api/auth/verify-email", { token })).status).toBe(204);
  return { ...made, token };
}

const loginBody = (authKey: string, email = EMAIL) => ({
  email,
  authKey,
  deviceName: "test browser",
  deviceType: "web",
});

describe("auth: register, verify, prelogin, login", () => {
  it("full flow: login returns tokens and the wrapped key, which the password opens", async () => {
    const s = setup();
    const { acct } = await registerAndVerify(s);

    const pre = await s.post("/api/auth/prelogin", { email: EMAIL });
    expect(pre.status).toBe(200);
    const { kdf, salt } = (await pre.json()) as { kdf: KdfParams; salt: string };
    expect(kdf).toEqual(FAST);
    expect(salt).toBe(acct.registration.salt);

    const keys = await deriveLoginKeys(PASSWORD, salt, kdf);
    const res = await s.post("/api/auth/login", loginBody(keys.authKey));
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      accessToken: string;
      refreshToken: string;
      wrappedAccountKey: string;
      userId: string;
    };
    expect(out.wrappedAccountKey).toBe(acct.registration.wrappedAccountKey);
    expect(out.accessToken.length).toBeGreaterThan(20);
    expect(out.refreshToken.length).toBeGreaterThan(20);
    expect(await openAccountKey(keys.wrapKey, out.wrappedAccountKey)).toEqual(acct.secrets.accountKey);
    const un = await unlockAccount(PASSWORD, salt, kdf, out.wrappedAccountKey);
    expect(un.accountKey).toEqual(acct.secrets.accountKey);

    const { payload } = decode(out.accessToken);
    expect(payload.sub).toBe(out.userId);
    expect(typeof payload.sid).toBe("string");
    expect(payload.exp).toBe(Math.floor(s.now.t / 1000) + 15 * 60);
  });

  it("never stores the raw authKey, recoveryAuth or tokens", async () => {
    const s = setup();
    const { acct, body, token } = await registerAndVerify(s);
    const [user] = await db.sql`select * from users`;
    expect(user!.auth_hash).toMatch(/^\$argon2id\$/);
    expect(user!.recovery_auth_hash).toMatch(/^\$argon2id\$/);
    expect(user!.auth_hash).not.toContain(acct.registration.authKey);
    expect(user!.recovery_auth_hash).not.toContain(body.recoveryAuth);
    expect(user!.email).toBe("alice@example.com");
    const [et] = await db.sql`select * from email_tokens`;
    expect(et!.token_hash).toBe(createHash("sha256").update(fromB64url(token)).digest("hex"));
    expect(et!.token_hash).not.toBe(token);
    expect(et!.purpose).toBe("verify");

    const login = await s.post("/api/auth/login", loginBody(acct.registration.authKey));
    const { refreshToken } = (await login.json()) as { refreshToken: string };
    const [sess] = await db.sql`select * from sessions`;
    expect(sess!.refresh_token_hash).not.toBe(refreshToken);
    expect(sess!.refresh_token_hash).toBe(createHash("sha256").update(fromB64url(refreshToken)).digest("hex"));
  });

  it("wrong authKey -> 401 invalid_credentials and login_failed is audited", async () => {
    const s = setup();
    await registerAndVerify(s);
    const res = await s.post("/api/auth/login", loginBody("d3JvbmcK"), { "cf-connecting-ip": "203.0.113.9" });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_credentials");
    const rows = await db.sql`select * from audit_log where event = 'login_failed'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]!.ip_hash).not.toContain("203.0.113.9");
  });

  it("unknown email -> the same 401 invalid_credentials", async () => {
    const s = setup();
    const res = await s.post("/api/auth/login", loginBody("d3JvbmcK", "nobody@x.com"));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_credentials");
  });

  it("successful login is audited", async () => {
    const s = setup();
    const { acct } = await registerAndVerify(s);
    await s.post("/api/auth/login", loginBody(acct.registration.authKey));
    expect(await db.sql`select 1 from audit_log where event = 'login'`).toHaveLength(1);
  });

  it("prelogin for an unknown email is stable per email and differs between emails", async () => {
    const s = setup();
    const get = async (email: string) =>
      (await (await s.post("/api/auth/prelogin", { email })).json()) as { kdf: KdfParams; salt: string };
    const a1 = await get("nobody@x.com");
    const a2 = await get("Nobody@X.com");
    const b = await get("nobody2@x.com");
    expect(a1.kdf).toEqual(DEFAULT_KDF);
    expect(a1.salt).toBe(a2.salt);
    expect(a1.salt).not.toBe(b.salt);
    expect(fromB64url(a1.salt)).toHaveLength(16);
  });

  it("login before email verification -> 403 email_unverified", async () => {
    const s = setup();
    const { acct, body } = await makeAccount();
    await s.post("/api/auth/register", body);
    const res = await s.post("/api/auth/login", loginBody(acct.registration.authKey));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("email_unverified");
  });

  it("unverified account with a wrong password still gets invalid_credentials", async () => {
    const s = setup();
    const { body } = await makeAccount();
    await s.post("/api/auth/register", body);
    const res = await s.post("/api/auth/login", loginBody("d3JvbmcK"));
    expect(res.status).toBe(401);
  });

  it("duplicate registration returns 201, creates no second user and mails an 'already have an account' notice", async () => {
    const s = setup();
    await registerAndVerify(s);
    const again = await makeAccount();
    const res = await s.post("/api/auth/register", again.body);
    expect(res.status).toBe(201);
    expect(await db.sql`select 1 from users`).toHaveLength(1);
    const last = s.mailer.sent.at(-1)!;
    expect(last.to).toBe("alice@example.com");
    expect(last.text).toMatch(/already have an account/i);
    expect(last.text).not.toMatch(/verify\?token=/);
  });

  it("rejects KDF params below the configured minimum", async () => {
    const s = setup();
    const { body } = await makeAccount();
    const res = await s.post("/api/auth/register", { ...body, kdf: { ...FAST, memoryKiB: 512 } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("validation");
    expect(await db.sql`select 1 from users`).toHaveLength(0);
  });

  it("rejects malformed bodies and short salts with 400 validation", async () => {
    const s = setup();
    const { body } = await makeAccount();
    for (const bad of [{}, { ...body, email: "nope" }, { ...body, recoveryAuth: undefined }, { ...body, salt: "AAAA" }]) {
      const res = await s.post("/api/auth/register", bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("validation");
    }
    const res = await s.app.request("/api/auth/login", { method: "POST", body: "not json" });
    expect(res.status).toBe(400);
  });

  it("verification token is single-use, expires after 24h, and unknown tokens fail", async () => {
    const s = setup();
    const { token } = await registerAndVerify(s);
    expect((await s.post("/api/auth/verify-email", { token })).status).toBe(400);
    expect((await s.post("/api/auth/verify-email", { token: "bogus" })).status).toBe(400);

    const s2 = setup();
    const { body } = await makeAccount("bob@example.com");
    await s2.post("/api/auth/register", body);
    const t2 = tokenFrom(s2.mailer.sent.at(-1)!.text);
    s2.now.t += 24 * 3600 * 1000 + 1000;
    expect((await s2.post("/api/auth/verify-email", { token: t2 })).status).toBe(400);
  });
});

describe("auth: refresh, logout, requireAuth", () => {
  async function loggedIn(s = setup()) {
    const { acct } = await registerAndVerify(s);
    const res = await s.post("/api/auth/login", loginBody(acct.registration.authKey));
    const tokens = (await res.json()) as { accessToken: string; refreshToken: string };
    return { s, acct, ...tokens };
  }
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

  it("refresh rotates: the new pair works, the old refresh token does not", async () => {
    const { s, refreshToken } = await loggedIn();
    const r1 = await s.post("/api/auth/refresh", { refreshToken });
    expect(r1.status).toBe(200);
    const pair = (await r1.json()) as { accessToken: string; refreshToken: string };
    expect(pair.refreshToken).not.toBe(refreshToken);
    const r2 = await s.post("/api/auth/refresh", { refreshToken: pair.refreshToken });
    expect(r2.status).toBe(200);
    const old = await s.post("/api/auth/refresh", { refreshToken });
    expect(old.status).toBe(401);
  });

  it("reusing a rotated token revokes the session: the newest token and access token die too", async () => {
    const { s, accessToken, refreshToken } = await loggedIn();
    const pair = (await (await s.post("/api/auth/refresh", { refreshToken })).json()) as {
      accessToken: string;
      refreshToken: string;
    };
    expect((await s.post("/api/auth/refresh", { refreshToken })).status).toBe(401);
    expect((await s.post("/api/auth/refresh", { refreshToken: pair.refreshToken })).status).toBe(401);
    expect((await s.post("/api/auth/logout", {}, bearer(pair.accessToken))).status).toBe(401);
    expect((await s.post("/api/auth/logout", {}, bearer(accessToken))).status).toBe(401);
    const rows = await db.sql`select revoked_at from sessions`;
    expect(rows[0]!.revoked_at).not.toBeNull();
    expect(await db.sql`select 1 from audit_log where event = 'session_revoked'`).toHaveLength(1);
  });

  it("garbage refresh tokens -> 401; sessions expire 30 days after creation", async () => {
    const { s, refreshToken } = await loggedIn();
    expect((await s.post("/api/auth/refresh", { refreshToken: "nope" })).status).toBe(401);
    s.now.t += 30 * 24 * 3600 * 1000 + 1000;
    expect((await s.post("/api/auth/refresh", { refreshToken })).status).toBe(401);
  });

  it("logout revokes the session: refresh and access token stop working", async () => {
    const { s, accessToken, refreshToken } = await loggedIn();
    expect((await s.post("/api/auth/logout", {}, bearer(accessToken))).status).toBe(204);
    expect((await s.post("/api/auth/refresh", { refreshToken })).status).toBe(401);
    const again = await s.post("/api/auth/logout", {}, bearer(accessToken));
    expect(again.status).toBe(401);
    expect(((await again.json()) as { code: string }).code).toBe("unauthorized");
  });

  it("requireAuth rejects missing, malformed, tampered and expired tokens", async () => {
    const { s, accessToken } = await loggedIn();
    expect((await s.post("/api/auth/logout", {})).status).toBe(401);
    expect((await s.post("/api/auth/logout", {}, { authorization: "Bearer junk" })).status).toBe(401);
    expect((await s.post("/api/auth/logout", {}, bearer(accessToken + "x"))).status).toBe(401);
    s.now.t += 16 * 60 * 1000;
    const res = await s.post("/api/auth/logout", {}, bearer(accessToken));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("unauthorized");
  });
});
