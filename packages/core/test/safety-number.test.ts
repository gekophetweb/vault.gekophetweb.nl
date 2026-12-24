import { describe, expect, it } from "vitest";
import vectors from "../test-vectors/safety-number.json";
import { checkGroups, checkQrPayload, cryptoRandom, halfIndex, pickGroups, safetyNumber, safetyQrPayload } from "../src/safety-number.js";

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

describe("safetyNumber", () => {
  it.each(vectors.vectors)("matches the frozen vector (%#)", async (v) => {
    const a = { userId: v.aUser, key: fromHex(v.aHex) };
    const b = { userId: v.bUser, key: fromHex(v.bHex) };
    expect(await safetyNumber(a, b)).toEqual(v.number);
    expect(await safetyNumber(b, a)).toEqual(v.number);
  });

  it("has one half per person: changing one key leaves the other person's six groups as they were", async () => {
    const a = { userId: "a", key: new Uint8Array(32).fill(1) };
    const b = { userId: "b", key: new Uint8Array(32).fill(2) };
    const c = { userId: "b", key: new Uint8Array(32).fill(3) };
    const ab = await safetyNumber(a, b);
    const ac = await safetyNumber(a, c);
    expect(halfIndex(a, b)).toBe(0);
    expect(halfIndex(b, a)).toBe(1);
    expect(ac.slice(0, 6)).toEqual(ab.slice(0, 6));
    expect(ac.slice(6)).not.toEqual(ab.slice(6));
  });

  it("salts each half with its owner's user id: the same key gives another half for another user", async () => {
    const key = new Uint8Array(32).fill(7);
    const other = { userId: "zzz", key: new Uint8Array(32).fill(9) };
    const one = await safetyNumber({ userId: "aaa", key }, other);
    const two = await safetyNumber({ userId: "aab", key }, other);
    expect(one.slice(0, 6)).not.toEqual(two.slice(0, 6));
    expect(one.slice(6)).toEqual(two.slice(6));
  });

  it("ties a half to the team and list it names, and only that half (L6)", async () => {
    const a = { userId: "a", key: new Uint8Array(32).fill(1) };
    const b = { userId: "b", key: new Uint8Array(32).fill(2) };
    const plain = await safetyNumber(a, b);
    const at = (teamId: string, seq: number) => safetyNumber({ ...a, list: { teamId, seq } }, b);
    const four = await at("t1", 4);
    expect(await at("T1", 4)).toEqual(four);
    expect(await safetyNumber(b, { ...a, list: { teamId: "t1", seq: 4 } })).toEqual(four);
    for (const other of [plain, await at("t1", 5), await at("t2", 4)]) {
      expect(four.slice(0, 6)).not.toEqual(other.slice(0, 6));
      expect(four.slice(6)).toEqual(other.slice(6));
    }
  });

  it("is 12 groups of 5 digits", async () => {
    const v = vectors.vectors[0]!;
    const n = await safetyNumber({ userId: v.aUser, key: fromHex(v.aHex) }, { userId: v.bUser, key: fromHex(v.bHex) });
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
  it("takes any number of distinct picks: 4, or all 12", () => {
    const four = [0, 3, 7, 11];
    expect(checkGroups(number, four, four.map((i) => number[i]!))).toBe(true);
    expect(checkGroups(number, four, [number[0]!, number[3]!, number[7]!, number[10]!])).toBe(false);
    const all = number.map((_, i) => i);
    expect(checkGroups(number, all, [...number])).toBe(true);
    const oneOff = [...number];
    oneOff[5] = oneOff[5]!.slice(0, 4) + ((Number(oneOff[5]![4]) + 1) % 10);
    expect(checkGroups(number, all, oneOff)).toBe(false);
  });
  it("refuses a length mismatch, no picks, a repeated pick, or an index out of range", () => {
    expect(checkGroups(number, [2, 9], [number[2]!])).toBe(false);
    expect(checkGroups(number, [2, 9], [number[2]!, number[9]!, number[0]!])).toBe(false);
    expect(checkGroups(number, [], [])).toBe(false);
    expect(checkGroups(number, [2, 2], [number[2]!, number[2]!])).toBe(false);
    expect(checkGroups(number, [2, 12], [number[2]!, "00000"])).toBe(false);
    expect(checkGroups(number, [2, -1], [number[2]!, "00000"])).toBe(false);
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
    expect(Math.max(c!, d!)).toBeLessThanOrEqual(11);
  });
  it("with a half given, asks only from it, at most 6", () => {
    for (let i = 0; i < 300; i++) {
      expect(pickGroups(Math.random, 4, 1).every((g) => g >= 6 && g <= 11)).toBe(true);
      expect(pickGroups(Math.random, 6, 0).sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5]);
    }
    expect(() => pickGroups(Math.random, 7, 0)).toThrow(RangeError);
  });

  it("asks from both halves: an even n splits evenly, an odd one by at most one", () => {
    for (let i = 0; i < 300; i++) {
      for (const n of [2, 4, 8, 12, 3]) {
        const got = pickGroups(Math.random, n);
        const lo = got.filter((g) => g < 6).length;
        expect(Math.abs(lo - (n - lo))).toBeLessThanOrEqual(n % 2);
      }
    }
  });

  it("picks n distinct groups: two by default, 4, or all 12", () => {
    expect(pickGroups(Math.random)).toHaveLength(2);
    for (let i = 0; i < 300; i++) {
      const four = pickGroups(Math.random, 4);
      expect(four).toHaveLength(4);
      expect(new Set(four).size).toBe(4);
      for (const n of four) expect(n >= 0 && n <= 11 && Number.isInteger(n)).toBe(true);
    }
    expect([...pickGroups(Math.random, 12)].sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(pickGroups(() => 0, 4)).toEqual([0, 1, 6, 7]);
    const high = pickGroups(() => 0.9999999999, 12);
    expect(new Set(high).size).toBe(12);
  });
  it("every group can be picked", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 500; i++) for (const n of pickGroups(Math.random, 2)) seen.add(n);
    expect(seen.size).toBe(12);
  });
  it("refuses a count outside 1..12", () => {
    for (const n of [0, 13, 2.5, -1]) expect(() => pickGroups(Math.random, n)).toThrow(RangeError);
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
  it("holds one half only, round trips and detects mismatch", () => {
    const p = safetyQrPayload(number, 1);
    expect(p).toBe("vault-safety:4:" + number.slice(6).join(""));
    expect(safetyQrPayload(number, 0)).toBe("vault-safety:4:" + number.slice(0, 6).join(""));
    expect(checkQrPayload(number, 1, p)).toBe(true);
    // The other half, a changed digit, the whole number, an older format or another number never pass.
    expect(checkQrPayload(number, 0, p)).toBe(false);
    expect(checkQrPayload(number, 1, p.slice(0, -1) + "x")).toBe(false);
    expect(checkQrPayload(number, 1, "vault-safety:4:" + number.join(""))).toBe(false);
    expect(checkQrPayload(number, 1, "vault-safety:3:" + number.join(""))).toBe(false);
    expect(checkQrPayload(number, 1, number.slice(6).join(""))).toBe(false);
    expect(checkQrPayload(vectors.vectors[1]!.number, 1, p)).toBe(false);
  });
});

describe("a check with someone already in the list (security review 2026-12-24, fifth round)", () => {
  const me = { userId: "0190a0a0-0000-7000-8000-0000000000b2", key: new Uint8Array(32).fill(2) };
  const admin = { userId: "0190a0a0-0000-7000-8000-0000000000a1", key: new Uint8Array(32).fill(1) };
  const list = { teamId: "0190a0a0-0000-7000-8000-0000000000f1", seq: 4 };

  it("never has the digits of a confirmation, of another list (also with the same number) or of a check without one; the other half stays", async () => {
    const halves = await Promise.all(
      [undefined, list, { ...list, hash: "h1" }, { ...list, seq: 5, hash: "h1" }, { ...list, hash: "h2" }].map(async (l) => {
        const n = await safetyNumber(me, l ? { ...admin, list: l } : admin);
        return { admin: n.slice(0, 6).join(), mine: n.slice(6).join() };
      }),
    );
    expect(new Set(halves.map((h) => h.admin)).size).toBe(5);
    expect(new Set(halves.map((h) => h.mine)).size).toBe(1);
  });
});
