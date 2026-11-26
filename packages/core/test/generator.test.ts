import { describe, expect, it } from "vitest";
import {
  DEFAULT_PASSWORD_OPTIONS,
  EFF_LARGE_WORDLIST,
  GeneratorOptionsError,
  estimateStrength,
  generatePassphrase,
  generatePassword,
  randomInt,
} from "../src/index.js";

const UPPER = /[A-Z]/g;
const LOWER = /[a-z]/g;
const DIGIT = /[0-9]/g;
const SYMBOL = /[!@#$%^&*()\-_=+[\]{};:,.?/~]/g;
const count = (s: string, re: RegExp): number => (s.match(re) ?? []).length;

describe("randomInt", () => {
  it("is roughly uniform over 6 buckets", () => {
    const buckets = new Array<number>(6).fill(0);
    for (let i = 0; i < 60_000; i++) buckets[randomInt(6)]!++;
    for (const b of buckets) {
      expect(b).toBeGreaterThan(9400);
      expect(b).toBeLessThan(10600);
    }
  });
  it("returns 0 for max 1 and accepts 2^32", () => {
    expect(randomInt(1)).toBe(0);
    expect(randomInt(2 ** 32)).toBeLessThan(2 ** 32);
  });
  it("rejects invalid bounds", () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity, 2 ** 32 + 1]) {
      expect(() => randomInt(bad)).toThrow(RangeError);
    }
  });
});

describe("generatePassword", () => {
  it("defaults to length 20 with all four sets", () => {
    expect(DEFAULT_PASSWORD_OPTIONS.length).toBe(20);
    const pw = generatePassword();
    expect(pw).toHaveLength(20);
    expect(count(pw, UPPER)).toBeGreaterThan(0);
    expect(count(pw, LOWER)).toBeGreaterThan(0);
    expect(count(pw, DIGIT)).toBeGreaterThan(0);
    expect(count(pw, SYMBOL)).toBeGreaterThan(0);
  });
  it("honours minPerSet over many runs", () => {
    for (let i = 0; i < 1000; i++) {
      const pw = generatePassword({ minPerSet: 3 });
      expect(count(pw, UPPER)).toBeGreaterThanOrEqual(3);
      expect(count(pw, LOWER)).toBeGreaterThanOrEqual(3);
      expect(count(pw, DIGIT)).toBeGreaterThanOrEqual(3);
      expect(count(pw, SYMBOL)).toBeGreaterThanOrEqual(3);
    }
  });
  it("never emits ambiguous characters when avoidAmbiguous is on", () => {
    for (let i = 0; i < 1000; i++) {
      expect(generatePassword({ avoidAmbiguous: true })).not.toMatch(/[0O1lI]/);
    }
  });
  it("only uses enabled sets", () => {
    const pw = generatePassword({ upper: false, symbols: false, digits: false, length: 64 });
    expect(pw).toMatch(/^[a-z]{64}$/);
  });
  it("rejects unsatisfiable options", () => {
    expect(() => generatePassword({ upper: false, lower: false, digits: false, symbols: false })).toThrow(
      GeneratorOptionsError,
    );
    expect(() => generatePassword({ length: 8, minPerSet: 3 })).toThrow(GeneratorOptionsError);
    expect(() => generatePassword({ length: 7 })).toThrow(GeneratorOptionsError);
    expect(() => generatePassword({ length: 129 })).toThrow(GeneratorOptionsError);
    expect(() => generatePassword({ length: 12.5 })).toThrow(GeneratorOptionsError);
    expect(() => generatePassword({ minPerSet: -1 })).toThrow(GeneratorOptionsError);
  });
  it("accepts the boundary lengths", () => {
    expect(generatePassword({ length: 8 })).toHaveLength(8);
    expect(generatePassword({ length: 128 })).toHaveLength(128);
  });
});

describe("generatePassphrase", () => {
  it("defaults to 5 wordlist words joined with '-'", () => {
    // A few EFF words contain a hyphen themselves; redraw so the split is unambiguous.
    let pp = generatePassphrase();
    while (pp.split("-").length !== 5) pp = generatePassphrase();
    const parts = pp.split("-");
    for (const p of parts) expect(EFF_LARGE_WORDLIST).toContain(p);
  });
  it("supports separator, capitalize and includeNumber", () => {
    const pp = generatePassphrase({ words: 4, separator: " ", capitalize: true, includeNumber: true });
    const parts = pp.split(" ");
    expect(parts).toHaveLength(4);
    for (const p of parts) expect(p).toMatch(/^[A-Z]/);
    expect(count(pp, DIGIT)).toBe(1);
  });
  it("rejects word counts outside 3-10", () => {
    expect(() => generatePassphrase({ words: 2 })).toThrow(GeneratorOptionsError);
    expect(() => generatePassphrase({ words: 11 })).toThrow(GeneratorOptionsError);
    expect(() => generatePassphrase({ words: 3.5 })).toThrow(GeneratorOptionsError);
  });
});

describe("wordlist", () => {
  it("has 7776 unique lowercase words", () => {
    expect(EFF_LARGE_WORDLIST.length).toBe(7776);
    expect(new Set(EFF_LARGE_WORDLIST).size).toBe(7776);
  });
});

describe("estimateStrength", () => {
  it("labels", () => {
    expect(estimateStrength("aaaa").label).toBe("weak");
    expect(estimateStrength("").bits).toBe(0);
    expect(estimateStrength(generatePassword()).label).toBe("very strong");
  });
  it("computes bits from pool size", () => {
    expect(estimateStrength("abcd").bits).toBeCloseTo(4 * Math.log2(26), 6);
    expect(estimateStrength("aB1!").bits).toBeCloseTo(4 * Math.log2(26 + 26 + 10 + 25), 6);
    expect(estimateStrength("é").bits).toBeCloseTo(Math.log2(33), 6);
  });
});
