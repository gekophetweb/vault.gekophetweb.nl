import { describe, expect, it } from "vitest";
import { createAccount, createRecoveryMaterial, deriveRecoveryAuth, rewrapForNewPassword } from "@vault/core";
import { purgeAudit } from "../src/audit.js";
import { mailUnfinishedSignIns } from "../src/auth/unfinished-sign-in.js";
import { purgeSessions } from "../src/maintenance.js";
import {
  EMAIL_WEEK_MS,
  LOCK_AFTER,
  LOCK_AFTER_EMAIL,
  clearAttempts,
  lockKeys,
  purgeLoginAttempts,
  rememberNetwork,
  reserveAttempts,
} from "../src/security/lockout.js";
import { CHANGES_WAITING, WRITES_WAITING, syncGate } from "../src/security/sync-gate.js";
import { FAST, bearer, loginBody, newUser, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security review 2026-12-25, eighth round: signing in, sessions, and what waits for the account's row.
const { db } = withTestDb();
const OWNER = "owner@example.com";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const HOME = "198.51.100.1";
const THIEF = "203.0.113.9";
const net = (ip: string) => ({ "cf-connecting-ip": ip });
const mails = (s: Setup, subject: string) => s.mailer.sent.filter((m) => m.subject === subject).length;
const news = (s: Setup) => mails(s, "New sign-in to your vault");

/** Runs `during` while another connection holds the row lock of the user (as in seventh-round-teams.test.ts). */
async function whileLocked(id: string, during: () => Promise<void>): Promise<void> {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const ready = new Promise<void>((r) => (locked = r));
  const holder = db.sql.begin(async (sql) => {
    await sql`select 1 from users where id = ${id} for update`;
    locked();
    await held;
  });
  await ready;
  try {
    await during();
  } finally {
    release();
    await holder;
  }
}

describe("requests of one account that wait for its row", () => {
  type U = Awaited<ReturnType<typeof newUser>>;
  const routes: [string, (s: Setup, u: U, i: number, more: Record<string, string>[]) => Response | Promise<Response>][] = [
    ["start an account-key change", (s, u) => call(s, "POST", "/api/account/key-rotation", u.auth)],
    // From several sessions: one has few account requests at once (ACCOUNT_UPLOADS_PER_SESSION).
    ["empty the trash", (s, u, i, more) => call(s, "POST", "/api/account/empty-trash", { ...more[i % more.length]!, ...net(`192.0.2.${i + 1}`) }, { authKey: u.authKey })],
    ["sign in", (s, u, i) => s.post("/api/auth/login", loginBody(u.authKey, "mallory@example.com"), net(`192.0.2.${i + 1}`))],
    ["send feedback", (s, u) => call(s, "POST", "/api/feedback", u.auth, { type: "bug", title: "t", body: "b" })],
  ];
  it.each(routes)("%s: everybody else still gets a database connection", async (_name, request) => {
    const many = { limit: 1000, windowMs: 60_000 };
    const s = setup(db, { rateLimits: { accountChange: many, login: many, feedbackCreate: many } });
    const u = await newUser(s, "mallory@example.com");
    const victim = await newUser(s, "victim@example.com");
    const more: Record<string, string>[] = [];
    for (let i = 0; i < 5; i++) more.push(bearer(((await (await s.post("/api/auth/login", loginBody(u.authKey, "mallory@example.com"))).json()) as { accessToken: string }).accessToken));
    const sent: Promise<Response>[] = [];
    let answered: number | "waits" = "waits";
    await whileLocked(u.userId, async () => {
      for (let i = 0; i < 14; i++) sent.push(Promise.resolve(request(s, u, i, more)));
      await new Promise((r) => setTimeout(r, 700));
      answered = await Promise.race([
        Promise.resolve(call(s, "GET", "/api/account", victim.auth)).then((r) => r.status),
        new Promise<"waits">((r) => setTimeout(() => r("waits"), 2000)),
      ]);
    });
    const statuses = (await Promise.all(sent)).map((r) => r.status);
    expect(answered).toBe(200);
    expect(statuses.every((x) => x < 500)).toBe(true);
    expect(statuses.some((x) => x < 300)).toBe(true);
  });

  it("a session without the password can't fill the queue the owner's password change waits in", async () => {
    const gate = syncGate(() => new Date());
    for (let i = 0; i < 2; i++) await gate.enterWrite("u");
    for (let i = 0; i < WRITES_WAITING; i++) void gate.enterWrite("u");
    expect(await gate.enterWrite("u")).toBeNull();
    const done = await gate.enterChange("u");
    expect(done).not.toBeNull();
    for (let i = 0; i < CHANGES_WAITING; i++) void gate.enterChange("u");
    expect(await gate.enterChange("u")).toBeNull();
  });
});

describe("the mail about a sign-in from a new network", () => {
  const signIn = async (s: Setup, authKey: string, ip: string) => {
    s.now.t += 60_000;
    const res = await s.post("/api/auth/login", loginBody(authKey, OWNER), net(ip));
    expect(res.status).toBe(200);
    const t = (await res.json()) as { accessToken: string; signOutToken: string };
    return { auth: { ...bearer(t.accessToken), ...net(ip) }, id: t.signOutToken.split(".")[0]! };
  };

  it("goes out for an account nobody signed in to for over a year, but not for its very first sign-in", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s, OWNER);
    await signIn(s, authKey, HOME);
    expect(news(s)).toBe(0);
    // The rows get the database's own time; put them on the test's clock.
    await db.sql`update audit_log set created_at = ${new Date(s.now.t).toISOString()}`;
    s.now.t += 366 * DAY;
    await purgeAudit(db, new Date(s.now.t));
    await purgeLoginAttempts(db, new Date(s.now.t));
    await purgeSessions(db, new Date(s.now.t));
    await signIn(s, authKey, THIEF);
    expect(news(s)).toBe(1);
  });

  it("goes out again once the owner signed that device out, with or without the password", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s, OWNER);
    const owner = await signIn(s, authKey, HOME);
    const first = await signIn(s, authKey, THIEF);
    expect(news(s)).toBe(1);
    expect((await call(s, "POST", `/api/account/sessions/${first.id}/revoke`, owner.auth, { authKey })).status).toBe(204);
    const second = await signIn(s, authKey, THIEF);
    expect(news(s)).toBe(2);
    // Mailed once: the next one from there is a known network again.
    await signIn(s, authKey, THIEF);
    expect(news(s)).toBe(2);
    const later = await signIn(s, authKey, HOME);
    expect((await call(s, "DELETE", `/api/account/sessions/${second.id}`, later.auth)).status).toBe(204);
    await signIn(s, authKey, THIEF);
    expect(news(s)).toBe(3);
  });

  it("doesn't go out for the network of the session that signed the other one out", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s, OWNER);
    const old = await signIn(s, authKey, HOME);
    const owner = await signIn(s, authKey, HOME);
    expect((await call(s, "DELETE", `/api/account/sessions/${old.id}`, owner.auth)).status).toBe(204);
    await signIn(s, authKey, HOME);
    expect(news(s)).toBe(0);
  });

  it("goes out for the thief's network after a password change, also when they had signed out by then", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s, OWNER);
    await signIn(s, authKey, HOME);
    const thief = await signIn(s, authKey, THIEF);
    expect((await call(s, "POST", "/api/auth/logout", thief.auth)).status).toBe(204);
    const owner = await signIn(s, authKey, HOME);
    const next = (await createAccount("another master password", FAST)).registration;
    const change = { currentAuthKey: authKey, kdf: next.kdf, salt: next.salt, authKey: next.authKey, wrappedAccountKey: next.wrappedAccountKey };
    expect((await s.post("/api/account/password", change, owner.auth)).status).toBe(204);
    await signIn(s, next.authKey, HOME);
    expect(news(s)).toBe(1);
    await signIn(s, next.authKey, THIEF);
    expect(news(s)).toBe(2);
  });

  it("goes out for every network after a recovery, and none of them is locked out by it", async () => {
    const s = setup(db);
    const { acct, authKey } = await registerAndVerify(s, OWNER);
    await signIn(s, authKey, HOME);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, "another master password", FAST);
    const { recoveryKey: _, ...newRecovery } = await createRecoveryMaterial(acct.secrets.accountKey);
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    expect((await s.post("/api/auth/recover", { email: OWNER, recoveryAuth, ...next, newRecovery })).status).toBe(204);
    await signIn(s, next.authKey, HOME);
    expect(news(s)).toBe(1);
    expect(await db.sql`select 1 from login_known_networks where mail_again`).toHaveLength(0);
  });
});

