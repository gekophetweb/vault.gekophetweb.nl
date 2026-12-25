import { describe, expect, it } from "vitest";
import { ACCOUNT_LIMIT_FACTOR } from "../src/security/rate-limit.js";
import { RESENT_BYTES_PER_HOUR, SMALL_SYNC_BYTES, SYNC_BYTES_PER_HOUR, SYNC_RESERVE_PER_HOUR, SYNCS_AT_ONCE, SYNCS_WAITING, syncGate } from "../src/security/sync-gate.js";

describe("sync gate (eighth and ninth review)", () => {
  it("runs SYNCS_AT_ONCE syncs of an account at once; more wait their turn, up to SYNCS_WAITING", async () => {
    const gate = syncGate(() => new Date(0));
    const held = await Promise.all(Array.from({ length: SYNCS_AT_ONCE }, () => gate.enter("u")));
    expect(held.every((r) => r !== null)).toBe(true);
    let next = false;
    const waiting = gate.enter("u").then((r) => {
      next = true;
      return r;
    });
    const others = Array.from({ length: SYNCS_WAITING - 1 }, () => gate.enter("u").then((r) => r!()));
    // Another account isn't held up.
    expect(await gate.enter("v")).not.toBeNull();
    expect(await gate.enter("u")).toBeNull();
    await Promise.resolve();
    expect(next).toBe(false);
    held[0]!();
    const turn = await waiting;
    expect(next).toBe(true);
    turn!();
    for (const r of held.slice(1)) r!();
    await Promise.all(others);
  });

  it("each space answers an account SYNC_BYTES_PER_HOUR an hour; other spaces and accounts are apart (ninth review)", () => {
    const now = { t: 0 };
    const gate = syncGate(() => new Date(now.t));
    const big = 64 * 1024 * 1024;
    const fits = Math.floor(SYNC_BYTES_PER_HOUR / big);
    for (let i = 0; i < fits; i++) expect(gate.spend("u", "u-session", "team", big)).toBe(true);
    expect(gate.spend("u", "u-session", "team", big)).toBe(false);
    // Small answers that still fit go on; the refused one charged nothing.
    expect(gate.spend("u", "u-session", "team", SYNC_BYTES_PER_HOUR - fits * big)).toBe(true);
    expect(gate.spend("u", "u-session", "team", big)).toBe(false);
    // The personal vault, another team, and another member of that team aren't touched.
    expect(gate.spend("u", "u-session", null, big)).toBe(true);
    expect(gate.spend("u", "u-session", "other", big)).toBe(true);
    expect(gate.spend("v", "v-session", "team", big)).toBe(true);
    // An hour later it is back.
    now.t += 3_600_001;
    expect(gate.spend("u", "u-session", "team", big)).toBe(true);
  });

  it("is per session, and three times that for the account; what is refused is charged to neither (sixth round)", () => {
    const now = { t: 0 };
    const g = syncGate(() => new Date(now.t));
    const all = SYNC_BYTES_PER_HOUR;
    expect(g.spend("u", "stolen", null, all)).toBe(true);
    expect(g.spend("u", "stolen", null, SMALL_SYNC_BYTES + 1)).toBe(false);
    expect(g.spend("u", "own", null, all - 10)).toBe(true);
    expect(g.spend("u", "third", null, all)).toBe(true);
    // 10 bytes of the account's are left: a refusal by the account leaves the session's own share as it was.
    expect(g.spend("u", "fourth", null, all)).toBe(false);
    expect(g.spend("u", "fourth", null, 10)).toBe(true);
    now.t += 3_600_001;
    expect(g.spend("u", "fourth", null, all)).toBe(true);
  });

  it("a small answer still goes when the hour's bytes are used up, from a reserve of its own (security review 2026-12-23)", () => {
    const now = { t: 0 };
    const g = syncGate(() => new Date(now.t));
    expect(g.spend("a", "a-session", "team", SYNC_BYTES_PER_HOUR)).toBe(true);
    expect(g.spend("a", "a-session", "team", SMALL_SYNC_BYTES + 1)).toBe(false);
    const small = SYNC_RESERVE_PER_HOUR / SMALL_SYNC_BYTES;
    for (let i = 0; i < small; i++) expect(g.spend("a", "a-session", "team", SMALL_SYNC_BYTES)).toBe(true);
    expect(g.spend("a", "a-session", "team", SMALL_SYNC_BYTES)).toBe(false);
    now.t += 3_600_001;
    expect(g.spend("a", "a-session", "team", SYNC_BYTES_PER_HOUR)).toBe(true);
  });

  it("what a session's writes make a team's members fetch is limited per session and team, with a few times that for the account, below their sync budget", () => {
    const now = { t: 0 };
    const g = syncGate(() => new Date(now.t));
    expect(RESENT_BYTES_PER_HOUR * ACCOUNT_LIMIT_FACTOR).toBeLessThan(SYNC_BYTES_PER_HOUR);
    for (let i = 0; i < 4; i++) {
      expect(g.spendWrite("a", "a-session", "team", RESENT_BYTES_PER_HOUR / 4)).toBe(true);
      now.t += 600_000;
    }
    expect(g.spendWrite("a", "a-session", "team", 1)).toBe(false);
    expect(g.spendWrite("b", "b-session", "team", 1)).toBe(true);
    expect(g.spendWrite("a", "a-session", "other", 1)).toBe(true);
    // Another session of the account has its own (security review 2026-12-25), up to the account's.
    expect(g.spendWrite("a", "a-second", "team", RESENT_BYTES_PER_HOUR)).toBe(true);
    expect(g.spendWrite("a", "a-third", "team", RESENT_BYTES_PER_HOUR)).toBe(true);
    expect(g.spendWrite("a", "a-fourth", "team", 1)).toBe(false);
    // Apart from what the account itself syncs.
    expect(g.spend("a", "a-session", "team", SYNC_BYTES_PER_HOUR)).toBe(true);
    now.t = 3_600_001;
    expect(g.spendWrite("a", "a-session", "team", RESENT_BYTES_PER_HOUR / 4)).toBe(true);
  });
});

it("after a refused write the session's writes to that team pause for a minute (security review 2026-12-23)", () => {
  const now = { t: 0 };
  const g = syncGate(() => new Date(now.t));
  expect(g.writePaused("a-session", "team")).toBe(false);
  expect(g.spendWrite("a", "a-session", "team", RESENT_BYTES_PER_HOUR)).toBe(true);
  expect(g.writePaused("a-session", "team")).toBe(false);
  expect(g.spendWrite("a", "a-session", "team", 1)).toBe(false);
  expect(g.writePaused("a-session", "team")).toBe(true);
  expect(g.writePaused("a-second", "team")).toBe(false);
  expect(g.writePaused("a-session", "other")).toBe(false);
  now.t += 60_000;
  expect(g.writePaused("a-session", "team")).toBe(false);
});
