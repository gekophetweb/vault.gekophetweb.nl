import { describe, expect, it } from "vitest";
import { newItemPayload } from "../src/item.js";
import { MAX_SAVE_COUNT, forkedSave, jumpedCount, nextCount, nextEditSeq, olderSave } from "../src/item.js";
import { forkedFolderName, olderFolderName, packFolderName, unpackFolderName } from "../src/folder.js";

describe("item save count", () => {
  const at = (editSeq?: number) => ({ ...newItemPayload({ name: "x" }), ...(editSeq === undefined ? {} : { editSeq }) });

  it("counts up from the save it is built on", () => {
    expect(nextEditSeq(null)).toBe(1);
    expect(nextEditSeq(at(4))).toBe(5);
  });

  it("an uncounted copy is older than any counted one; with nothing held, nothing is older (seventh review)", () => {
    expect(olderSave(at(3), at(2))).toBe(true);
    expect(olderSave(at(3), at(3))).toBe(false);
    expect(olderSave(at(3), at(4))).toBe(false);
    expect(olderSave(at(3), at())).toBe(true);
    expect(olderSave(at(), at(1))).toBe(false);
    expect(olderSave(at(), at())).toBe(false);
  });
});

describe("folder name save count", () => {
  it("packs a counted name, and reads an uncounted one (older apps) as a name with no count", () => {
    expect(unpackFolderName(packFolderName({ name: "Work", seq: 3 }))).toEqual({ name: "Work", seq: 3 });
    expect(packFolderName({ name: "Work" })).toBe("Work");
    expect(unpackFolderName("Work")).toEqual({ name: "Work" });
  });

  it("anything else after the mark is shown as it is", () => {
    for (const s of ["\u0001nope", "\u0001{\"n\":1,\"s\":2}", "\u0001{\"n\":\"a\",\"s\":-1}", "\u0001{\"n\":\"a\",\"s\":1.5}"]) {
      expect(unpackFolderName(s)).toEqual({ name: s });
    }
  });

  it("older: held counted and served lower or uncounted", () => {
    expect(olderFolderName({ name: "a", seq: 2 }, { name: "b", seq: 1 })).toBe(true);
    expect(olderFolderName({ name: "a", seq: 2 }, { name: "b" })).toBe(true);
    expect(olderFolderName({ name: "a", seq: 2 }, { name: "b", seq: 2 })).toBe(false);
    expect(olderFolderName({ name: "a" }, { name: "b", seq: 1 })).toBe(false);
  });
});

describe("save counts at the top (eighth review)", () => {
  it("a count above MAX_SAVE_COUNT is no count: never newer than a real one, and the next save stays a safe integer", () => {
    const huge = newItemPayload({ name: "x", editSeq: Number.MAX_SAFE_INTEGER });
    const real = newItemPayload({ name: "y", editSeq: 5 });
    expect(olderSave(real, huge)).toBe(true);
    expect(olderSave(huge, real)).toBe(false);
    expect(nextEditSeq(huge)).toBe(1);
    const top = newItemPayload({ name: "z", editSeq: MAX_SAVE_COUNT });
    expect(nextEditSeq(top)).toBe(1);
    expect(() => newItemPayload({ ...top, editSeq: nextEditSeq(top) })).not.toThrow();
    expect(olderFolderName({ name: "a", seq: 3 }, { name: "b", seq: Number.MAX_SAFE_INTEGER })).toBe(true);
    expect(nextCount(Number.MAX_SAFE_INTEGER, 7)).toBe(8);
  });

  it("a member's count just below the top doesn't freeze the count: the next saves count on from a new start (ninth review)", () => {
    const planted = newItemPayload({ name: "m", editSeq: MAX_SAVE_COUNT - 1 });
    const first = nextEditSeq(planted);
    expect(first).toBe(2 ** 20);
    const a = newItemPayload({ name: "a", editSeq: first });
    const b = newItemPayload({ name: "b", editSeq: nextEditSeq(a) });
    // A server serving `a` in place of `b` is caught: both are kept, and it is told.
    expect(forkedSave(b, a)).toBe(true);
    expect(forkedSave(b, { ...b, editSeq: first })).toBe(false);
    expect(nextCount(MAX_SAVE_COUNT)).toBe(1);
  });
});

