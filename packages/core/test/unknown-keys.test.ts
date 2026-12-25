import { describe, expect, it } from "vitest";
import { decryptItem, encrypt, encryptItem, forkedSave, generateKey, newItemPayload, utf8, wrapKey, type ItemPayload } from "../src/index.js";
import { MAX_UNKNOWN_BYTES, itemAad, itemKeyAad, parsePayload } from "../src/item.js";

const ID = "0190a0a0-0000-7000-8000-000000000001";
const accountKey = generateKey();

/** An item as an app that puts `json` in it as it is writes it. */
async function raw(json: string) {
  const itemKey = generateKey();
  return {
    wrappedItemKey: await wrapKey(accountKey, itemKey, itemKeyAad(ID)),
    payloadEnc: await encrypt(itemKey, utf8(json), itemAad(ID)),
  };
}
const read = async (json: string) => {
  const e = await raw(json);
  return decryptItem(accountKey, ID, e.wrappedItemKey, e.payloadEnc);
};
const base = { v: 1, type: "login", name: "Router", password: "pw", urls: [], fields: [], passwordHistory: [], favorite: false, editSeq: 3 };

describe("keys in an item that this app doesn't know (security review 2026-12-25, eighth round)", () => {
  it("are kept while small, wherever they are", async () => {
    const p = {
      ...base,
      passkeys: [{ id: "x".repeat(2000) }],
      urls: [{ url: "https://a.example", match: "domain", app: "nl.example" }],
      totp: { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30, icon: "i" },
      fields: [{ name: "a", value: "b", hidden: false, kind: "pin" }],
      passwordHistory: [{ password: "o", changedAt: "2026", by: "ann" }],
    };
    expect(await read(JSON.stringify(p))).toEqual(p);
    expect(newItemPayload(p as ItemPayload)).toEqual(p);
  });

  it("are dropped over 8 KB together, the largest first, and what an app knows stays", async () => {
    const p = {
      ...base,
      notes: "n".repeat(20_000),
      small: { a: 1 },
      pad: "A".repeat(20_000),
      fields: [{ name: "a", value: "b", hidden: false, pad: "A".repeat(9_000) }],
    };
    expect(await read(JSON.stringify(p))).toEqual({ ...base, notes: p.notes, small: { a: 1 }, fields: [{ name: "a", value: "b", hidden: false }] });
    // Many small ones count together.
    const many = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`k${i}`, i]));
    const got = await read(JSON.stringify({ ...base, ...many }));
    expect(JSON.stringify(got).length).toBeLessThan(JSON.stringify(base).length + MAX_UNKNOWN_BYTES + 100);
    expect(got).toMatchObject(base);
  });

  it("count at the size they are written at: 1e20 becomes 21 digits", async () => {
    const json = JSON.stringify(base).replace("{", `{"n":[${Array(1500).fill("1e20").join(",")}],`);
    expect(json.length).toBeLessThan(MAX_UNKNOWN_BYTES);
    expect(await read(json)).toEqual(base);
  });

  it("are dropped the same way on writing and reading, so a save reads back as it was made", async () => {
    const p = { ...base, b: "b".repeat(5_000), a: "a".repeat(5_000), c: 1 } as unknown as ItemPayload;
    const made = newItemPayload(p);
    expect(Object.keys(made).filter((k) => k.length === 1 && k !== "v")).toEqual(["b", "c"]);
    expect(newItemPayload(made)).toEqual(made);
    expect(parsePayload(p)).toEqual(made);
    const e = await encryptItem(accountKey, ID, p);
    const back = await decryptItem(accountKey, ID, e.wrappedItemKey, e.payloadEnc);
    expect(JSON.stringify(back)).toBe(JSON.stringify(made));
    // Reading isn't a save: no count, and no fork between a device that holds the row and one that gets it.
    expect(back.editSeq).toBe(3);
    expect(forkedSave(made, await read(JSON.stringify(p)))).toBe(false);
  });
});
