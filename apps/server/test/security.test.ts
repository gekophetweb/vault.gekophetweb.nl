import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EMAIL, loginBody, loginOk, newUser, registerAndVerify, setup } from "./helpers/auth.js";
import { call, makeTeam } from "./helpers/team.js";
import { testConfig } from "./helpers/config.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();
const WRONG = "d3JvbmcK";
const code = async (res: Response) => ((await res.json()) as { code: string }).code;

describe("rate limits", () => {
  it("login: the 11th request in a minute -> 429 rate_limited with Retry-After; the window slides", async () => {
    const s = setup(db);
    for (let i = 0; i < 10; i++) expect((await s.post("/api/auth/login", {})).status).toBe(400);
    const res = await s.post("/api/auth/login", {});
    expect(res.status).toBe(429);
    expect(await code(res)).toBe("rate_limited");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    s.now.t += 61_000;
    expect((await s.post("/api/auth/login", {})).status).toBe(400);
  });

  it("is per client IP", async () => {
    const s = setup(db);
    const a = { "cf-connecting-ip": "203.0.113.1" };
    const b = { "cf-connecting-ip": "203.0.113.2" };
    for (let i = 0; i < 10; i++) await s.post("/api/auth/login", {}, a);
    expect((await s.post("/api/auth/login", {}, a)).status).toBe(429);
    expect((await s.post("/api/auth/login", {}, b)).status).toBe(400);
  });

  it("is per route: prelogin allows 30/min, login's budget is separate", async () => {
    const s = setup(db);
    for (let i = 0; i < 30; i++) expect((await s.post("/api/auth/prelogin", { email: EMAIL })).status).toBe(200);
    expect((await s.post("/api/auth/prelogin", { email: EMAIL })).status).toBe(429);
    expect((await s.post("/api/auth/login", {})).status).toBe(400);
  });

  it("register allows 5 per hour", async () => {
    const s = setup(db);
    for (let i = 0; i < 5; i++) expect((await s.post("/api/auth/register", {})).status).toBe(400);
    const res = await s.post("/api/auth/register", {});
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(3600);
    s.now.t += 3600_000 + 1000;
    expect((await s.post("/api/auth/register", {})).status).toBe(400);
  });

  it("limits can be overridden through the app deps", async () => {
    const s = setup(db, { rateLimits: { login: { limit: 2, windowMs: 60_000 } } });
    await s.post("/api/auth/login", {});
    await s.post("/api/auth/login", {});
    expect((await s.post("/api/auth/login", {})).status).toBe(429);
    expect((await s.post("/api/auth/register", {})).status).toBe(400);
  });
});

describe("per-network limits (fifth review)", () => {
  it("one IPv6 /48 gets four times the per-address limit in all, however many /64s it uses; another /48 is apart", async () => {
    const s = setup(db, { rateLimits: { login: { limit: 2, windowMs: 60_000 } } });
    const at = (net: number, sub: number) => ({ "cf-connecting-ip": `2001:db8:${net}:${sub}::1` });
    for (let sub = 1; sub <= 4; sub++) {
      for (let k = 0; k < 2; k++) expect((await s.post("/api/auth/login", {}, at(1, sub))).status).toBe(400);
    }
    expect((await s.post("/api/auth/login", {}, at(1, 5))).status).toBe(429);
    expect((await s.post("/api/auth/login", {}, at(2, 1))).status).toBe(400);
  });
});