describe("a count that started again (security review 2026-12-23, third round)", () => {
  const of = (editSeq: number) => newItemPayload({ name: `x${editSeq}`, editSeq });
  const top = MAX_SAVE_COUNT - 1;

  it("a save counted from 1 (older apps) and one at the top: either can be the later, so both are kept", () => {
    for (const [h, s] of [[top, 1], [1, top]] as const) {
      expect(olderSave(of(h), of(s))).toBe(false);
      expect(forkedSave(of(h), of(s))).toBe(true);
      expect(olderFolderName({ name: "a", seq: h }, { name: "b", seq: s })).toBe(false);
      expect(forkedFolderName({ name: "a", seq: h }, { name: "b", seq: s })).toBe(true);
    }
  });

  it("the next save counts above the newest of its counts, also across the start", () => {
    expect(nextCount(1, top)).toBe(2 ** 20);
    expect(nextCount(top, 1)).toBe(2 ** 20);
    expect(nextCount(2 ** 20 + 4, top)).toBe(2 ** 20 + 5);
    expect(nextCount(3, 9)).toBe(10);
  });
});

describe("counts no app reaches by itself (review of the fourth round)", () => {
  const of = (editSeq: number) => newItemPayload({ name: `x${editSeq}`, editSeq });

  it("never older than ordinary ones, whatever was planted", () => {
    for (const planted of [2 ** 20 - 1, 2 ** 51, MAX_SAVE_COUNT - 2 ** 20 - 1, MAX_SAVE_COUNT - 1]) {
      const next = nextCount(planted);
      expect(olderSave(of(1), of(next))).toBe(false);
      expect(nextCount(next)).toBeGreaterThan(next);
    }
  });

  it("among themselves a lower one is another save, not an older one; an ordinary one is still older", () => {
    expect(olderSave(of(2 ** 51), of(2 ** 20 + 3))).toBe(false);
    expect(forkedSave(of(2 ** 51), of(2 ** 20 + 3))).toBe(true);
    expect(olderSave(of(2 ** 51), of(4))).toBe(true);
    expect(forkedSave(of(2 ** 51), of(4))).toBe(false);
    expect(forkedFolderName({ name: "a", seq: 2 ** 51 }, { name: "b", seq: 2 ** 20 })).toBe(true);
  });
});

describe("a count planted anywhere (security review 2026-12-23, fourth round)", () => {
  const of = (editSeq: number) => newItemPayload({ name: `x${editSeq}`, editSeq });

  it("halfway round: every later save stays newer than the first ones", () => {
    let count = 2 ** 51 - 1;
    for (let n = 0; n < 3; n++) {
      count = nextCount(count);
      expect(olderSave(of(count), of(1))).toBe(true);
      expect(olderSave(of(1), of(count))).toBe(false);
    }
  });

  it("just below the top: the count starts again above every honest count there was", () => {
    const again = nextCount(MAX_SAVE_COUNT - 1);
    expect(forkedSave(of(again), of(MAX_SAVE_COUNT - 1))).toBe(true);
    expect(forkedSave(of(MAX_SAVE_COUNT - 1), of(again))).toBe(true);
    for (const old of [1, 5, 10_000]) expect(olderSave(of(old), of(again))).toBe(false);
    expect(olderSave(of(again), of(10_000))).toBe(true);
  });

  it("a jump no honest app makes is told apart from many saves at once", () => {
    expect(jumpedCount(1, 2 ** 51 - 1)).toBe(true);
    expect(jumpedCount(undefined, 2 ** 51 - 1)).toBe(true);
    expect(jumpedCount(1, 10_000)).toBe(false);
    expect(jumpedCount(2 ** 51, 2 ** 51 + 3)).toBe(false);
    expect(jumpedCount(5, 1)).toBe(false);
    expect(jumpedCount(MAX_SAVE_COUNT - 1, nextCount(MAX_SAVE_COUNT - 1))).toBe(false);
  });
});
