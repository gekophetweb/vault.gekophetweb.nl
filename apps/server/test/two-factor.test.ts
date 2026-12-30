import { describe, expect, it } from "vitest";
import { createRecoveryMaterial, decrypt, deriveRecoveryAuth, fromB64url, fromUtf8, generateTotp, rewrapForNewPassword, utf8 } from "@vault/core";
import { EMAIL, FAST, bearer, loginBody, loginOk, refreshed, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();
const WRONG = "d3JvbmcK";

const codeAt = (secret: string, ms: number) =>
  generateTotp({ secret, algorithm: "SHA1", digits: 6, period: 30 }, ms);
const body = async (res: Response) => (await res.json()) as { code: string };

async function withAccount() {
  const s = setup(db);
  const { authKey } = await registerAndVerify(s);
  const { accessToken, refreshToken, userId } = await loginOk(s, authKey);
  const auth = bearer(accessToken);
  return { s, authKey, auth, refreshToken, userId };
}

async function enabled(s: Setup, auth: Record<string, string>, authKey: string) {
  const setupRes = await s.post("/api/account/2fa/setup", { authKey }, auth);
  expect(setupRes.status).toBe(200);
  const { secret, otpauthUri } = (await setupRes.json()) as { secret: string; otpauthUri: string };
  const en = await s.post("/api/account/2fa/enable", { code: await codeAt(secret, s.now.t) }, auth);
  expect(en.status).toBe(204);
  return { secret, otpauthUri };
}

describe("2fa setup and enable", () => {
  it("all three routes require auth", async () => {
    const s = setup(db);
    for (const p of ["setup", "enable", "disable"]) {
      expect((await s.post(`/api/account/2fa/${p}`, {})).status).toBe(401);
    }
  });

  it("setup returns a secret and otpauth URI and stores the secret encrypted as pending", async () => {
    const { s, auth, userId, authKey } = await withAccount();
    const res = await s.post("/api/account/2fa/setup", { authKey }, auth);
    expect(res.status).toBe(200);
    const { secret, otpauthUri } = (await res.json()) as { secret: string; otpauthUri: string };
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(otpauthUri).toContain(`secret=${secret}`);
    expect(otpauthUri).toContain("issuer=Vault");
    expect(otpauthUri).toContain(encodeURIComponent("alice@example.com"));
    const [row] = await db.sql`select totp_login_pending_enc, totp_login_secret_enc from users`;
    expect(row!.totp_login_secret_enc).toBeNull();
    expect(row!.totp_login_pending_enc).toMatch(/^v1\./);
    expect(row!.totp_login_pending_enc).not.toContain(secret);
    const plain = await decrypt(
      fromB64url(s.config.serverEncKey),
      row!.totp_login_pending_enc as string,
      utf8("login-totp:" + userId),
    );
    expect(fromUtf8(plain)).toBe(secret);
  });

  it("enable with a wrong code -> 401 totp_invalid and nothing changes; without setup -> 400", async () => {
    const { s, auth, authKey } = await withAccount();
    expect((await s.post("/api/account/2fa/enable", { code: "123456" }, auth)).status).toBe(400);
    await s.post("/api/account/2fa/setup", { authKey }, auth);
    const res = await s.post("/api/account/2fa/enable", { code: "000000" }, auth);
    expect(res.status).toBe(401);
    expect((await body(res)).code).toBe("totp_invalid");
    const [row] = await db.sql`select totp_login_secret_enc from users`;
    expect(row!.totp_login_secret_enc).toBeNull();
  });

  it("enable moves pending to the live secret, audits 2fa_enabled, and setup is then a conflict", async () => {
    const { s, auth, authKey, refreshToken } = await withAccount();
    await enabled(s, auth, authKey);
    const [row] = await db.sql`select * from users`;
    expect(row!.totp_login_secret_enc).toMatch(/^v1\./);
    expect(row!.totp_login_pending_enc).toBeNull();
    expect(Number(row!.totp_login_last_step)).toBe(Math.floor(s.now.t / 30_000));
    expect(await db.sql`select 1 from audit_log where event = '2fa_enabled'`).toHaveLength(1);
    expect((await s.post("/api/account/2fa/setup", { authKey }, await refreshed(s, refreshToken))).status).toBe(409);
  });
});

describe("login with 2FA", () => {
  it("without a code -> totp_required (not counted as a failure); with the code -> ok; replay -> totp_invalid", async () => {
    const { s, auth, authKey } = await withAccount();
    const { secret } = await enabled(s, auth, authKey);

    for (let i = 0; i < 6; i++) {
      const res = await s.post("/api/auth/login", loginBody(authKey));
      expect(res.status).toBe(401);
      expect((await body(res)).code).toBe("totp_required");
    }
    expect(await db.sql`select 1 from login_attempts`).toHaveLength(0);

    // The step used to enable is spent.
    const spent = await s.post("/api/auth/login", loginBody(authKey, EMAIL, await codeAt(secret, s.now.t)));
    expect(spent.status).toBe(401);
    expect((await body(spent)).code).toBe("totp_invalid");

    s.now.t += 30_000;
    const good = await codeAt(secret, s.now.t);
    await loginOk(s, authKey, good);
    // Only the wrong code from before still counts, for this network.
    expect((await db.sql`select failed from login_attempts`).map((r) => r.failed)).toEqual([1]);
    const again = await s.post("/api/auth/login", loginBody(authKey, EMAIL, good));
    expect(again.status).toBe(401);
    expect((await body(again)).code).toBe("totp_invalid");
  });

  it("accepts the previous step once and rejects it again; older-than-last steps never work", async () => {
    const { s, auth, authKey } = await withAccount();
    const { secret } = await enabled(s, auth, authKey);
    s.now.t += 60_000;
    const prev = await codeAt(secret, s.now.t - 30_000);
    await loginOk(s, authKey, prev);
    const again = await s.post("/api/auth/login", loginBody(authKey, EMAIL, prev));
    expect((await body(again)).code).toBe("totp_invalid");
    // The current step is still fresh, so it works; then the previous one is behind the stored step.
    await loginOk(s, authKey, await codeAt(secret, s.now.t));
    const old = await s.post("/api/auth/login", loginBody(authKey, EMAIL, prev));
    expect((await body(old)).code).toBe("totp_invalid");
  });

  it("accepts the next step (clock skew) and rejects steps two or more away", async () => {
    const { s, auth, authKey } = await withAccount();
    const { secret } = await enabled(s, auth, authKey);
    s.now.t += 60_000;
    const far = await s.post("/api/auth/login", loginBody(authKey, EMAIL, await codeAt(secret, s.now.t + 60_000)));
    expect((await body(far)).code).toBe("totp_invalid");
    const tooOld = await s.post("/api/auth/login", loginBody(authKey, EMAIL, await codeAt(secret, s.now.t - 60_000)));
    expect((await body(tooOld)).code).toBe("totp_invalid");
    await loginOk(s, authKey, await codeAt(secret, s.now.t + 30_000));
  });

  it("a wrong code counts as a failed login and eventually locks; wrong password never reveals 2FA", async () => {
    const { s, auth, authKey } = await withAccount();
    await enabled(s, auth, authKey);
    const wrongPw = await s.post("/api/auth/login", loginBody(WRONG));
    expect((await body(wrongPw)).code).toBe("invalid_credentials");
    s.now.t += 61_000;
    await db.sql`delete from login_attempts`;
    for (let i = 0; i < 5; i++) {
      const res = await s.post("/api/auth/login", loginBody(authKey, EMAIL, "000000"));
      expect((await body(res)).code).toBe("totp_invalid");
    }
    const locked = await s.post("/api/auth/login", loginBody(authKey, EMAIL, "000000"));
    expect(locked.status).toBe(423);
  });

  it("garbage code formats are totp_invalid, not errors", async () => {
    const { s, auth, authKey } = await withAccount();
    await enabled(s, auth, authKey);
    for (const c of ["", "abc", "1234567890123456", "12 34"]) {
      const res = await s.post("/api/auth/login", loginBody(authKey, EMAIL, c));
      expect(res.status).toBe(401);
    }
  });
});

describe("2fa disable", () => {
  it("needs the authKey and a fresh code, then clears everything and audits", async () => {
    const { s, auth: first, authKey, refreshToken } = await withAccount();
    const { secret } = await enabled(s, first, authKey);
    const auth = await refreshed(s, refreshToken);
    s.now.t += 30_000;
    const codeNow = await codeAt(secret, s.now.t);

    const badKey = await s.post("/api/account/2fa/disable", { authKey: WRONG, code: codeNow }, auth);
    expect(badKey.status).toBe(401);
    expect((await body(badKey)).code).toBe("invalid_credentials");
    const badCode = await s.post("/api/account/2fa/disable", { authKey, code: "000000" }, auth);
    expect((await body(badCode)).code).toBe("totp_invalid");

    expect((await s.post("/api/account/2fa/disable", { authKey, code: codeNow }, auth)).status).toBe(204);
    const [row] = await db.sql`select * from users`;
    expect(row!.totp_login_secret_enc).toBeNull();
    expect(row!.totp_login_pending_enc).toBeNull();
    expect(row!.totp_login_last_step).toBeNull();
    expect(await db.sql`select 1 from audit_log where event = '2fa_disabled'`).toHaveLength(1);
    await loginOk(s, authKey);
  });

  it("when 2FA is not enabled -> 400", async () => {
    const { s, auth, authKey } = await withAccount();
    const res = await s.post("/api/account/2fa/disable", { authKey, code: "123456" }, auth);
    expect(res.status).toBe(400);
  });
});

describe("2fa toggling signs out other sessions", () => {
  const refresh = (s: Setup, token: string) => s.post("/api/auth/refresh", { refreshToken: token });

  it("enable revokes every other session and keeps the current one", async () => {
    const { s, authKey } = await withAccount();
    const current = await loginOk(s, authKey);
    const other = await loginOk(s, authKey);
    await enabled(s, bearer(current.accessToken), authKey);
    expect((await refresh(s, other.refreshToken)).status).toBe(401);
    // Its access token ended (whoever copied it is out); the device refreshes and goes on.
    expect((await s.app.request("/api/account", { headers: bearer(current.accessToken) })).status).toBe(401);
    expect((await refresh(s, current.refreshToken)).status).toBe(200);
  });

  it("disable revokes every other session and keeps the current one", async () => {
    const { s, auth, authKey } = await withAccount();
    const { secret } = await enabled(s, auth, authKey);
    s.now.t += 30_000;
    const current = await loginOk(s, authKey, await codeAt(secret, s.now.t));
    s.now.t += 30_000;
    const other = await loginOk(s, authKey, await codeAt(secret, s.now.t));
    s.now.t += 30_000;
    const code = await codeAt(secret, s.now.t);
    const res = await s.post("/api/account/2fa/disable", { authKey, code }, bearer(current.accessToken));
    expect(res.status).toBe(204);
    expect((await refresh(s, other.refreshToken)).status).toBe(401);
    // Its access token ended (whoever copied it is out); the device refreshes and goes on.
    expect((await s.app.request("/api/account", { headers: bearer(current.accessToken) })).status).toBe(401);
    expect((await refresh(s, current.refreshToken)).status).toBe(200);
  });
});

describe("account info", () => {
  it("GET /api/account shows twoFactorEnabled once 2FA is confirmed, not while pending", async () => {
    const { s, auth, authKey, refreshToken } = await withAccount();
    const info = async (h = auth) => (await (await s.app.request("/api/account", { headers: h })).json()) as { twoFactorEnabled: boolean };
    await s.post("/api/account/2fa/setup", { authKey }, auth);
    expect((await info()).twoFactorEnabled).toBe(false);
    await enabled(s, auth, authKey);
    expect((await info(await refreshed(s, refreshToken))).twoFactorEnabled).toBe(true);
  });
});

describe("a 2FA setup that was started but not confirmed", () => {
  const pendingOf = async () => (await db.sql`select totp_login_pending_enc from users`)[0]!.totp_login_pending_enc as string | null;

  /** An account on which someone who knew the password started a setup, and kept its secret. */
  async function started() {
    const s = setup(db);
    const { acct, authKey } = await registerAndVerify(s);
    const session = await loginOk(s, authKey);
    const auth = bearer(session.accessToken);
    const res = await s.post("/api/account/2fa/setup", { authKey }, auth);
    expect(res.status).toBe(200);
    const { secret } = (await res.json()) as { secret: string };
    expect(await pendingOf()).not.toBeNull();
    const next = await rewrapForNewPassword(acct.secrets.accountKey, "another long password", FAST);
    return { s, acct, authKey, auth, refreshToken: session.refreshToken, secret, next };
  }

  it("can't be confirmed any more after a password change", async () => {
    const { s, authKey, auth, refreshToken, secret, next } = await started();
    expect((await s.post("/api/account/password", { currentAuthKey: authKey, ...next }, auth)).status).toBe(204);
    expect((await s.post("/api/account/2fa/enable", { code: await codeAt(secret, s.now.t) }, await refreshed(s, refreshToken))).status).toBe(400);
    expect(await pendingOf()).toBeNull();
  });

  it("can't be confirmed any more after a recovery", async () => {
    const { s, acct, secret, next } = await started();
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const { recoveryKey: _shown, ...newRecovery } = await createRecoveryMaterial(acct.secrets.accountKey);
    expect((await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth, ...next, newRecovery })).status).toBe(204);
    const auth = bearer((await loginOk(s, next.authKey)).accessToken);
    expect((await s.post("/api/account/2fa/enable", { code: await codeAt(secret, s.now.t) }, auth)).status).toBe(400);
  });

  it("isn't stored when the password changed while it was being started", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s);
    const auth = bearer((await loginOk(s, authKey)).accessToken);
    let release!: () => void;
    let isLocked!: () => void;
    const locked = new Promise<void>((r) => (isLocked = r));
    const change = db.sql.begin(async (sql) => {
      await sql`select 1 from users for no key update`;
      isLocked();
      await new Promise<void>((r) => (release = r));
      await sql`update users set auth_hash = 'changed'`;
    });
    await locked;
    const starting = s.post("/api/account/2fa/setup", { authKey }, auth);
    await new Promise((r) => setTimeout(r, 500));
    release();
    await change;
    expect((await starting).status).toBe(409);
    expect(await pendingOf()).toBeNull();
  });
});
