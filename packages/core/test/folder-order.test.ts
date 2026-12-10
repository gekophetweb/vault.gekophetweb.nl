import { describe, expect, it } from "vitest";
import { FOLDER_LAST_PREFIX, compareFolderNames } from "../src/index.js";

const sorted = (names: string[]) => [...names].sort(compareFolderNames);

describe("compareFolderNames", () => {
  it("the prefix is ~", () => {
    expect(FOLDER_LAST_PREFIX).toBe("~");
  });

  it("puts names starting with ~ after all others", () => {
    expect(sorted(["~Archive", "Work", "banking", "Zebra"])).toEqual(["banking", "Work", "Zebra", "~Archive"]);
  });

  it("sorts the ~ names among themselves by name, ignoring case", () => {
    expect(sorted(["~old", "~Archive", "Home", "~beta"])).toEqual(["Home", "~Archive", "~beta", "~old"]);
  });

  it("only a leading ~ counts", () => {
    expect(sorted(["a~b", "~z", "b"])).toEqual(["a~b", "b", "~z"]);
  });

  it("keeps the case-insensitive order for the other names", () => {
    expect(compareFolderNames("apple", "Apple")).toBe(0);
    expect(sorted(["beta", "Alpha"])).toEqual(["Alpha", "beta"]);
  });
});
