import { describe, expect, it } from "vitest";
import { createAccount, generateTotp } from "@vault/core";
import { mailUnfinishedSignIns } from "../src/auth/unfinished-sign-in.js";
import { purgeSessions } from "../src/maintenance.js";
import { FAST, bearer, loginBody, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security review 2026-12-25, ninth round, finding 3: only the networks of sessions still in the table were marked when the
// owner acted, and maintenance drops those long before a network stops being a known one.
const { db } = withTestDb();
const OWNER = "owner@example.com";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const HOME = "198.51.100.1";
const THIEF = "203.0.113.9";
const net = (ip: string) => ({ "cf-connecting-ip": ip });
const mails = (s: Setup, subject: string) => s.mailer.sent.filter((m) => m.subject === subject).length;
const NEWS = "New sign-in to your vault";
const UNFINISHED = "Someone entered your master password";

const signIn = async (s: Setup, authKey: string, ip: string, code?: string) => {
  s.now.t += 60_000;
  const res = await s.post("/api/auth/login", loginBody(authKey, OWNER, code), net(ip));
  expect(res.status).toBe(200);
  const t = (await res.json()) as { accessToken: string };
  return { ...bearer(t.accessToken), ...net(ip) };
};
const changePassword = async (s: Setup, authKey: string, auth: Record<string, string>) => {
  const next = (await createAccount("another master password", FAST)).registration;
  const body = { currentAuthKey: authKey, kdf: next.kdf, salt: next.salt, authKey: next.authKey, wrappedAccountKey: next.wrappedAccountKey };
  expect((await s.post("/api/account/password", body, auth)).status).toBe(204);
  return next.authKey;
};
const enable2fa = async (s: Setup, authKey: string, auth: Record<string, string>) => {
  const { secret } = (await (await s.post("/api/account/2fa/setup", { authKey }, auth)).json()) as { secret: string };
  const code = () => generateTotp({ secret, algorithm: "SHA1", digits: 6, period: 30 }, s.now.t);
  expect((await s.post("/api/account/2fa/enable", { code: await code() }, auth)).status).toBe(204);
  return code;
};

describe("the thief's network after the owner acted", () => {
  /** The thief signs in once and signs out at once; `wait` later the owner acts. Daily maintenance ran in between. */
  const thiefWasHere = async (wait: number, signOut: boolean) => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s, OWNER);
    await signIn(s, authKey, HOME);
    const thief = await signIn(s, authKey, THIEF);
    expect(mails(s, NEWS)).toBe(1);
    if (signOut) expect((await call(s, "POST", "/api/auth/logout", thief)).status).toBe(204);
    s.now.t += wait;
    await purgeSessions(db, new Date(s.now.t));
    const owner = await signIn(s, authKey, HOME);
    return { s, authKey, owner };
  };

  it("the owner acts within the day, and the thief's next sign-in is mailed", async () => {
    const { s, authKey, owner } = await thiefWasHere(20 * HOUR, true);
    await signIn(s, await changePassword(s, authKey, owner), THIEF);
    expect(mails(s, NEWS)).toBe(2);
  });

  it("signed out by itself, password changed two days later: the thief's next sign-in is mailed", async () => {
    const { s, authKey, owner } = await thiefWasHere(2 * DAY, true);
    await signIn(s, await changePassword(s, authKey, owner), THIEF);
    expect(mails(s, NEWS)).toBe(2);
  });

  it("session run out after 30 days, password changed on day 35: mailed too, and the owner's own network isn't", async () => {
    const { s, authKey, owner } = await thiefWasHere(35 * DAY, false);
    const next = await changePassword(s, authKey, owner);
    await signIn(s, next, THIEF);
    expect(mails(s, NEWS)).toBe(2);
    await signIn(s, next, HOME);
    expect(mails(s, NEWS)).toBe(2);
  });

  /** The owner turned 2FA on instead: the thief has the right password, no code. How many mails does the owner get? */
  const unfinishedMails = async (wait: number) => {
    const { s, authKey, owner } = await thiefWasHere(wait, true);
    const code = await enable2fa(s, authKey, owner);
    const r = await s.post("/api/auth/login", loginBody(authKey, OWNER), net(THIEF));
    expect(((await r.json()) as { code: string }).code).toBe("totp_required");
    await db.sql`update audit_log set created_at = ${new Date(s.now.t).toISOString()}`;
    s.now.t += 16 * 60_000;
    await mailUnfinishedSignIns(db, s.mailer, new Date(s.now.t));
    const before = mails(s, NEWS);
    await signIn(s, authKey, THIEF, await code().then(() => generateLater(s, code)));
    return { unfinished: mails(s, UNFINISHED), news: mails(s, NEWS) - before };
  };
  const generateLater = async (s: Setup, code: () => Promise<string>) => {
    // signIn moves the clock a minute on: the code for then.
    s.now.t += 60_000;
    const c = await code();
    s.now.t -= 60_000;
    return c;
  };

  it("2FA turned on within the day: 'Someone entered your master password' goes out, and so does the sign-in", async () => {
    expect(await unfinishedMails(20 * HOUR)).toEqual({ unfinished: 1, news: 1 });
  });

  it("2FA turned on two days later: the thief's right password without a code is mailed, and so is the sign-in once they have one", async () => {
    expect(await unfinishedMails(2 * DAY)).toEqual({ unfinished: 1, news: 1 });
  });

  it("account deleted and made again with the same address: the thief's network isn't a known one any more", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s, OWNER);
    const owner = await signIn(s, authKey, HOME);
    await signIn(s, authKey, THIEF);
    expect((await call(s, "DELETE", "/api/account", owner, { authKey })).status).toBe(204);
    const again = await registerAndVerify(s, OWNER, "a wholly new password");
    await signIn(s, again.authKey, HOME);
    const before = mails(s, NEWS);
    await signIn(s, again.authKey, THIEF);
    expect(mails(s, NEWS) - before).toBe(1);
  });
});
