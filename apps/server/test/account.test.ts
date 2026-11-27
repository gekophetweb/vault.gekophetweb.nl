import { describe, expect, it } from "vitest";
import { createAccount, deriveRecoveryAuth, recoverAccount, rewrapForNewPassword, unlockAccount } from "@vault/core";
import { FAST, EMAIL, PASSWORD, bearer, loginBody, loginOk, registerAndVerify, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();
const NEW_PASSWORD = "a brand new passphrase 42";
const WRONG = "d3JvbmcK";
type S = ReturnType<typeof setup>;

async function withAccount() {
  const s = setup(db, { rateLimits: { recover: { limit: 1000, windowMs: 3_600_000 } } });
  const reg = await registerAndVerify(s);
  const session = await loginOk(s, reg.authKey);
  return { s, ...reg, session, auth: bearer(session.accessToken) };
}
const del = (s: S, path: string, body?: unknown, h: Record<string, string> = {}) =>
  s.app.request(path, {
    method: "DELETE",
    headers: { "content-type": "application/json", ...h },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const get = (s: S, path: string, h: Record<string, string>) => s.app.request(path, { headers: h });
const refresh = (s: S, token: string) => s.post("/api/auth/refresh", { refreshToken: token });
const sid = (refreshToken: string) => refreshToken.split(".")[0]!;

describe("password change", () => {
  it("swaps the password, keeps the account key, revokes other sessions only", async () => {
    const { s, acct, authKey, session, auth } = await withAccount();
    const other = await loginOk(s, authKey);
    const before = await unlockAccount(PASSWORD, acct.registration.salt, FAST, acct.registration.wrappedAccountKey);
    const next = await rewrapForNewPassword(before.accountKey, NEW_PASSWORD, FAST);
    const res = await s.post("/api/account/password", { currentAuthKey: authKey, ...next }, auth);
    expect(res.status).toBe(204);

    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(401);
    const login = await s.post("/api/auth/login", loginBody(next.authKey));
    expect(login.status).toBe(200);
    const body = (await login.json()) as { salt: string; wrappedAccountKey: string };
    const after = await unlockAccount(NEW_PASSWORD, body.salt, FAST, body.wrappedAccountKey);
    expect(Buffer.from(after.accountKey)).toEqual(Buffer.from(before.accountKey));

    expect((await refresh(s, other.refreshToken)).status).toBe(401);
    expect((await refresh(s, session.refreshToken)).status).toBe(200);
    expect(await db.sql`select 1 from audit_log where event = 'password_changed'`).toHaveLength(1);
    const [u] = await db.sql`select wrapped_account_key_recovery as w from users`;
    expect(u!.w).toBe(acct.registration.wrappedAccountKeyRecovery);
  });

  it("wrong current key -> 401 and counted toward the lockout (5 -> 423)", async () => {
    const { s, acct, auth, authKey } = await withAccount();
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    for (let i = 0; i < 5; i++) {
      const r = await s.post("/api/account/password", { currentAuthKey: WRONG, ...next }, auth);
      expect(r.status).toBe(401);
    }
    const locked = await s.post("/api/account/password", { currentAuthKey: authKey, ...next }, auth);
    expect(locked.status).toBe(423);
    expect(await db.sql`select 1 from audit_log where event = 'login_failed'`).toHaveLength(5);
  });

  it("rejects weak kdf and bad salt with 400, requires auth", async () => {
    const { s, acct, auth, authKey } = await withAccount();
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    const weak = await s.post(
      "/api/account/password",
      { currentAuthKey: authKey, ...next, kdf: { ...FAST, memoryKiB: 8 } },
      auth,
    );
    expect(weak.status).toBe(400);
    const salt = await s.post("/api/account/password", { currentAuthKey: authKey, ...next, salt: "AAAA" }, auth);
    expect(salt.status).toBe(400);
    expect((await s.post("/api/account/password", { currentAuthKey: authKey, ...next })).status).toBe(401);
  });
});

describe("recovery", () => {
  const challenge = (s: S, recoveryAuth: string, email = EMAIL) =>
    s.post("/api/auth/recover/challenge", { email, recoveryAuth });

  it("two steps: challenge -> recoverAccount -> recover; new password works, all sessions revoked", async () => {
    const { s, acct, authKey, session } = await withAccount();
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const ch = await challenge(s, recoveryAuth);
    expect(ch.status).toBe(200);
    const { wrappedAccountKeyRecovery } = (await ch.json()) as {
      wrappedAccountKeyRecovery: string;
    };
    const key = await recoverAccount(acct.secrets.recoveryKey, wrappedAccountKeyRecovery);
    const next = await rewrapForNewPassword(key, NEW_PASSWORD, FAST);
    const res = await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth, ...next });
    expect(res.status).toBe(204);

    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(401);
    expect((await s.post("/api/auth/login", loginBody(next.authKey))).status).toBe(200);
    expect((await refresh(s, session.refreshToken)).status).toBe(401);
    expect(await db.sql`select 1 from audit_log where event = 'password_changed'`).toHaveLength(1);
  });

  it("wrong recovery key, unknown email and unverified account all give the same 401", async () => {
    const s = setup(db);
    const { acct } = await registerAndVerify(s);
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const bad = await challenge(s, WRONG);
    const unknown = await challenge(s, recoveryAuth, "nobody@example.com");
    expect(bad.status).toBe(401);
    expect(unknown.status).toBe(401);
    const badBody = (await bad.json()) as { code: string; message: string };
    expect(badBody.code).toBe("invalid_credentials");
    expect(await unknown.json()).toEqual(badBody);

    const acct2 = await createAccount(PASSWORD, FAST);
    const ra2 = await deriveRecoveryAuth(acct2.secrets.recoveryKey);
    await s.post("/api/auth/register", {
      email: "unv@example.com",
      ...acct2.registration,
      recoveryAuth: ra2,
    });
    const unv = await challenge(s, ra2, "unv@example.com");
    expect(unv.status).toBe(401);
    expect(await unv.json()).toEqual(badBody);
    const next = await rewrapForNewPassword(acct2.secrets.accountKey, NEW_PASSWORD, FAST);
    const rec = await s.post("/api/auth/recover", {
      email: "unv@example.com",
      recoveryAuth: ra2,
      ...next,
    });
    expect(rec.status).toBe(401);
  });

  it("recover with a wrong recoveryAuth -> 401 and the password is unchanged", async () => {
    const { s, acct, authKey } = await withAccount();
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    const res = await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth: WRONG, ...next });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_credentials");
    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(200);
  });

  it("is lockout-guarded: 5 bad challenges -> 423; a successful recover clears the lock row", async () => {
    const { s, acct } = await withAccount();
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    for (let i = 0; i < 4; i++) expect((await challenge(s, WRONG)).status).toBe(401);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    expect((await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth, ...next })).status).toBe(204);
    expect(await db.sql`select 1 from login_attempts`).toHaveLength(0);
    for (let i = 0; i < 5; i++) expect((await challenge(s, WRONG)).status).toBe(401);
    expect((await challenge(s, recoveryAuth)).status).toBe(423);
  });

  it("rejects a weak kdf with 400", async () => {
    const { s, acct } = await withAccount();
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    const weak = await s.post("/api/auth/recover", {
      email: EMAIL,
      recoveryAuth,
      ...next,
      kdf: { ...FAST, memoryKiB: 8 },
    });
    expect(weak.status).toBe(400);
  });

  it("both recover routes share a 5/hour per-IP limit", async () => {
    const s = setup(db);
    const ip = { "cf-connecting-ip": "203.0.113.9" };
    const call = () => s.post("/api/auth/recover/challenge", { email: EMAIL, recoveryAuth: WRONG }, ip);
    // different emails would avoid the lockout; same IP is what is limited
    for (let i = 0; i < 5; i++) {
      const r = await s.post("/api/auth/recover/challenge", { email: `u${i}@example.com`, recoveryAuth: WRONG }, ip);
      expect(r.status).toBe(401);
    }
    expect((await call()).status).toBe(429);
    const rec = await s.post(
      "/api/auth/recover",
      {
        email: EMAIL,
        recoveryAuth: WRONG,
        kdf: FAST,
        salt: "A".repeat(22),
        authKey: WRONG,
        wrappedAccountKey: "x",
      },
      ip,
    );
    expect(rec.status).toBe(429);
  });
});

