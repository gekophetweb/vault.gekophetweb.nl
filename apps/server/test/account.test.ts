import { describe, expect, it, vi } from "vitest";
import {
  createAccount,
  createRecoveryMaterial,
  deriveRecoveryAuth,
  generateTotp,
  recoverAccount,
  rewrapForNewPassword,
  unlockAccount,
} from "@vault/core";
import { FAST, EMAIL, PASSWORD, bearer, loginBody, loginOk, refreshed, registerAndVerify, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { users } from "../src/db/schema.js";
import { AccountChanged, lockUnchanged } from "../src/account/account-key.js";
import { purgeLoginAttempts } from "../src/security/lockout.js";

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

  it("a copied access token stops working at once, and the device's refresh ends a copied refresh token", async () => {
    const { s, acct, authKey, session, auth } = await withAccount();
    const { accountKey } = await unlockAccount(PASSWORD, acct.registration.salt, FAST, acct.registration.wrappedAccountKey);
    const next = await rewrapForNewPassword(accountKey, NEW_PASSWORD, FAST);
    expect((await get(s, "/api/account", auth)).status).toBe(200);
    expect((await s.post("/api/account/password", { currentAuthKey: authKey, ...next }, auth)).status).toBe(204);
    // Whoever copied it from this device: refused, although the session itself lives on.
    expect((await get(s, "/api/account", auth)).status).toBe(401);
    // The device refreshes and goes on.
    const res = await refresh(s, session.refreshToken);
    expect(res.status).toBe(200);
    const mine = (await res.json()) as { accessToken: string; refreshToken: string };
    expect((await get(s, "/api/account", bearer(mine.accessToken))).status).toBe(200);
    // The copied refresh token gives nothing any more.
    expect((await refresh(s, session.refreshToken)).status).toBe(409);
    // A later refresh keeps working under the same generation.
    const again = (await (await refresh(s, mine.refreshToken)).json()) as { accessToken: string };
    expect((await get(s, "/api/account", bearer(again.accessToken))).status).toBe(200);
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
    await vi.waitFor(async () => expect(await db.sql`select 1 from audit_log where event = 'login_failed'`).toHaveLength(5));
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

  it("a challenge that opens the recovery material is audited and mailed to the owner; a wrong one is neither", async () => {
    const { s, acct } = await withAccount();
    const mails = s.mailer.sent.length;
    expect((await challenge(s, "d3JvbmcK")).status).toBe(401);
    expect(s.mailer.sent).toHaveLength(mails);
    expect((await challenge(s, await deriveRecoveryAuth(acct.secrets.recoveryKey))).status).toBe(200);
    await vi.waitFor(async () => expect(await db.sql`select 1 from audit_log where event = 'recovery_started'`).toHaveLength(1));
    expect(s.mailer.sent.at(-1)).toMatchObject({ to: EMAIL.toLowerCase(), subject: "Your recovery key was used" });
  });

  it("a session signed out meanwhile can't change credentials: lockUnchanged checks it under the user row lock", async () => {
    const { s, session } = await withAccount();
    const [row] = await db.orm.select().from(users);
    const [live] = await db.sql`select id from sessions where revoked_at is null`;
    const claims = { sessionId: String(live!.id) };
    void session;
    await expect(db.orm.transaction((tx) => lockUnchanged(tx, row!, claims.sessionId))).resolves.toBeUndefined();
    await db.sql`update sessions set revoked_at = now() where id = ${claims.sessionId}`;
    await expect(db.orm.transaction((tx) => lockUnchanged(tx, row!, claims.sessionId))).rejects.toBeInstanceOf(AccountChanged);
    void s;
  });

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
    const res = await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth, ...next, ...(await keep(acct)) });
    expect(res.status).toBe(204);

    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(401);
    expect((await s.post("/api/auth/login", loginBody(next.authKey))).status).toBe(200);
    expect((await refresh(s, session.refreshToken)).status).toBe(401);
    expect(await db.sql`select 1 from audit_log where event = 'password_changed'`).toHaveLength(1);
    // Logged and mailed as a recovery, also when the challenge step is skipped (seventh review).
    expect(await db.sql`select 1 from audit_log where event = 'recovery_completed'`).toHaveLength(1);
    expect(s.mailer.sent.map((m) => m.subject)).toContain("Your vault was recovered");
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
      ...(await keep(acct2)),
    });
    expect(rec.status).toBe(401);
  });

  it("recover with a wrong recoveryAuth -> 401 and the password is unchanged", async () => {
    const { s, acct, authKey } = await withAccount();
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    const res = await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth: WRONG, ...next, ...(await keep(acct)) });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_credentials");
    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(200);
  });

  it("is lockout-guarded: 5 bad challenges -> 423; a successful recover isn't one, and leaves the count as it was", async () => {
    const { s, acct } = await withAccount();
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    for (let i = 0; i < 4; i++) expect((await challenge(s, WRONG)).status).toBe(401);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    expect((await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth, ...next, ...(await keep(acct)) })).status).toBe(204);
    expect(await db.sql`select failed, locked_until from login_attempts`).toEqual([{ failed: 4, locked_until: null }]);
    expect((await challenge(s, WRONG)).status).toBe(401);
    expect((await challenge(s, recoveryAuth)).status).toBe(423);
  });

  it("recover with newRecovery replaces the recovery key in the same step: the old one stops working", async () => {
    const { s, acct } = await withAccount();
    const oldAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    const fresh = await createRecoveryMaterial(acct.secrets.accountKey);
    const { recoveryKey, ...newRecovery } = fresh;
    expect((await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth: oldAuth, ...next, newRecovery })).status).toBe(204);
    expect((await challenge(s, oldAuth)).status).toBe(401);
    const ch = await challenge(s, fresh.recoveryAuth);
    expect(ch.status).toBe(200);
    const { wrappedAccountKeyRecovery } = (await ch.json()) as { wrappedAccountKeyRecovery: string };
    expect(await recoverAccount(recoveryKey, wrappedAccountKeyRecovery)).toEqual(acct.secrets.accountKey);
    expect(await db.sql`select 1 from audit_log where event = 'recovery_key_changed'`).toHaveLength(1);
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

  it("both recover routes share a 10/hour per-IP limit", async () => {
    const s = setup(db);
    const ip = { "cf-connecting-ip": "203.0.113.9" };
    const call = () => s.post("/api/auth/recover/challenge", { email: EMAIL, recoveryAuth: WRONG }, ip);
    // different emails would avoid the lockout; same IP is what is limited
    for (let i = 0; i < 10; i++) {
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

describe("recovery key change", () => {
  it("needs the password; replaces the recovery key (the old one stops working), audits and mails the owner", async () => {
    const { s, acct, authKey, auth } = await withAccount();
    const fresh = await createRecoveryMaterial(acct.secrets.accountKey);
    const { recoveryKey, ...body } = fresh;
    const wrong = await s.post("/api/account/recovery-key", { ...body, currentAuthKey: WRONG }, auth);
    expect(wrong.status).toBe(401);
    expect((await s.post("/api/account/recovery-key", { ...body, currentAuthKey: authKey })).status).toBe(401);
    const res = await s.post("/api/account/recovery-key", { ...body, currentAuthKey: authKey }, auth);
    expect(res.status).toBe(204);
    const oldAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    expect((await s.post("/api/auth/recover/challenge", { email: EMAIL, recoveryAuth: oldAuth })).status).toBe(401);
    const ch = await s.post("/api/auth/recover/challenge", { email: EMAIL, recoveryAuth: fresh.recoveryAuth });
    expect(ch.status).toBe(200);
    const { wrappedAccountKeyRecovery } = (await ch.json()) as { wrappedAccountKeyRecovery: string };
    expect(await recoverAccount(recoveryKey, wrappedAccountKeyRecovery)).toEqual(acct.secrets.accountKey);
    expect(await db.sql`select 1 from audit_log where event = 'recovery_key_changed'`).toHaveLength(1);
    // The challenge just now mailed "Your recovery key was used"; the change mailed before it.
    expect(s.mailer.sent.at(-2)!.subject).toBe("Your recovery key was replaced");
    expect(s.mailer.sent.at(-1)!.subject).toBe("Your recovery key was used");
  });

  it("takes only a 32-byte base64url recovery auth", async () => {
    const { s, acct, authKey, auth } = await withAccount();
    const { recoveryKey: _k, ...body } = await createRecoveryMaterial(acct.secrets.accountKey);
    const res = await s.post("/api/account/recovery-key", { ...body, recoveryAuth: "short", currentAuthKey: authKey }, auth);
    expect(res.status).toBe(400);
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
    // The wrong try counts for a day, as for an address that never had an account.
    await purgeLoginAttempts(db, new Date(s.now.t + 25 * 3_600_000));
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

const codeAt = (secret: string, ms: number) => generateTotp({ secret, algorithm: "SHA1", digits: 6, period: 30 }, ms);

async function withTotp() {
  const a = await withAccount();
  const res = await a.s.post("/api/account/2fa/setup", { authKey: a.authKey }, a.auth);
  const { secret } = (await res.json()) as { secret: string };
  expect((await a.s.post("/api/account/2fa/enable", { code: await codeAt(secret, a.s.now.t) }, a.auth)).status).toBe(
    204,
  );
  a.s.now.t += 30_000; // the enable step is spent; the next code is a fresh step
  return { ...a, secret, auth: await refreshed(a.s, a.session.refreshToken) };
}
const code = (x: { secret: string; s: S }) => codeAt(x.secret, x.s.now.t);

/** A recovery's required new recovery key, here the same one again, so a test can recover more than once. */
async function keep(acct: { secrets: { recoveryKey: Parameters<typeof deriveRecoveryAuth>[0] }; registration: { wrappedAccountKeyRecovery: string } }) {
  return { newRecovery: { recoveryAuth: await deriveRecoveryAuth(acct.secrets.recoveryKey), wrappedAccountKeyRecovery: acct.registration.wrappedAccountKeyRecovery } };
}

describe("2FA accounts", () => {
  it("recover needs totpCode after recoveryAuth verifies: missing -> totp_required, wrong -> totp_invalid, right -> 204", async () => {
    const x = await withTotp();
    const { s, acct } = x;
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    expect((await s.post("/api/auth/recover/challenge", { email: EMAIL, recoveryAuth })).status).toBe(200);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    const body = { email: EMAIL, recoveryAuth, ...next, ...(await keep(acct)) };

    const none = await s.post("/api/auth/recover", body);
    expect(none.status).toBe(401);
    expect(((await none.json()) as { code: string }).code).toBe("totp_required");
    expect(await db.sql`select 1 from login_attempts`).toHaveLength(0); // not counted
    // wrong recoveryAuth never reaches the 2FA question
    const bad = await s.post("/api/auth/recover", { ...body, recoveryAuth: WRONG });
    expect(((await bad.json()) as { code: string }).code).toBe("invalid_credentials");

    const wrong = await s.post("/api/auth/recover", { ...body, totpCode: "000000" });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { code: string }).code).toBe("totp_invalid");

    const good = await code(x);
    expect((await s.post("/api/auth/recover", { ...body, totpCode: good })).status).toBe(204);
    // login afterwards still needs TOTP; the same code is a replay
    const login = await s.post("/api/auth/login", loginBody(next.authKey));
    expect(((await login.json()) as { code: string }).code).toBe("totp_required");
    s.now.t += 30_000;
    expect((await s.post("/api/auth/login", loginBody(next.authKey, EMAIL, await code(x)))).status).toBe(200);
  });

  it("the 2FA code after a right recovery key can't be guessed from many networks; the owner is mailed", async () => {
    const x = await withTotp();
    const { s, acct } = x;
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    const body = { email: EMAIL, recoveryAuth, ...next, ...(await keep(acct)) };
    const from = (i: number) => ({ "cf-connecting-ip": `198.51.100.${i}` });
    for (let i = 1; i <= 5; i++) expect((await s.post("/api/auth/recover", { ...body, totpCode: "000000" }, from(i))).status).toBe(401);
    expect(s.mailer.sent.filter((m) => m.subject === "Someone is trying to recover your vault")).toHaveLength(1);
    // Locked for every network now, the right code included ...
    expect((await s.post("/api/auth/recover", { ...body, totpCode: await code(x) }, from(6))).status).toBe(423);
    // ... but not for a sign-in, and someone without the recovery key can't keep it locked.
    expect((await s.post("/api/auth/recover", { ...body, recoveryAuth: WRONG, totpCode: "000000" }, from(7))).status).toBe(401);
    s.now.t += 61_000;
    expect((await s.post("/api/auth/recover", { ...body, totpCode: await code(x) }, from(8))).status).toBe(204);
  });

  it("a used recover code cannot be replayed", async () => {
    const x = await withTotp();
    const { s, acct } = x;
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    const body = { email: EMAIL, recoveryAuth, ...next, ...(await keep(acct)), totpCode: await code(x) };
    expect((await s.post("/api/auth/recover", body)).status).toBe(204);
    const again = await s.post("/api/auth/recover", body);
    expect(((await again.json()) as { code: string }).code).toBe("totp_invalid");
  });

  it("delete needs totpCode: missing -> totp_required, wrong -> totp_invalid, right -> 204", async () => {
    const x = await withTotp();
    const { s, authKey, auth } = x;
    const none = await del(s, "/api/account", { authKey }, auth);
    expect(((await none.json()) as { code: string }).code).toBe("totp_required");
    const wrong = await del(s, "/api/account", { authKey, totpCode: "000000" }, auth);
    expect(((await wrong.json()) as { code: string }).code).toBe("totp_invalid");
    expect(await db.sql`select 1 from users`).toHaveLength(1);
    expect((await del(s, "/api/account", { authKey, totpCode: await code(x) }, auth)).status).toBe(204);
    expect(await db.sql`select 1 from users`).toHaveLength(0);
  });

  it("password change needs totpCode: missing -> totp_required, wrong -> totp_invalid, right -> 204", async () => {
    const x = await withTotp();
    const { s, acct, authKey, auth } = x;
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    const body = { currentAuthKey: authKey, ...next };
    const none = await s.post("/api/account/password", body, auth);
    expect(none.status).toBe(401);
    expect(((await none.json()) as { code: string }).code).toBe("totp_required");
    const wrong = await s.post("/api/account/password", { ...body, totpCode: "000000" }, auth);
    expect(((await wrong.json()) as { code: string }).code).toBe("totp_invalid");
    // Nothing changed yet: the old password still logs in (with a code).
    expect(await db.sql`select 1 from audit_log where event = 'password_changed'`).toHaveLength(0);
    expect((await s.post("/api/account/password", { ...body, totpCode: await code(x) }, auth)).status).toBe(204);
    expect(await db.sql`select 1 from audit_log where event = 'password_changed'`).toHaveLength(1);
  });
});

describe("notifications and cleanup", () => {
  it("mails the owner on password change and on recovery, even if the mailer fails", async () => {
    const { s, acct, authKey, auth } = await withAccount();
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    const before = s.mailer.sent.length;
    expect((await s.post("/api/account/password", { currentAuthKey: authKey, ...next }, auth)).status).toBe(204);
    expect(s.mailer.sent).toHaveLength(before + 1);
    expect(s.mailer.sent.at(-1)!.to).toBe(EMAIL.toLowerCase());
    expect(s.mailer.sent.at(-1)!.subject).toMatch(/password was changed/i);

    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const n2 = await rewrapForNewPassword(acct.secrets.accountKey, "another one 12345", FAST);
    expect((await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth, ...n2, ...(await keep(acct)) })).status).toBe(204);
    expect(s.mailer.sent).toHaveLength(before + 2);
    expect(s.mailer.sent.at(-1)!.subject).toMatch(/vault was recovered/i);

    s.mailer.send = () => Promise.reject(new Error("smtp down"));
    const n3 = await rewrapForNewPassword(acct.secrets.accountKey, "third one 12345", FAST);
    expect((await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth, ...n3, ...(await keep(acct)) })).status).toBe(204);
  });

  it("a recovery without a new recovery key is refused: the one just used never keeps working by default (sixth review)", async () => {
    const { s, acct, authKey } = await withAccount();
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, NEW_PASSWORD, FAST);
    expect((await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth, ...next })).status).toBe(400);
    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(200);
  });

  it("delete leaves no folders, email tokens or audit rows behind", async () => {
    const { s, authKey, auth } = await withAccount();
    await db.sql`insert into folders (id, user_id, name_enc, revision) select '018f0000-0000-7000-8000-000000000002', id, 'n', 1 from users`;
    expect(await db.sql`select 1 from email_tokens`).not.toHaveLength(0);
    expect(await db.sql`select 1 from audit_log`).not.toHaveLength(0);
    expect((await del(s, "/api/account", { authKey }, auth)).status).toBe(204);
    for (const t of ["folders", "email_tokens", "audit_log", "items", "sessions"]) {
      expect(await db.sql.unsafe(`select 1 from ${t}`)).toHaveLength(0);
    }
  });
});

