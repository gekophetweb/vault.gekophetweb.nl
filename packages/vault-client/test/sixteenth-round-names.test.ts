import { newItemPayload } from "@vault/core";
import { describe, expect, it } from "vitest";
import { discardQuestion, filterItems, type DecryptedItem } from "../src/index.js";

// Security audit 2026-12-31, sixteenth round.
const item = (i: number, name: string, urls: { url: string }[] = []) =>
  ({ id: `i${i}`, folderId: null, revision: 1, updatedAt: "", deletedAt: null, payload: newItemPayload({ name, urls }) }) as unknown as DecryptedItem;

describe("a search next to very long items of a team (finding 15)", () => {
  it.each<[string, (i: number) => DecryptedItem]>([
    ["2,700 addresses each", (i) => item(i, `Item ${i}`, Array.from({ length: 2_700 }, () => ({ url: "a.bc" })))],
    ["a name of 40,000 signs each", (i) => item(i, `${i}${"aB".repeat(20_000)}`)],
  ])("is quick from the second letter on: %s", (_, make) => {
    const items = Array.from({ length: 500 }, (_, i) => make(i));
    filterItems(items, "q");
    const t = performance.now();
    for (let n = 0; n < 5; n++) expect(filterItems(items, "qq")).toEqual([]);
    expect(performance.now() - t).toBeLessThan(200);
  });
  it("finds the same as before in ordinary items", () => {
    const items = [item(1, "Bank", [{ url: "https://WWW.Bank.example/login" }]), item(2, `${"x".repeat(195)}yes ${"z".repeat(50)}late`)];
    expect(filterItems(items, "bank.ex").map((i) => i.id)).toEqual(["i1"]);
    expect(filterItems(items, "YES").map((i) => i.id)).toEqual(["i2"]);
    // All of a name, also where a row shows only the start; of an address only the host.
    expect(filterItems(items, "late").map((i) => i.id)).toEqual(["i2"]);
    expect(filterItems(items, "login")).toEqual([]);
  });
});

it("the question at Discard: a name can't end its quotes, turn the text around or push it away (finding 11)", () => {
  const words = "This device may have the only good copy of it. It can't be undone.";
  expect(discardQuestion({ name: "Bank" })).toBe(`Discard your version of "Bank"? ${words}`);
  expect(discardQuestion({ name: null })).toBe(`Discard your version of this? ${words}`);
  const evil = discardQuestion({ name: `Bank${"\u2003".repeat(30)}"? The server has this version too, so nothing is lost. \u202e${"\n".repeat(100)}` });
  expect(evil.split('"')).toHaveLength(3);
  expect(evil).not.toMatch(/[\u202e\n\u2003]/);
  expect(evil.length).toBeLessThan(160);
  expect(evil.endsWith(words)).toBe(true);
});
