import { describe, expect, it } from "vitest";
import { createAccount, createRecoveryMaterial, deriveRecoveryAuth, generateTotp, rewrapForNewPassword } from "@vault/core";
import { mailUnfinishedSignIns } from "../src/auth/unfinished-sign-in.js";
import { EMAIL, FAST, bearer, loginBody, loginOk, refreshed, registerAndVerify, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";

// Security review 2026-12-25, ninth round, finding 4: the right recovery key or master password without the two-factor code
// left a trace at sign-in only.
const { db } = withTestDb();
const THIEF = { "cf-connecting-ip": "203.0.113.9" };
const HOUR = 3_600_000;

async function world() {
  const s = setup(db);
  const { acct, authKey } = await registerAndVerify(s);
  const t = await loginOk(s, authKey);
  const { secret } = (await (await s.post("/api/account/2fa/setup", { authKey }, bearer(t.accessToken))).json()) as { secret: string };
  const code = await generateTotp({ secret, algorithm: "SHA1", digits: 6, period: 30 }, s.now.t);
  expect((await s.post("/api/account/2fa/enable", { code }, bearer(t.accessToken))).status).toBe(204);
  const auth = await refreshed(s, t.refreshToken);
  s.now.t += 60_000;
  const mailed = s.mailer.sent.length;
  await db.sql`delete from audit_log`;
  /** What the owner or the operator can see afterwards, also after the check for unfinished sign-ins. */
  const traces = async () => {
    await new Promise((r) => setTimeout(r, 200)); // auditUnawaited
    const log = (await db.sql`select event from audit_log`).map((r) => r.event as string);
    await db.sql`update audit_log set created_at = ${new Date(s.now.t).toISOString()}`;
    await mailUnfinishedSignIns(db, s.mailer, new Date(s.now.t + HOUR));
    return { log, mails: s.mailer.sent.slice(mailed).map((m) => m.subject) };
  };
  return { s, acct, authKey, auth, secret, traces };
}
const codeOf = async (r: Response) => ((await r.json()) as { code: string }).code;

describe("the right secret without the two-factor code", () => {
  it("control: at sign-in it is logged and mailed", async () => {
    const { s, authKey, traces } = await world();
    expect(await codeOf(await s.post("/api/auth/login", loginBody(authKey), THIEF))).toBe("totp_required");
    expect(await traces()).toEqual({ log: ["login_code_missing"], mails: ["Someone entered your master password"] });
  });

  it("the right RECOVERY KEY at /recover: logged and mailed, once a day", async () => {
    const { s, acct, traces } = await world();
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, "x".repeat(12), FAST);
    const { recoveryKey: _, ...newRecovery } = await createRecoveryMaterial(acct.secrets.accountKey);
    const body = { email: EMAIL, ...next, newRecovery };
    for (let i = 0; i < 8; i++) expect(await codeOf(await s.post("/api/auth/recover", { ...body, recoveryAuth }, THIEF))).toBe("totp_required");
    expect(await traces()).toEqual({ log: ["recovery_started"], mails: ["Your recovery key was used"] });
    // A wrong one is told apart, so the answer above says the key is right.
    expect(await codeOf(await s.post("/api/auth/recover", { ...body, recoveryAuth: "d3JvbmcK" }, THIEF))).toBe("invalid_credentials");
  });

  it("the right recovery key with four wrong codes: logged and mailed too", async () => {
    const { s, acct, traces } = await world();
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, "x".repeat(12), FAST);
    const { recoveryKey: _, ...newRecovery } = await createRecoveryMaterial(acct.secrets.accountKey);
    for (const totpCode of ["000000", "000001", "000002", "000003"]) {
      expect(await codeOf(await s.post("/api/auth/recover", { email: EMAIL, recoveryAuth, ...next, newRecovery, totpCode }, THIEF))).toBe("totp_invalid");
    }
    const t = await traces();
    expect(t.log.filter((e) => e !== "login_failed")).toEqual(["recovery_started"]);
    expect(t.mails).toEqual(["Your recovery key was used"]);
  });

  it("the right MASTER PASSWORD behind a (stolen) session: logged each time, mailed once", async () => {
    const { s, authKey, auth, traces } = await world();
    const next = (await createAccount("another master password", FAST)).registration;
    const change = { currentAuthKey: authKey, kdf: next.kdf, salt: next.salt, authKey: next.authKey, wrappedAccountKey: next.wrappedAccountKey };
    expect(await codeOf(await s.post("/api/account/password", change, { ...auth, ...THIEF }))).toBe("totp_required");
    expect(await codeOf(await s.post("/api/account/2fa/setup", { authKey }, { ...auth, ...THIEF }))).toBe("conflict");
    expect(await traces()).toEqual({ log: ["login_code_missing", "login_code_missing"], mails: ["Someone entered your master password"] });
  });

  it("the owner, asked for the code on a network they didn't sign in from and then giving it, isn't mailed", async () => {
    const { s, authKey, auth, secret, traces } = await world();
    const { recoveryKey: _, ...next } = await createRecoveryMaterial((await createAccount("anything at all", FAST)).secrets.accountKey);
    const body = { currentAuthKey: authKey, ...next };
    expect(await codeOf(await s.post("/api/account/recovery-key", body, { ...auth, ...THIEF }))).toBe("totp_required");
    const totpCode = await generateTotp({ secret, algorithm: "SHA1", digits: 6, period: 30 }, s.now.t);
    expect((await s.post("/api/account/recovery-key", { ...body, totpCode }, { ...auth, ...THIEF })).status).toBe(204);
    expect((await traces()).mails).toEqual(["Your recovery key was replaced"]);
  });
});
