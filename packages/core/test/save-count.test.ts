import { describe, expect, it } from "vitest";
import { newItemPayload } from "../src/item.js";
import { nextEditSeq, olderSave } from "../src/item.js";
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
