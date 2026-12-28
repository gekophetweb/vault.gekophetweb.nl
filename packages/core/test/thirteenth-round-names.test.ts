import { describe, expect, it } from "vitest";
import { compareFolderNames, compareNames } from "../src/index.js";

// Security audit 2026-12-28, thirteenth round, finding 7: a team member's names of very many combining signs froze every sorted list.
const LIMIT_MS = 3000;
const STARTS = ["e", "é", "è", "ê", "ë", "ē", "ė", "ę", "ě", "ẽ"];
/** U+0F71 is a Tibetan vowel sign; the first letters differ only in their accent, which the comparison ignores. */
const names = (count: number, unit: string, times: number) => Array.from({ length: count }, (_, i) => STARTS[i % 10]! + unit.repeat(times) + i);

describe("sorting names a team member chose", () => {
  it.each([
    ["one sign", "\u0f71", 980],
    ["a letter and signs", "\u0f40\u0f71\u0f71\u0f71\u0f71\u0f71", 160],
    ["different signs", "\u0f71\u0f72\u0f74", 320],
  ])("30 names of %s sort quickly, also as folders", (_, unit, times) => {
    for (const compare of [compareNames, compareFolderNames]) {
      const start = performance.now();
      names(30, unit, times).sort(compare);
      expect(performance.now() - start).toBeLessThan(LIMIT_MS);
    }
  }, 120_000);

  it("ordinary names keep their order: ignoring case and accents", () => {
    expect(["Zebra", "éclair", "bank", "Apple", "Ebay", "~old"].sort(compareNames)).toEqual(["~old", "Apple", "bank", "Ebay", "éclair", "Zebra"]);
    expect(compareNames("Bank", "bank")).toBe(0);
    // Written with a loose accent, as some systems do.
    expect(compareNames("e\u0301clair", "éclair")).toBe(0);
  });
});