describe("sessions", () => {
  it("lists active sessions and marks the current one", async () => {
    const { s, authKey, session, auth } = await withAccount();
    await loginOk(s, authKey);
    const res = await get(s, "/api/account/sessions", auth);
    expect(res.status).toBe(200);
    const { sessions } = (await res.json()) as {
      sessions: { id: string; current: boolean; deviceName: string; deviceType: string }[];
    };
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((x) => x.current)).toHaveLength(1);
    expect(sessions.find((x) => x.current)!.id).toBe(sid(session.refreshToken));
    expect(sessions[0]!.deviceName).toBe("test browser");
    expect((await get(s, "/api/account/sessions", {})).status).toBe(401);
  });

  it("revokes another session; unknown, foreign and malformed ids give 404; own session is allowed", async () => {
    const { s, authKey, auth, session } = await withAccount();
    const other = await loginOk(s, authKey);
    const otherId = sid(other.refreshToken);
    expect((await del(s, `/api/account/sessions/${otherId}`, undefined, auth)).status).toBe(204);
    expect((await refresh(s, other.refreshToken)).status).toBe(401);
    expect(await db.sql`select 1 from audit_log where event = 'session_revoked'`).toHaveLength(1);
    expect((await del(s, `/api/account/sessions/${otherId}`, undefined, auth)).status).toBe(404);
    expect((await del(s, "/api/account/sessions/not-a-uuid", undefined, auth)).status).toBe(404);
    const unknownId = "018f0000-0000-7000-8000-000000000000";
    expect((await del(s, `/api/account/sessions/${unknownId}`, undefined, auth)).status).toBe(404);

    const bobReg = await registerAndVerify(s, "bob@example.com");
    const bobLogin = await s.post("/api/auth/login", loginBody(bobReg.authKey, "bob@example.com"));
    const bob = (await bobLogin.json()) as { accessToken: string };
    const ownId = sid(session.refreshToken);
    expect((await del(s, `/api/account/sessions/${ownId}`, undefined, bearer(bob.accessToken))).status).toBe(404);
    expect((await refresh(s, session.refreshToken)).status).toBe(200);

    expect((await del(s, `/api/account/sessions/${ownId}`, undefined, auth)).status).toBe(204);
    expect((await get(s, "/api/account/sessions", auth)).status).toBe(401);
  });

  it("does not list expired sessions", async () => {
    const { s, authKey, auth } = await withAccount();
    const old = await loginOk(s, authKey);
    await db.sql`update sessions set created_at = ${new Date(s.now.t - 31 * 24 * 3600 * 1000).toISOString()}::timestamptz where id = ${sid(old.refreshToken)}`;
    const { sessions } = (await (await get(s, "/api/account/sessions", auth)).json()) as {
      sessions: unknown[];
    };
    expect(sessions).toHaveLength(1);
  });
});

