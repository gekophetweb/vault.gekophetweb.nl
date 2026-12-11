import { describe, expect, it } from "vitest";
import vectors from "../test-vectors/safety-number.json";
import { checkGroups, checkQrPayload, cryptoRandom, pickGroups, safetyNumber, safetyQrPayload } from "../src/safety-number.js";

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

describe("safetyNumber", () => {
  it.each(vectors.vectors)("matches the frozen vector (%#)", async (v) => {
    expect(await safetyNumber(fromHex(v.aHex), fromHex(v.bHex))).toEqual(v.number);
    expect(await safetyNumber(fromHex(v.bHex), fromHex(v.aHex))).toEqual(v.number);
  });

  it("is 12 groups of 5 digits", async () => {
    const n = await safetyNumber(fromHex(vectors.vectors[0]!.aHex), fromHex(vectors.vectors[0]!.bHex));
    expect(n).toHaveLength(12);
    for (const g of n) expect(g).toMatch(/^\d{5}$/);
  });
});

describe("checkGroups", () => {
  const number = vectors.vectors[0]!.number;
  const picked: [number, number] = [2, 9];
  it("accepts the right digits, ignoring whitespace", () => {
    expect(checkGroups(number, picked, [number[2]!, number[9]!])).toBe(true);
    expect(checkGroups(number, picked, [` ${number[2]!.slice(0, 2)} ${number[2]!.slice(2)}`, `${number[9]!}\n`])).toBe(true);
  });
  it("rejects one wrong digit, a wrong length, or swapped groups", () => {
    const bad = number[2]!.slice(0, 4) + ((Number(number[2]![4]) + 1) % 10);
    expect(checkGroups(number, picked, [bad, number[9]!])).toBe(false);
    expect(checkGroups(number, picked, [number[2]!, number[9]!.slice(0, 4)])).toBe(false);
    expect(checkGroups(number, picked, [number[2]! + "0", number[9]!])).toBe(false);
    expect(checkGroups(number, picked, [number[9]!, number[2]!])).toBe(false);
  });
});

describe("pickGroups", () => {
  it("never returns the same index twice, always in 0..11", () => {
    for (let i = 0; i < 1000; i++) {
      const [x, y] = pickGroups(Math.random);
      expect(x).not.toBe(y);
      for (const n of [x, y]) {
        expect(Number.isInteger(n)).toBe(true);
        expect(n).toBeGreaterThanOrEqual(0);
        expect(n).toBeLessThanOrEqual(11);
      }
    }
  });
  it("copes with extreme random sources", () => {
    const [a, b] = pickGroups(() => 0);
    expect(a).not.toBe(b);
    const [c, d] = pickGroups(() => 0.9999999999);
    expect(c).not.toBe(d);
    expect(Math.max(c, d)).toBeLessThanOrEqual(11);
  });
  it("cryptoRandom is in [0,1)", () => {
    for (let i = 0; i < 100; i++) {
      const r = cryptoRandom();
      expect(r).toBeGreaterThanOrEqual(0);
      expect(r).toBeLessThan(1);
    }
  });
});

describe("safety QR payload", () => {
  const number = vectors.vectors[0]!.number;
  it("round trips and detects mismatch", () => {
    const p = safetyQrPayload(number);
    expect(p).toBe("vault-safety:1:" + number.join(""));
    expect(checkQrPayload(number, p)).toBe(true);
    expect(checkQrPayload(number, p.slice(0, -1) + "x")).toBe(false);
    expect(checkQrPayload(number, "vault-safety:2:" + number.join(""))).toBe(false);
    expect(checkQrPayload(number, number.join(""))).toBe(false);
    expect(checkQrPayload(vectors.vectors[1]!.number, p)).toBe(false);
  });
});