describe("addresses that go on guessing one account's password", () => {
  const SECRET = "p".repeat(32);
  const start = Math.ceil(Date.parse("2026-01-01T00:00:00Z") / EMAIL_WEEK_MS) * EMAIL_WEEK_MS + HOUR;
  const ip = (n: number) => `203.${Math.floor(n / 250)}.${n % 250}.7`;
  const attempt = (address: string, t: number) => reserveAttempts(db, lockKeys(SECRET, OWNER, address, new Date(t)), new Date(t));
  /** One wrong password from address `n`: true when the server would check it. */
  const guess = async (n: number, t: number) => "held" in (await attempt(ip(n), t));
  /** What a sign-in of the owner from their own known network does to the counters (auth/routes.ts). */
  const ownerSignsIn = async (t: number) => {
    const keys = lockKeys(SECRET, OWNER, HOME, new Date(t));
    const r = await reserveAttempts(db, keys, new Date(t));
    if (!("held" in r)) throw new Error("locked");
    await clearAttempts(db, r.held);
    const [u] = await db.sql`select id from users limit 1`;
    const id = (u?.id as string | undefined) ?? (await newUser(setup(db), "someone@example.com")).userId;
    await db.orm.transaction((tx) => rememberNetwork(tx, id, keys.pair, new Date(t)));
  };

  /** Every `every` ms nine new addresses join (45 tries, below the lock) and the old ones go on. How many still get a try at the end? */
  async function going(rounds: number, every: number, owner: boolean): Promise<number> {
    let networks = 0;
    let t = start;
    for (let r = 0; r < rounds; r++) {
      if (owner) await ownerSignsIn(t);
      for (let i = 0; i < 9; i++, networks++) for (let k = 0; k < LOCK_AFTER; k++) await guess(networks, t + 1000);
      // Each address again well within 24 hours, so its own count never starts over.
      for (let h = 1; h * 12 * HOUR < every; h++) for (let n = 0; n < networks; n++) await guess(n, t + h * 12 * HOUR + 2000);
      t += every;
    }
    let left = 0;
    for (let n = 0; n < networks; n++) if (await guess(n, t - 2 * HOUR)) left++;
    return left;
  }

  it("don't add up while the owner signs in every day", async () => {
    expect(await going(6, DAY, true)).toBeLessThanOrEqual(9);
  });

  it("don't add up from week to week either", async () => {
    expect(await going(4, EMAIL_WEEK_MS, false)).toBeLessThanOrEqual(9);
  }, 90_000); // thousands of tries, one after another

  it("don't keep the owner out of a new network once they signed in on their own, also where they mistyped a few times", async () => {
    await ownerSignsIn(start);
    const TRIP = "192.0.2.50";
    for (let k = 0; k < LOCK_AFTER - 1; k++) expect("held" in (await attempt(TRIP, start))).toBe(true);
    for (let n = 0; n < 12; n++) for (let k = 0; k < LOCK_AFTER; k++) await guess(n, start + 1000);
    expect("locked" in (await attempt("192.0.2.51", start + 2000))).toBe(true);
    await ownerSignsIn(start + 3000);
    // The week's total stays, and refuses only addresses that used up their own share of it.
    expect("held" in (await attempt("192.0.2.51", start + 4000))).toBe(true);
    expect("held" in (await attempt(TRIP, start + 4000))).toBe(true);
    expect(await guess(0, start + 2 * HOUR)).toBe(false);
    // One that rested a day gets one try, not one an hour.
    expect(await guess(0, start + 2 * HOUR + DAY + 1000)).toBe(true);
    expect(await guess(0, start + 4 * HOUR + DAY)).toBe(false);
  });

  it("from the /64s of one IPv6 site share that one try", async () => {
    await ownerSignsIn(start);
    for (let i = 0; i < 15; i++) await attempt(`2001:db8:1:${i + 1}::1`, start + i * 1000);
    for (let n = 0; n * LOCK_AFTER < LOCK_AFTER_EMAIL; n++) for (let k = 0; k < LOCK_AFTER; k++) await guess(n, start + 20_000);
    await ownerSignsIn(start + 30_000);
    expect("held" in (await attempt("2001:db8:1:ffff::1", start + 2 * HOUR))).toBe(false);
  });
});

