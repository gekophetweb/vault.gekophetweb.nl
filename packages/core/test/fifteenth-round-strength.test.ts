import { describe, expect, it } from "vitest";
import { estimateStrength, generatePassphrase, generatePassword } from "../src/index.js";

// Security audit 2026-12-29, fifteenth round, finding 19: a new master password only has to reach "fair".
describe("a typed password that guessing starts with", () => {
  it.each([
    "password1", "password123", "password1234", "Password1234", "P@ssw0rd2026!", "Welkom2026!!", "wachtwoord123", // words with a year or a few characters
    "qwertyuiop", "QWERTYUIOP123", "1q2w3e4r5t", "1qaz2wsx3edc", "azertyuiop", "poiuytrewq", // the keyboard
    "aaaaaaaaaaaaaaaaaaaa", "1111111111111", "abcabcabcabcabc", "passwordpassword", // repeats
    "1234567890123", "abcdefghijklmnop", "iloveyou2025", "Summer2026!", "sunshineprincess", "a".repeat(5000),
  ])("%s is weak, and it is said why", (pw) => {
    expect(estimateStrength(pw)).toMatchObject({ label: "weak", common: true });
  });

  it.each([
    ["four random words", "ladder brisk onion cable", "very strong"],
    ["a random one of ten characters", "k7Vq!x2RmD", "strong"],
    ["a word with enough behind it", "password-k7Vq!x2R", "strong"],
    ["a sentence with a year", "my cat ate 14 herrings in 2019", "very strong"],
  ])("control: %s is still good enough", (_, pw, label) => {
    expect(estimateStrength(pw).label).toBe(label);
  });

  it("control: what the app makes itself never drops to weak or fair", () => {
    for (let i = 0; i < 300; i++) {
      for (const pw of [generatePassword(), generatePassphrase()]) expect(["strong", "very strong"]).toContain(estimateStrength(pw).label);
    }
  });

  it("a short one is weak without another reason", () => {
    expect(estimateStrength("x7!q")).toMatchObject({ label: "weak", common: false });
  });

  it("takes no time for a very long one", () => {
    const start = performance.now();
    for (const pw of ["a".repeat(100_000), "ab".repeat(50_000), "password1".repeat(10_000)]) estimateStrength(pw);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
