import { describe, expect, it } from "vitest";
import { newItemPayload } from "../src/item.js";
import { MAX_SAVE_COUNT, jumpedCount, nextCount, nextEditSeq, olderSave } from "../src/item.js";
import { olderFolderName, packFolderName, unpackFolderName } from "../src/folder.js";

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
    expect(first).toBe(2 ** 19);
    const a = newItemPayload({ name: "a", editSeq: first });
    const b = newItemPayload({ name: "b", editSeq: nextEditSeq(a) });
    // The later honest save is newer than the earlier one: a server serving `a` in place of `b` is caught.
    expect(olderSave(b, a)).toBe(true);
    expect(nextCount(MAX_SAVE_COUNT)).toBe(1);
  });
});

describe("a count that started again (security review 2026-12-23, third round)", () => {
  const of = (editSeq: number) => newItemPayload({ name: "x", editSeq });
  const top = MAX_SAVE_COUNT - 1;

  it("a save counted from 1 after one at the top is the newer of the two", () => {
    expect(olderSave(of(top), of(1))).toBe(false);
    expect(olderSave(of(1), of(top))).toBe(true);
    expect(olderFolderName({ name: "a", seq: top }, { name: "b", seq: 1 })).toBe(false);
    expect(olderFolderName({ name: "a", seq: 1 }, { name: "b", seq: top })).toBe(true);
  });

  it("the next save counts above the newest of its counts, also across the start", () => {
    expect(nextCount(1, top)).toBe(2);
    expect(nextCount(top, 1)).toBe(2);
    expect(nextCount(3, 9)).toBe(10);
  });
});

describe("a count planted anywhere (security review 2026-12-23, fourth round)", () => {
  const of = (editSeq: number) => newItemPayload({ name: "x", editSeq });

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
    expect(olderSave(of(again), of(MAX_SAVE_COUNT - 1))).toBe(true);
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
