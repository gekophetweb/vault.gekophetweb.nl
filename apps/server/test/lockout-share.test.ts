import { describe, expect, it } from "vitest";
import { EMAIL_WEEK_MS, LOCK_AFTER, LOCK_AFTER_SITE, lockKeys, purgeLoginAttempts, releaseAttempts, reserveAttempts } from "../src/security/lockout.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();
const START = 2900 * EMAIL_WEEK_MS;

describe("what a network adds to the email-wide lock in a week (security review 2026-12-23)", () => {
  /** Without the week's total of all networks (LockKeys.total), which is kept next to them. */
  const totals = [START, START + EMAIL_WEEK_MS].map((at) => lockKeys("secret", "a@example.com", undefined, new Date(at)).total);
  const counted = async () => (await db.sql`select counted from login_email_shares where share_hash <> all(${totals})`).map((r) => r.counted as number);
  const attempt = (ip: string, at: number) => reserveAttempts(db, lockKeys("secret", "a@example.com", ip, new Date(at)), new Date(at));

  it("a try that is given back isn't counted; the rest stop at the network's own limit, also with a day in between", async () => {
    const first = await attempt("198.51.100.1", START);
    if (!("held" in first)) throw new Error("locked");
    await releaseAttempts(db, first.held);
    expect(await counted()).toEqual([0]);
    for (let day = 0; day < 6; day++) {
      const r = await attempt("198.51.100.1", START + day * 25 * 3_600_000);
      expect("held" in r && r.held.email !== null).toBe(day < LOCK_AFTER);
    }
    expect(await counted()).toEqual([LOCK_AFTER]);
  });

  it("the /64s of an IPv6 site share one count", async () => {
    for (let i = 0; i < LOCK_AFTER_SITE + 3; i++) await attempt(`2001:db8:1:${i + 1}::1`, START + i * 2 * 3_600_000);
    expect(await counted()).toEqual([LOCK_AFTER_SITE]);
  });

  it("starts over in the next week, and the old count is cleaned up", async () => {
    await attempt("198.51.100.1", START);
    await attempt("198.51.100.1", START + EMAIL_WEEK_MS);
    expect(await counted()).toEqual([1, 1]);
    await purgeLoginAttempts(db, new Date(START + EMAIL_WEEK_MS + 1));
    expect(await counted()).toEqual([1]);
  });
});
