import { describe, expect, it } from "vitest";
import {
  DecryptError,
  decryptSpaceList,
  encrypt,
  encryptSpaceList,
  generateKey,
  mergeSpaceLists,
  utf8,
  type SpaceList,
} from "../src/index";

const list: SpaceList = {
  version: 3,
  entries: {
    a: { state: "known", kind: "personal", highestVersion: 2, at: "2026-01-01T00:00:00.000Z" },
    b: { state: "dropped", kind: "team", at: "2026-01-02T00:00:00.000Z" },
  },
};

describe("space list", () => {
  it("round trips", async () => {
    const key = generateKey();
    const enc = await encryptSpaceList(key, "u1", list);
    expect(await decryptSpaceList(key, "u1", enc)).toEqual(list);
  });

  it("wrong userId fails", async () => {
    const key = generateKey();
    const enc = await encryptSpaceList(key, "u1", list);
    await expect(decryptSpaceList(key, "u2", enc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("wrong key fails", async () => {
    const enc = await encryptSpaceList(generateKey(), "u1", list);
    await expect(decryptSpaceList(generateKey(), "u1", enc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("rejects junk", async () => {
    const key = generateKey();
    const enc = await encrypt(key, utf8(JSON.stringify({ version: "x" })), utf8("space-list:u1"));
    await expect(decryptSpaceList(key, "u1", enc)).rejects.toBeInstanceOf(DecryptError);
  });
});

describe("mergeSpaceLists", () => {
  const e = (state: "known" | "dropped", at: string, highestVersion?: number) => ({
    state,
    kind: "team" as const,
    at,
    ...(highestVersion === undefined ? {} : { highestVersion }),
  });

  it("merge: later at wins", () => {
    const a: SpaceList = { version: 1, entries: { x: e("dropped", "2026-01-01") } };
    const b: SpaceList = { version: 1, entries: { x: e("known", "2026-02-01") } };
    expect(mergeSpaceLists(a, b).entries.x?.state).toBe("known");
    expect(mergeSpaceLists(b, a).entries.x?.state).toBe("known");
  });

  it("merge: tie prefers dropped", () => {
    const a: SpaceList = { version: 1, entries: { x: e("known", "2026-01-01") } };
    const b: SpaceList = { version: 1, entries: { x: e("dropped", "2026-01-01") } };
    expect(mergeSpaceLists(a, b).entries.x?.state).toBe("dropped");
    expect(mergeSpaceLists(b, a).entries.x?.state).toBe("dropped");
  });

  it("merge: highestVersion is max", () => {
    const a: SpaceList = { version: 1, entries: { x: e("known", "2026-02-01", 2) } };
    const b: SpaceList = { version: 1, entries: { x: e("dropped", "2026-01-01", 5) } };
    expect(mergeSpaceLists(a, b).entries.x?.highestVersion).toBe(5);
    const c: SpaceList = { version: 1, entries: { x: e("known", "2026-01-01") } };
    expect(mergeSpaceLists(a, c).entries.x?.highestVersion).toBe(2);
    expect(mergeSpaceLists(c, c).entries.x).not.toHaveProperty("highestVersion");
  });

  it("merge: version is max+1", () => {
    expect(mergeSpaceLists({ version: 4, entries: {} }, { version: 7, entries: {} }).version).toBe(8);
  });

  it("merge keeps entries only in one side", () => {
    const a: SpaceList = { version: 1, entries: { x: e("known", "2026-01-01") } };
    const b: SpaceList = { version: 1, entries: { y: e("dropped", "2026-01-01") } };
    expect(Object.keys(mergeSpaceLists(a, b).entries).sort()).toEqual(["x", "y"]);
  });
});
