import { describe, expect, it } from "vitest";
import { SYNC_BYTES_PER_HOUR, SYNCS_AT_ONCE, SYNCS_WAITING, syncGate } from "../src/security/sync-gate.js";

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
    for (let i = 0; i < fits; i++) expect(gate.spend("u", "team", big)).toBe(true);
    expect(gate.spend("u", "team", big)).toBe(false);
    // Small answers that still fit go on; the refused one charged nothing.
    expect(gate.spend("u", "team", SYNC_BYTES_PER_HOUR - fits * big)).toBe(true);
    expect(gate.spend("u", "team", 1)).toBe(false);
    // The personal vault, another team, and another member of that team aren't touched.
    expect(gate.spend("u", null, big)).toBe(true);
    expect(gate.spend("u", "other", big)).toBe(true);
    expect(gate.spend("v", "team", big)).toBe(true);
    // An hour later it is back.
    now.t += 3_600_001;
    expect(gate.spend("u", "team", big)).toBe(true);
  });
});