describe("the right master password without the two-factor code", () => {
  const SUBJECT = "Someone entered your master password";
  const world = async () => {
    const s = setup(db);
    const u = await newUser(s, OWNER);
    await db.sql`update users set totp_login_secret_enc = 'v1.x.x'`;
    s.mailer.sent.length = 0;
    const prompt = async (ip: string) => {
      const r = await s.post("/api/auth/login", loginBody(u.authKey, OWNER), net(ip));
      expect(((await r.json()) as { code: string }).code).toBe("totp_required");
    };
    /** The rows get the database's own time; put them on the test's clock, then look `min` minutes later. */
    const check = async (min: number) => {
      await db.sql`update audit_log set created_at = ${new Date(s.now.t).toISOString()} where created_at > now() - interval '1 hour'`;
      s.now.t += min * 60_000;
      await mailUnfinishedSignIns(db, s.mailer, new Date(s.now.t));
    };
    return { s, u, prompt, check };
  };

  it("is logged, and mailed after a quarter of an hour, at most once a day", async () => {
    const { s, prompt, check } = await world();
    for (let i = 0; i < 3; i++) await prompt(THIEF);
    expect(await db.sql`select 1 from audit_log where event = 'login_code_missing'`).toHaveLength(3);
    await check(10);
    expect(mails(s, SUBJECT)).toBe(0);
    s.now.t += 6 * 60_000;
    // Two checks at once (two servers, or one that was restarted) send one mail.
    await Promise.all([1, 2].map(() => mailUnfinishedSignIns(db, s.mailer, new Date(s.now.t))));
    expect(mails(s, SUBJECT)).toBe(1);
    // The same tries aren't mailed again a day later; new ones are.
    s.now.t += 25 * HOUR;
    await mailUnfinishedSignIns(db, s.mailer, new Date(s.now.t));
    expect(mails(s, SUBJECT)).toBe(1);
    await prompt(THIEF);
    await check(16);
    expect(mails(s, SUBJECT)).toBe(2);
  });

  it("is mailed too when a wrong code came along, so that isn't a way around it", async () => {
    const { s, u, check } = await world();
    const { encrypt, fromB64url, utf8 } = await import("@vault/core");
    const enc = await encrypt(fromB64url(s.config.serverEncKey), utf8("JBSWY3DPEHPK3PXP"), utf8("login-totp:" + u.userId));
    await db.sql`update users set totp_login_secret_enc = ${enc}`;
    const r = await s.post("/api/auth/login", loginBody(u.authKey, OWNER, "000000"), net(THIEF));
    expect(((await r.json()) as { code: string }).code).toBe("totp_invalid");
    await check(16);
    expect(mails(s, SUBJECT)).toBe(1);
  });

  it("isn't mailed when a sign-in from that network followed, nor from a network the owner uses", async () => {
    const { s, u, prompt, check } = await world();
    const signIn = async (ip: string) => {
      await db.sql`update users set totp_login_secret_enc = null`;
      expect((await s.post("/api/auth/login", loginBody(u.authKey, OWNER), net(ip))).status).toBe(200);
      await db.sql`update users set totp_login_secret_enc = 'v1.x.x'`;
    };
    await prompt(THIEF);
    await signIn(THIEF);
    await signIn(HOME);
    await prompt(HOME);
    await check(16);
    expect(mails(s, SUBJECT)).toBe(0);
    // One the owner signed a device out from counts as new again.
    await db.sql`update login_known_networks set mail_again = true`;
    await prompt(THIEF);
    await check(16);
    expect(mails(s, SUBJECT)).toBe(1);
  });
});