describe("delete account", () => {
  it("needs the right authKey; then removes everything and sends a confirmation email", async () => {
    const { s, authKey, auth } = await withAccount();
    await db.sql`insert into items (id, user_id, wrapped_item_key, payload_enc, revision)
      select '018f0000-0000-7000-8000-000000000001', id, 'k', 'p', 1 from users`;
    expect(await db.sql`select 1 from items`).toHaveLength(1);
    const bad = await del(s, "/api/account", { authKey: WRONG }, auth);
    expect(bad.status).toBe(401);
    const mails = s.mailer.sent.length;

    const res = await del(s, "/api/account", { authKey }, auth);
    expect(res.status).toBe(204);
    expect(await db.sql`select 1 from users`).toHaveLength(0);
    expect(await db.sql`select 1 from sessions`).toHaveLength(0);
    expect(await db.sql`select 1 from items`).toHaveLength(0);
    expect(await db.sql`select 1 from login_attempts`).toHaveLength(0);
    expect(s.mailer.sent).toHaveLength(mails + 1);
    expect(s.mailer.sent.at(-1)!.to).toBe(EMAIL.toLowerCase());
    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(401);
    expect((await get(s, "/api/account/sessions", auth)).status).toBe(401);
  });

  it("is lockout-guarded and survives a failing mailer", async () => {
    const { s, authKey, auth } = await withAccount();
    for (let i = 0; i < 5; i++) expect((await del(s, "/api/account", { authKey: WRONG }, auth)).status).toBe(401);
    expect((await del(s, "/api/account", { authKey }, auth)).status).toBe(423);
    s.now.t += 61_000;
    s.mailer.send = () => Promise.reject(new Error("smtp down"));
    expect((await del(s, "/api/account", { authKey }, auth)).status).toBe(204);
    expect(await db.sql`select 1 from users`).toHaveLength(0);
  });
});
