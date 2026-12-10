import { describe, expect, it } from "vitest";
import { DEFAULT_GENERATOR_SETTINGS } from "./platform/settings";
import { LIMITS, SEPARATORS, clampTo, generate, withPassphrase, withPassword } from "./generator";

describe("generate", () => {
  it("makes a password of the chosen length and sets", () => {
    const g = generate({ ...DEFAULT_GENERATOR_SETTINGS, password: { ...DEFAULT_GENERATOR_SETTINGS.password, length: 30, symbols: false, upper: false, digits: false } });
    expect(g.error).toBeNull();
    expect(g.value).toMatch(/^[a-z]{30}$/);
    expect(g.bits).toBeGreaterThan(100);
  });

  it("skips look-alikes", () => {
    const s = { ...DEFAULT_GENERATOR_SETTINGS, password: { ...DEFAULT_GENERATOR_SETTINGS.password, length: 128, avoidAmbiguous: true } };
    for (let i = 0; i < 20; i++) expect(generate(s).value).not.toMatch(/[0O1lI]/);
  });

  it("makes a passphrase with the words, separator, capitals and number", () => {
    const g = generate({ ...DEFAULT_GENERATOR_SETTINGS, mode: "passphrase", passphrase: { words: 4, separator: ".", capitalize: true, includeNumber: true } });
    expect(g.error).toBeNull();
    const parts = g.value.split(".");
    expect(parts).toHaveLength(4);
    expect(parts.every((p) => /^[A-Z]/.test(p))).toBe(true);
    expect(g.value).toMatch(/\d/);
  });

  it("reports options that cannot make a password instead of throwing", () => {
    const g = generate({ ...DEFAULT_GENERATOR_SETTINGS, password: { ...DEFAULT_GENERATOR_SETTINGS.password, upper: false, lower: false, digits: false, symbols: false } });
    expect(g.value).toBe("");
    expect(g.bits).toBe(0);
    expect(g.error).toBeTruthy();
  });
});

describe("option helpers", () => {
  it("has the extension's limits and separators", () => {
    expect(LIMITS).toEqual({ length: { min: 8, max: 128 }, minPerSet: { min: 0, max: 10 }, words: { min: 3, max: 10 } });
    expect(SEPARATORS).toEqual([
      { value: "-", label: "hyphen -" },
      { value: " ", label: "space" },
      { value: ".", label: "period ." },
      { value: "_", label: "underscore _" },
      { value: "", label: "none" },
    ]);
  });

  it("clamps into a range and takes a non-number as the minimum", () => {
    expect(clampTo(3, LIMITS.length)).toBe(8);
    expect(clampTo(500, LIMITS.length)).toBe(128);
    expect(clampTo(20.7, LIMITS.length)).toBe(21);
    expect(clampTo(Number.NaN, LIMITS.minPerSet)).toBe(0);
  });

  it("changes one part and keeps the rest, without touching the input", () => {
    const base = DEFAULT_GENERATOR_SETTINGS;
    const a = withPassword(base, { length: 40 });
    expect(a.password.length).toBe(40);
    expect(a.passphrase).toEqual(base.passphrase);
    expect(base.password.length).toBe(20);
    expect(withPassphrase(base, { words: 7 }).passphrase.words).toBe(7);
  });
});
