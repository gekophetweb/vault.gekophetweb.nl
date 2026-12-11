import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { purgeLoginAttempts } from "../src/security/lockout.js";
import { ipBucket, rateLimit } from "../src/security/rate-limit.js";
import { EMAIL, loginBody, registerAndVerify, setup } from "./helpers/auth.js";
import { testConfig } from "./helpers/config.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();
const WRONG = "d3JvbmcK";

describe("rate limiter internals", () => {
  const miniApp = (opts: Partial<Parameters<typeof rateLimit>[0]>, clock: { t: number }) => {
    const app = new Hono();
    app.use(
      "*",
      rateLimit({
        key: (c) => c.req.header("x-k") ?? "k",
        limit: 1,
        windowMs: 60_000,
        now: () => new Date(clock.t),
        ...opts,
      }),
    );
    app.get("/", (c) => c.text("ok"));
    return (k: string) => app.request("/", { headers: { "x-k": k } });
  };

  it("buckets IPv6 by /64 and leaves IPv4 whole", () => {
    expect(ipBucket("2001:db8:1:2:aaaa::1")).toBe(ipBucket("2001:DB8:1:2:bbbb:cccc:dddd:eeee"));
    expect(ipBucket("2001:db8:1:2::1")).not.toBe(ipBucket("2001:db8:1:3::1"));
    expect(ipBucket("::1")).toBe(ipBucket("0:0:0:0:ffff::9"));
    expect(ipBucket("203.0.113.5")).toBe("203.0.113.5");
    expect(ipBucket("::ffff:203.0.113.5")).toBe("203.0.113.5");
  });

  it("two IPv6 addresses in the same /64 share a bucket (through the app)", async () => {
    const s = setup(db, { rateLimits: { login: { limit: 2, windowMs: 60_000 } } });
    const ip = (v: string) => ({ "cf-connecting-ip": v });
    await s.post("/api/auth/login", {}, ip("2001:db8:1:2:aaaa::1"));
    await s.post("/api/auth/login", {}, ip("2001:db8:1:2:bbbb::2"));
    expect((await s.post("/api/auth/login", {}, ip("2001:db8:1:2:cccc::3"))).status).toBe(429);
    expect((await s.post("/api/auth/login", {}, ip("2001:db8:1:3::1"))).status).toBe(400);
  });

  it("the key cap evicts the oldest entries", async () => {
    const clock = { t: 1_000_000 };
    const hit = miniApp({ maxKeys: 2 }, clock);
    expect((await hit("a")).status).toBe(200);
    expect((await hit("b")).status).toBe(200);
    expect((await hit("b")).status).toBe(429);
    expect((await hit("c")).status).toBe(200); // evicts a, the oldest
    expect((await hit("a")).status).toBe(200); // a was forgotten
    expect((await hit("c")).status).toBe(429); // c is still tracked
  });

  it("sweeps at most once per 60 s", async () => {
    const clock = { t: 1_000_000 };
    let sweeps = 0;
    const hit = miniApp({ onSweep: () => sweeps++ }, clock);
    await hit("a");
    await hit("b");
    clock.t += 30_000;
    await hit("c");
    expect(sweeps).toBe(1);
    clock.t += 31_000;
    await hit("d");
    expect(sweeps).toBe(2);
  });
});

describe("atomic lockout", () => {
  const hashOf = (email: string) =>
    createHmac("sha256", testConfig().preloginSecret).update(email).digest("hex");
  // The counter for an email from this network (tests send no cf-connecting-ip: "unknown").
  const pairOf = (email: string) => hashOf(`${email}\nunknown`);

  it("10 concurrent wrong logins after a lock expires: at most one reaches password verification", async () => {
    const s = setup(db);
    await registerAndVerify(s);
    const h = pairOf(EMAIL.toLowerCase());
    const past = new Date(s.now.t - 1000).toISOString();
    await db.sql`insert into login_attempts (email_hash, failed, locked_until, last_failed_at) values (${h}, 5, ${past}::timestamptz, ${past}::timestamptz)`;
    const rs = await Promise.all(Array.from({ length: 10 }, () => s.post("/api/auth/login", loginBody(WRONG))));
    const statuses = rs.map((r) => r.status);
    expect(statuses.filter((x) => x === 401)).toHaveLength(1);
    expect(statuses.filter((x) => x === 423)).toHaveLength(9);
    const [row] = await db.sql`select failed from login_attempts where email_hash = ${h}`;
    expect(row!.failed).toBe(6);
  });

  it("the counter restarts when the last attempt is over 24 h old", async () => {
    const s = setup(db);
    await registerAndVerify(s);
    const h = pairOf(EMAIL.toLowerCase());
    const old = new Date(s.now.t - 25 * 3600_000).toISOString();
    await db.sql`insert into login_attempts (email_hash, failed, locked_until, last_failed_at) values (${h}, 4, null, ${old}::timestamptz)`;
    expect((await s.post("/api/auth/login", loginBody(WRONG))).status).toBe(401);
    const [row] = await db.sql`select failed from login_attempts where email_hash = ${h}`;
    expect(row!.failed).toBe(1);
  });

  it("purgeLoginAttempts deletes only unlocked rows idle for over 24 h", async () => {
    const s = setup(db);
    const iso = (ms: number) => new Date(s.now.t + ms).toISOString();
    const row = (h: string, lock: string | null, last: string) =>
      db.sql`insert into login_attempts (email_hash, failed, locked_until, last_failed_at) values (${h}, 3, ${lock}::timestamptz, ${last}::timestamptz)`;
    await row("stale", null, iso(-25 * 3600_000));
    await row("stale-expired-lock", iso(-3600_000), iso(-25 * 3600_000));
    await row("still-locked", iso(3600_000), iso(-25 * 3600_000));
    await row("recent", null, iso(-3600_000));
    expect(await purgeLoginAttempts(db, new Date(s.now.t))).toBe(2);
    const left = (await db.sql`select email_hash from login_attempts order by email_hash`).map((r) => r.email_hash);
    expect(left).toEqual(["recent", "still-locked"]);
  });
});
