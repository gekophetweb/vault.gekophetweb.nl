import { describe, expect, it } from "vitest";
import { FULL_SYNCS_PER_HOUR, SYNCS_AT_ONCE, SYNCS_WAITING, syncGate } from "../src/security/sync-gate.js";

describe("sync gate (eighth review)", () => {
  it("runs SYNCS_AT_ONCE syncs of an account at once; more wait their turn, up to SYNCS_WAITING", async () => {
    const gate = syncGate(() => new Date(0));
    const held = await Promise.all(Array.from({ length: SYNCS_AT_ONCE }, () => gate.enter("u", false)));
    expect(held.every((r) => r !== null)).toBe(true);
    let next = false;
    const waiting = gate.enter("u", false).then((r) => {
      next = true;
      return r;
    });
    const others = Array.from({ length: SYNCS_WAITING - 1 }, () => gate.enter("u", false).then((r) => r!()));
    // Another account isn't held up.
    expect(await gate.enter("v", true)).not.toBeNull();
    expect(await gate.enter("u", false)).toBeNull();
    await Promise.resolve();
    expect(next).toBe(false);
    held[0]!();
    const turn = await waiting;
    expect(next).toBe(true);
    turn!();
    for (const r of held.slice(1)) r!();
    await Promise.all(others);
  });

  it("counts full answers: FULL_SYNCS_PER_HOUR an hour, then full syncs are refused until the hour is over", async () => {
    const now = { t: 0 };
    const gate = syncGate(() => new Date(now.t));
    for (let i = 0; i < FULL_SYNCS_PER_HOUR; i++) expect(gate.countFull("u")).toBe(true);
    expect(gate.countFull("u")).toBe(false);
    expect(await gate.enter("u", true)).toBeNull();
    // A sync since a revision still goes.
    const r = await gate.enter("u", false);
    expect(r).not.toBeNull();
    r!();
    now.t += 3_600_001;
    expect(await gate.enter("u", true)).not.toBeNull();
  });
});