describe("lockout", () => {
  it("5 wrong passwords lock the account: the right password then gets 423 with retryAfter; 61 s later it works, and the wrong ones still count", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s);
    for (let i = 0; i < 5; i++) {
      const res = await s.post("/api/auth/login", loginBody(WRONG));
      expect(res.status).toBe(401);
    }
    const locked = await s.post("/api/auth/login", loginBody(authKey));
    expect(locked.status).toBe(423);
    expect(locked.headers.get("retry-after")).toBe("60");
    expect(await locked.json()).toMatchObject({ code: "locked", retryAfter: 60 });
    expect((await s.post("/api/auth/login", loginBody(WRONG))).status).toBe(423);

    s.now.t += 61_000;
    await loginOk(s, authKey);
    // A count that started over would tell others on this network of the sign-in (fifteenth round). It locks nobody out by itself.
    expect(await db.sql`select failed, locked_until from login_attempts`).toEqual([{ failed: 5, locked_until: null }]);
    await loginOk(s, authKey);
    expect((await s.post("/api/auth/login", loginBody(WRONG))).status).toBe(401);
    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(423);
    // A day after the last wrong one it starts over: four more failures do not lock.
    s.now.t += 25 * 3_600_000;
    for (let i = 0; i < 4; i++) await s.post("/api/auth/login", loginBody(WRONG));
    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(200);
  });

  it("each further failure doubles the lock", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s);
    for (let i = 0; i < 5; i++) await s.post("/api/auth/login", loginBody(WRONG));
    s.now.t += 61_000;
    expect((await s.post("/api/auth/login", loginBody(WRONG))).status).toBe(401);
    const res = await s.post("/api/auth/login", loginBody(authKey));
    expect(res.status).toBe(423);
    expect(((await res.json()) as { retryAfter: number }).retryAfter).toBe(120);
  });

  it("the lock is capped at 1 hour", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s);
    // The counter for this email from this network (no cf-connecting-ip in tests: "unknown").
    const hash = createHmac("sha256", testConfig().preloginSecret).update(`${EMAIL.toLowerCase()}\nunknown`).digest("hex");
    await db.sql`insert into login_attempts (email_hash, failed, locked_until) values (${hash}, 30, ${new Date(s.now.t - 1000).toISOString()}::timestamptz)`;
    expect((await s.post("/api/auth/login", loginBody(WRONG))).status).toBe(401);
    const res = await s.post("/api/auth/login", loginBody(authKey));
    expect(res.status).toBe(423);
    expect(((await res.json()) as { retryAfter: number }).retryAfter).toBe(3600);
  });

  it("unknown emails are counted and locked exactly like known ones, and the response is identical", async () => {
    const s = setup(db);
    await registerAndVerify(s);
    const attempt = async (email: string) => {
      const out: { status: number; code: string; retry?: string | null }[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await s.post("/api/auth/login", loginBody(WRONG, email));
        out.push({ status: res.status, code: await code(res), retry: res.headers.get("retry-after") });
      }
      return out;
    };
    const known = await attempt(EMAIL);
    s.now.t += 3600_000;
    const unknown = await attempt("nobody@example.com");
    expect(unknown).toEqual(known);
    expect(known.at(-1)).toMatchObject({ status: 423, code: "locked", retry: "60" });
  });

  it("a lock caused from one network does not lock the owner out on another", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s);
    const attacker = { "cf-connecting-ip": "2001:db8::1" };
    const owner = { "cf-connecting-ip": "203.0.113.9" };
    for (let i = 0; i < 5; i++) expect((await s.post("/api/auth/login", loginBody(WRONG), attacker)).status).toBe(401);
    expect((await s.post("/api/auth/login", loginBody(authKey), attacker)).status).toBe(423);
    // Another address in the attacker's IPv6 /64 counts as the same network.
    expect((await s.post("/api/auth/login", loginBody(authKey), { "cf-connecting-ip": "2001:db8::ffff" })).status).toBe(423);
    expect((await s.post("/api/auth/login", loginBody(authKey), owner)).status).toBe(200);
  });

  it("many failures for one email from many networks lock it everywhere", async () => {
    const s = setup(db, { rateLimits: { login: { limit: 1000, windowMs: 60_000 } } });
    const { authKey } = await registerAndVerify(s);
    for (let i = 0; i < 50; i++) {
      const ip = { "cf-connecting-ip": `198.51.100.${i + 1}` };
      expect((await s.post("/api/auth/login", loginBody(WRONG), ip)).status).toBe(401);
    }
    const res = await s.post("/api/auth/login", loginBody(authKey), { "cf-connecting-ip": "203.0.113.9" });
    expect(res.status).toBe(423);
  });

  it("one IPv6 site (/48) can't lock the email everywhere from its many /64s: it is stopped by a lock of its own", async () => {
    const s = setup(db, { rateLimits: { login: { limit: 1000, windowMs: 60_000 } } });
    const { authKey } = await registerAndVerify(s);
    for (let i = 0; i < 60; i++) {
      await s.post("/api/auth/login", loginBody(WRONG), { "cf-connecting-ip": `2001:db8:1:${(i + 1).toString(16)}::1` });
    }
    // Another /64 of the site is refused; the owner on a network they never used is not.
    expect((await s.post("/api/auth/login", loginBody(WRONG), { "cf-connecting-ip": "2001:db8:1:ffff::1" })).status).toBe(423);
    expect((await s.post("/api/auth/login", loginBody(authKey), { "cf-connecting-ip": "203.0.113.9" })).status).toBe(200);
  });

  it.each([
    ["an IPv4 address", () => "198.51.100.1"],
    ["an IPv6 site", (i: number) => `2001:db8:1:${(i + 1).toString(16)}::1`],
  ])("%s that tries again after every lock doesn't reach the email-wide lock either", async (_name, ip) => {
    const s = setup(db, { rateLimits: { login: { limit: 1000, windowMs: 60_000 } } });
    const { authKey } = await registerAndVerify(s);
    for (let i = 0; i < 70; i++) {
      // Between tries, not after the last one: a lock it set would still be there.
      if (i > 0) s.now.t += 3_601_000;
      await s.post("/api/auth/login", loginBody(WRONG), { "cf-connecting-ip": ip(i) });
    }
    expect((await s.post("/api/auth/login", loginBody(authKey), { "cf-connecting-ip": "203.0.113.9" })).status).toBe(200);
  });

  /** Each network rests over 24 hours between its turns, so its own counter starts over, while some try lands every hour. */
  it.each([
    ["six IPv4 addresses", 6, 5, (n: number) => `198.51.100.${n + 1}`],
    ["three IPv6 sites", 3, 15, (n: number, i: number) => `2001:db8:${n + 1}:${(i % 15) + 1}::1`],
  ])("%s taking turns for over a week can't lock the owner out of a new network (security review 2026-12-23)", async (_name, networks, tries, ip) => {
    const s = setup(db, { rateLimits: { login: { limit: 1000, windowMs: 60_000 } } });
    const { authKey } = await registerAndVerify(s);
    for (let i = 0; i < 200; i++) {
      if (i > 0) s.now.t += 3_601_000;
      await s.post("/api/auth/login", loginBody(WRONG), { "cf-connecting-ip": ip(Math.floor(i / tries) % networks, i) });
    }
    expect((await s.post("/api/auth/login", loginBody(authKey), { "cf-connecting-ip": "203.0.113.9" })).status).toBe(200);
  });

  it("the email-wide lock never refuses a network the owner signed in from lately, nor recovery", async () => {
    const s = setup(db, { rateLimits: { login: { limit: 1000, windowMs: 60_000 }, recover: { limit: 1000, windowMs: 3_600_000 } } });
    const { authKey } = await registerAndVerify(s);
    const owner = { "cf-connecting-ip": "203.0.113.9" };
    expect((await s.post("/api/auth/login", loginBody(authKey), owner)).status).toBe(200);
    // Someone who only knows the address fails from many networks, to lock it everywhere ...
    for (let i = 0; i < 60; i++) {
      await s.post("/api/auth/login", loginBody(WRONG), { "cf-connecting-ip": `198.51.100.${i + 1}` });
    }
    expect((await s.post("/api/auth/login", loginBody(authKey), { "cf-connecting-ip": "192.0.2.1" })).status).toBe(423);
    // ... but the owner's own network still signs in.
    expect((await s.post("/api/auth/login", loginBody(authKey), owner)).status).toBe(200);
    // Recovery (a 256-bit secret) answers on a new network too: a wrong key is a 401, not a lock.
    const rec = await s.post("/api/auth/recover/challenge", { email: EMAIL, recoveryAuth: WRONG }, { "cf-connecting-ip": "192.0.2.2" });
    expect(rec.status).toBe(401);
    // A session ends 30 days after the sign-in: the owner who has to sign in again then is still let in ...
    s.now.t += 31 * 86_400_000;
    for (let i = 0; i < 60; i++) {
      await s.post("/api/auth/login", loginBody(WRONG), { "cf-connecting-ip": `198.51.101.${i + 1}` });
    }
    expect((await s.post("/api/auth/login", loginBody(authKey), { "cf-connecting-ip": "192.0.2.3" })).status).toBe(423);
    expect((await s.post("/api/auth/login", loginBody(authKey), owner)).status).toBe(200);
    // ... but after 90 days without a sign-in there, the network is new again.
    s.now.t += 91 * 86_400_000;
    for (let i = 0; i < 60; i++) {
      await s.post("/api/auth/login", loginBody(WRONG), { "cf-connecting-ip": `198.51.102.${i + 1}` });
    }
    expect((await s.post("/api/auth/login", loginBody(authKey), owner)).status).toBe(423);
  });

  it("email case does not matter for the lock", async () => {
    const s = setup(db);
    const { authKey } = await registerAndVerify(s);
    for (let i = 0; i < 5; i++) await s.post("/api/auth/login", loginBody(WRONG, "ALICE@example.com"));
    expect((await s.post("/api/auth/login", loginBody(authKey))).status).toBe(423);
  });

  it("stores only an HMAC of the email and drops the old users columns", async () => {
    const s = setup(db);
    await s.post("/api/auth/login", loginBody(WRONG, "nobody@example.com"));
    const rows = await db.sql`select * from login_attempts order by email_hash`;
    const hmac = (v: string) => createHmac("sha256", s.config.preloginSecret).update(v).digest("hex");
    // One counter for the email from this network, one for the email from anywhere; both only HMACs.
    const week = `nobody@example.com\nweek ${Math.floor(s.now.t / (7 * 86_400_000))}`;
    expect(rows.map((r) => r.email_hash).sort()).toEqual([hmac(week), hmac("nobody@example.com\nunknown")].sort());
    for (const r of rows) expect(r.failed).toBe(1);
    expect((await db.sql`select share_hash, counted from login_email_shares`)[0]).toEqual({ share_hash: hmac(`${week}\nunknown`), counted: 1 });
    const cols = await db.sql`select column_name from information_schema.columns where table_name = 'users'`;
    const names = cols.map((c) => c.column_name);
    expect(names).not.toContain("failed_logins");
    expect(names).not.toContain("locked_until");
    expect(names).toContain("totp_login_pending_enc");
  });
});