describe("export audit and account info", () => {
  it("POST /api/audit/export audits an export and answers 204", async () => {
    const { s, auth } = await withAccount();
    for (const kind of ["encrypted", "plain"]) {
      expect((await s.post("/api/audit/export", { kind }, auth)).status).toBe(204);
    }
    expect(await db.sql`select 1 from audit_log where event = 'export_encrypted'`).toHaveLength(1);
    expect(await db.sql`select 1 from audit_log where event = 'export_plain'`).toHaveLength(1);
  });

  it("POST /api/audit/export needs auth and a valid kind", async () => {
    const { s, auth } = await withAccount();
    expect((await s.post("/api/audit/export", { kind: "plain" })).status).toBe(401);
    expect((await s.post("/api/audit/export", { kind: "other" }, auth)).status).toBe(400);
    expect((await s.post("/api/audit/export", {}, auth)).status).toBe(400);
    expect(await db.sql`select 1 from audit_log where event like 'export%'`).toHaveLength(0);
  });

  it("GET /api/account reports the email and whether 2FA is on", async () => {
    const { s, auth } = await withAccount();
    expect((await get(s, "/api/account", {})).status).toBe(401);
    const res = await get(s, "/api/account", auth);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { email: string; twoFactorEnabled: boolean; createdAt: string };
    expect(body.email.toLowerCase()).toBe(EMAIL.toLowerCase());
    expect(body.twoFactorEnabled).toBe(false);
    expect(Number.isNaN(Date.parse(body.createdAt))).toBe(false);
  });
});
