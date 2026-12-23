import { describe, expect, it, vi } from "vitest";
import { generateTotp } from "@vault/core";
import { EMAIL, bearer, loginBody, loginOk, refreshed, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();
const WRONG = "d3JvbmcK";

const codeAt = (secret: string, ms: number) =>
  generateTotp({ secret, algorithm: "SHA1", digits: 6, period: 30 }, ms);
const body = async (res: Response) => (await res.json()) as { code: string };

async function withAccount() {
  const s = setup(db);
  const { authKey } = await registerAndVerify(s);
  const { accessToken, refreshToken } = await loginOk(s, authKey);
  return { s, authKey, auth: bearer(accessToken), refreshToken };
}

async function enabled(s: Setup, auth: Record<string, string>, authKey: string) {
  const res = await s.post("/api/account/2fa/setup", { authKey }, auth);
  const { secret } = (await res.json()) as { secret: string };
  const en = await s.post("/api/account/2fa/enable", { code: await codeAt(secret, s.now.t) }, auth);
  expect(en.status).toBe(204);
  return { secret };
}

describe("sign-in 2FA codes are counted per account (fifth review)", () => {
  it("wrong codes from many networks lock sign-in with a code for the account, and the owner is told once", async () => {
    const { s, auth, authKey } = await withAccount();
    const { secret } = await enabled(s, auth, authKey);
    s.now.t += 30_000;
    const from = (i: number) => ({ "cf-connecting-ip": `198.51.${i}.7` });
    for (let i = 0; i < 5; i++) {
      const res = await s.post("/api/auth/login", loginBody(authKey, EMAIL, "000000"), from(i));
      expect((await body(res)).code).toBe("totp_invalid");
    }
    const mails = s.mailer.sent.filter((m) => m.subject === "Someone is trying to sign in to your vault");
    expect(mails).toHaveLength(1);
    const locked = await s.post("/api/auth/login", loginBody(authKey, EMAIL, await codeAt(secret, s.now.t)), from(9));
    expect(locked.status).toBe(423);
    // A wrong code after each lock ends locks again, but tells the owner nothing new (eighth review).
    for (let i = 0; i < 3; i++) {
      s.now.t += 3_600_000;
      expect((await body(await s.post("/api/auth/login", loginBody(authKey, EMAIL, "000000"), from(20 + i)))).code).toBe("totp_invalid");
    }
    expect(s.mailer.sent.filter((m) => m.subject === "Someone is trying to sign in to your vault")).toHaveLength(1);
    s.now.t += 3_600_000;
    const ok = await s.post("/api/auth/login", loginBody(authKey, EMAIL, await codeAt(secret, s.now.t)), from(10));
    expect(ok.status).toBe(200);
  });
});

/** A new session after a long wait (the old access token has expired), with this step's code; returns its headers. */
async function signIn(s: Setup, authKey: string, secret: string) {
  const r = await s.post("/api/auth/login", loginBody(authKey, EMAIL, await codeAt(secret, s.now.t)));
  expect(r.status).toBe(200);
  return bearer(((await r.json()) as { accessToken: string }).accessToken);
}

describe("2FA codes on account changes are counted per account (sixth review)", () => {
  it("wrong codes from many networks with a signed-in session lock account changes, and the owner is told once", async () => {
    const { s, auth: first, authKey, refreshToken } = await withAccount();
    const { secret } = await enabled(s, first, authKey);
    const auth = await refreshed(s, refreshToken);
    s.now.t += 30_000;
    const from = (i: number) => ({ ...auth, "cf-connecting-ip": `198.51.${i}.7` });
    for (let i = 0; i < 5; i++) {
      const res = await s.post("/api/account/2fa/disable", { authKey, code: "000000" }, from(i));
      expect((await body(res)).code).toBe("totp_invalid");
    }
    expect(s.mailer.sent.filter((m) => m.subject === "Someone is trying to change your vault account")).toHaveLength(1);
    const locked = await s.post("/api/account/2fa/disable", { authKey, code: await codeAt(secret, s.now.t) }, from(9));
    expect(locked.status).toBe(423);
    s.now.t += 3_600_000;
    const again = await signIn(s, authKey, secret);
    const ok = await s.post("/api/account/2fa/disable", { authKey, code: await codeAt(secret, s.now.t + 30_000) }, again);
    expect(ok.status).toBe(204);
  });
});

describe("seventh review", () => {
  it("setting up, turning on and turning off 2FA each mail the owner", async () => {
    const { s, auth: first, authKey, refreshToken } = await withAccount();
    const { secret } = await enabled(s, first, authKey);
    const auth = await refreshed(s, refreshToken);
    const subjects = () => s.mailer.sent.map((m) => m.subject);
    expect(subjects()).toContain("Two-step verification is being set up");
    expect(subjects()).toContain("Two-step verification was turned on");
    s.now.t += 30_000;
    const off = await s.post("/api/account/2fa/disable", { authKey, code: await codeAt(secret, s.now.t) }, auth);
    expect(off.status).toBe(204);
    expect(subjects()).toContain("Two-step verification was turned off");
  });

  it("the owner's correct code doesn't undo a lock someone else's guesses reached; below it, it starts the count over", async () => {
    const { s, auth, authKey } = await withAccount();
    const { secret } = await enabled(s, auth, authKey);
    s.now.t += 30_000;
    const from = (i: number) => ({ "cf-connecting-ip": `198.51.${i}.7` });
    for (let i = 0; i < 5; i++) await s.post("/api/auth/login", loginBody(authKey, EMAIL, "000000"), from(i));
    // The lock runs out; the owner signs in with the right code.
    s.now.t += 3_600_000;
    expect((await s.post("/api/auth/login", loginBody(authKey, EMAIL, await codeAt(secret, s.now.t)), from(20))).status).toBe(200);
    // One more wrong guess locks again at once: the count wasn't started over.
    s.now.t += 30_000;
    await s.post("/api/auth/login", loginBody(authKey, EMAIL, "000000"), from(21));
    expect((await s.post("/api/auth/login", loginBody(authKey, EMAIL, await codeAt(secret, s.now.t)), from(22))).status).toBe(423);
  });
});

describe("2fa routes are lockout-guarded", () => {
  it("5 wrong disable codes -> the 6th disable attempt is 423, and the lock also blocks login", async () => {
    const { s, auth: first, authKey, refreshToken } = await withAccount();
    const { secret } = await enabled(s, first, authKey);
    const auth = await refreshed(s, refreshToken);
    s.now.t += 30_000;
    for (let i = 0; i < 5; i++) {
      const res = await s.post("/api/account/2fa/disable", { authKey, code: "000000" }, auth);
      expect((await body(res)).code).toBe("totp_invalid");
    }
    const good = await codeAt(secret, s.now.t);
    const locked = await s.post("/api/account/2fa/disable", { authKey, code: good }, auth);
    expect(locked.status).toBe(423);
    expect(locked.headers.get("retry-after")).toBe("60");
    await vi.waitFor(async () => expect(await db.sql`select 1 from audit_log where event = 'login_failed'`).toHaveLength(5));
    const login = await s.post("/api/auth/login", loginBody(authKey, EMAIL, good));
    expect(login.status).toBe(423);
    // The per-account 2FA lock outlasts the per-network one.
    s.now.t += 3_600_000;
    const again = await signIn(s, authKey, secret);
    const ok = await s.post("/api/account/2fa/disable", { authKey, code: await codeAt(secret, s.now.t + 30_000) }, again);
    expect(ok.status).toBe(204);
  });

  it("5 wrong enable codes lock the account", async () => {
    const { s, auth, authKey } = await withAccount();
    await s.post("/api/account/2fa/setup", { authKey }, auth);
    for (let i = 0; i < 5; i++) {
      expect((await s.post("/api/account/2fa/enable", { code: "000000" }, auth)).status).toBe(401);
    }
    expect((await s.post("/api/account/2fa/enable", { code: "000000" }, auth)).status).toBe(423);
    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(423);
  });

  it("setup needs the authKey: wrong key -> 401 (counted), 5 wrong -> 423; missing key -> 400", async () => {
    const { s, auth, authKey } = await withAccount();
    expect((await s.post("/api/account/2fa/setup", {}, auth)).status).toBe(400);
    for (let i = 0; i < 5; i++) {
      const res = await s.post("/api/account/2fa/setup", { authKey: WRONG }, auth);
      expect(res.status).toBe(401);
      expect((await body(res)).code).toBe("invalid_credentials");
    }
    expect((await s.post("/api/account/2fa/setup", { authKey }, auth)).status).toBe(423);
    const [row] = await db.sql`select totp_login_pending_enc from users`;
    expect(row!.totp_login_pending_enc).toBeNull();
  });

  it("successful use does not accumulate failures", async () => {
    const { s, auth, authKey } = await withAccount();
    for (let i = 0; i < 7; i++) {
      expect((await s.post("/api/account/2fa/setup", { authKey }, auth)).status).toBe(200);
    }
    expect(await db.sql`select 1 from login_attempts`).toHaveLength(0);
  });

  it("a deleted account cannot use the routes", async () => {
    const { s, auth, authKey } = await withAccount();
    await db.sql`update users set deleted_at = now()`;
    expect((await s.post("/api/account/2fa/setup", { authKey }, auth)).status).toBe(401);
  });
});

describe("login concurrency", () => {
  it("two logins with the same TOTP code at once: exactly one succeeds", async () => {
    const { s, auth, authKey } = await withAccount();
    const { secret } = await enabled(s, auth, authKey);
    s.now.t += 30_000;
    const c = await codeAt(secret, s.now.t);
    const rs = await Promise.all([
      s.post("/api/auth/login", loginBody(authKey, EMAIL, c)),
      s.post("/api/auth/login", loginBody(authKey, EMAIL, c)),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 401]);
  });
});