describe("the email-wide lock and a signed-in owner (security review)", () => {
  it("never refuses the owner's re-auth checks behind a session, on a network it never signed in from", async () => {
    const s = setup(db, { rateLimits: { login: { limit: 1000, windowMs: 60_000 } } });
    const u = await newUser(s, EMAIL);
    const { authKey } = u;
    // The phone moved to a network the owner never signed in from: the known-network exemption does not apply.
    const away = { ...u.auth, "cf-connecting-ip": "192.0.2.77" };
    const team = await makeTeam(s, u);
    for (let i = 0; i < 60; i++) {
      await s.post("/api/auth/login", loginBody(WRONG), { "cf-connecting-ip": `198.51.100.${i + 1}` });
    }
    expect((await s.post("/api/auth/login", loginBody(authKey), { "cf-connecting-ip": "192.0.2.1" })).status).toBe(423);
    // The password is still checked (a wrong one is a 401), but the attacker's lock does not reach these.
    expect((await s.post("/api/account/2fa/setup", { authKey: WRONG }, away)).status).toBe(401);
    expect((await s.post("/api/account/2fa/setup", { authKey }, away)).status).toBe(200);
    expect((await call(s, "DELETE", `/api/teams/${team.id}`, away, { authKey })).status).toBe(204);
    expect((await call(s, "DELETE", "/api/account", away, { authKey })).status).toBe(204);
  });
});
