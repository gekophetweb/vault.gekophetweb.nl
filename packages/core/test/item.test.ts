import { describe, expect, it } from "vitest";
import {
  DecryptError,
  ItemPayloadSchema,
  TotpConfigSchema,
  UnsupportedPayloadError,
  VaultError,
  decryptFolderName,
  decryptItem,
  encrypt,
  encryptFolderName,
  encryptItem,
  generateKey,
  newItemPayload,
  reencryptItem,
  unwrapKey,
  utf8,
  withPasswordChange,
  wrapKey,
} from "../src/index.js";

describe("ItemPayloadSchema", () => {
  it("applies defaults via newItemPayload", () => {
    const p = newItemPayload({ name: "Site" });
    expect(p).toEqual({
      v: 1,
      type: "login",
      name: "Site",
      urls: [],
      fields: [],
      passwordHistory: [],
      favorite: false,
    });
  });

  it("defaults url match to domain", () => {
    const p = newItemPayload({ name: "x", urls: [{ url: "example.com" }] });
    expect(p.urls[0]!.match).toBe("domain");
  });

  it("accepts an item with only totp and no password", () => {
    const r = ItemPayloadSchema.safeParse({ name: "t", totp: { secret: "JBSWY3DPEHPK3PXP" } });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.totp).toMatchObject({ algorithm: "SHA1", digits: 6, period: 30 });
      expect(r.data.password).toBeUndefined();
    }
  });

  it("rejects an invalid url match value", () => {
    const r = ItemPayloadSchema.safeParse({ name: "x", urls: [{ url: "a.com", match: "regex" }] });
    expect(r.success).toBe(false);
  });

  it("rejects empty url strings and bad totp", () => {
    expect(ItemPayloadSchema.safeParse({ name: "x", urls: [{ url: "" }] }).success).toBe(false);
    expect(TotpConfigSchema.safeParse({ secret: "" }).success).toBe(false);
    expect(TotpConfigSchema.safeParse({ secret: "JBSWY3DPEHPK3PXP", digits: 9 }).success).toBe(false);
    expect(TotpConfigSchema.safeParse({ secret: "JBSWY3DPEHPK3PXP", period: 0 }).success).toBe(false);
    expect(TotpConfigSchema.safeParse({ secret: "JBSWY3DPEHPK3PXP", algorithm: "MD5" }).success).toBe(false);
  });
});

describe("item encryption", () => {
  const payload = newItemPayload({
    name: "Bank",
    username: "me",
    password: "p@ss",
    urls: [{ url: "https://bank.example", match: "host" }],
    notes: "n",
  });

  it("round trips", async () => {
    const accountKey = generateKey();
    const { wrappedItemKey, payloadEnc } = await encryptItem(accountKey, "a", payload);
    expect(await decryptItem(accountKey, "a", wrappedItemKey, payloadEnc)).toEqual(payload);
  });

  it("uses a fresh item key each time", async () => {
    const accountKey = generateKey();
    const a = await encryptItem(accountKey, "a", payload);
    const b = await encryptItem(accountKey, "a", payload);
    const ka = await unwrapKey(accountKey, a.wrappedItemKey, utf8("item-key:a"));
    const kb = await unwrapKey(accountKey, b.wrappedItemKey, utf8("item-key:a"));
    expect(ka).not.toEqual(kb);
  });

  it("rejects decrypting under a different itemId", async () => {
    const accountKey = generateKey();
    const { wrappedItemKey, payloadEnc } = await encryptItem(accountKey, "a", payload);
    await expect(decryptItem(accountKey, "b", wrappedItemKey, payloadEnc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("rejects the wrong account key and swapped payload", async () => {
    const accountKey = generateKey();
    const one = await encryptItem(accountKey, "a", payload);
    const two = await encryptItem(accountKey, "a", { ...payload, name: "Other" });
    await expect(decryptItem(generateKey(), "a", one.wrappedItemKey, one.payloadEnc)).rejects.toBeInstanceOf(DecryptError);
    await expect(decryptItem(accountKey, "a", one.wrappedItemKey, two.payloadEnc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("reencryptItem reuses the item key", async () => {
    const accountKey = generateKey();
    const { wrappedItemKey } = await encryptItem(accountKey, "a", payload);
    const edited = { ...payload, name: "Edited" };
    const re = await reencryptItem(accountKey, "a", wrappedItemKey, edited);
    expect(re.wrappedItemKey).toBe(wrappedItemKey);
    expect(await decryptItem(accountKey, "a", re.wrappedItemKey, re.payloadEnc)).toEqual(edited);
  });

  it("schema mismatch or bad JSON yields DecryptError invalid payload", async () => {
    const accountKey = generateKey();
    const itemKey = generateKey();
    const wrapped = await wrapKey(accountKey, itemKey, utf8("item-key:a"));
    for (const text of ['{"nope":1}', "not json"]) {
      const enc = await encrypt(itemKey, utf8(text), utf8("item:a"));
      const err = await decryptItem(accountKey, "a", wrapped, enc).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DecryptError);
      expect((err as Error).message).toBe("invalid payload");
    }
  });
});

describe("item AAD and validation", () => {
  it("rejects a payload encrypted with a different item AAD", async () => {
    const accountKey = generateKey();
    const itemKey = generateKey();
    const wrapped = await wrapKey(accountKey, itemKey, utf8("item-key:a"));
    const enc = await encrypt(itemKey, utf8(JSON.stringify(newItemPayload({ name: "x" }))), utf8("item:b"));
    await expect(decryptItem(accountKey, "a", wrapped, enc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("validates the payload on encrypt", async () => {
    const accountKey = generateKey();
    const bad = { name: 5 } as never;
    const e1 = await encryptItem(accountKey, "a", bad).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(VaultError);
    expect((e1 as VaultError).code).toBe("invalid_payload");
    const { wrappedItemKey } = await encryptItem(accountKey, "a", newItemPayload({ name: "x" }));
    const e2 = await reencryptItem(accountKey, "a", wrappedItemKey, bad).catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(VaultError);
    expect((e2 as VaultError).code).toBe("invalid_payload");
  });
});

describe("forward compatibility", () => {
  const future = {
    name: "Future",
    password: "old",
    shinyNewKey: { deep: [1, 2, 3] },
    urls: [{ url: "https://a.example", match: "host" as const, icon: "a.png" }],
    totp: { secret: "JBSWY3DPEHPK3PXP", steamStyle: true },
    fields: [{ name: "pin", value: "1234", hidden: true, group: "g1" }],
  };

  async function sealRaw(accountKey: Uint8Array, itemId: string, json: string) {
    const itemKey = generateKey();
    const wrapped = await wrapKey(accountKey, itemKey, utf8("item-key:" + itemId));
    const enc = await encrypt(itemKey, utf8(json), utf8("item:" + itemId));
    return { wrapped, enc };
  }

  it("keeps unknown keys through encrypt -> decrypt -> withPasswordChange -> reencrypt -> decrypt", async () => {
    const accountKey = generateKey();
    const p = newItemPayload(future);
    const first = await encryptItem(accountKey, "a", p);
    const d1 = await decryptItem(accountKey, "a", first.wrappedItemKey, first.payloadEnc);
    const edited = withPasswordChange(d1, { ...d1, password: "new" }, new Date("2026-01-01T00:00:00.000Z"));
    const second = await reencryptItem(accountKey, "a", first.wrappedItemKey, edited);
    const d2 = await decryptItem(accountKey, "a", second.wrappedItemKey, second.payloadEnc);
    expect(d2.password).toBe("new");
    expect(d2.shinyNewKey).toEqual({ deep: [1, 2, 3] });
    expect(d2.urls[0]!.icon).toBe("a.png");
    expect(d2.totp!.steamStyle).toBe(true);
    expect(d2.fields[0]!.group).toBe("g1");
    expect(d2.passwordHistory).toHaveLength(1);
  });

  it("v: 2 throws UnsupportedPayloadError, not DecryptError", async () => {
    const accountKey = generateKey();
    const { wrapped, enc } = await sealRaw(accountKey, "a", JSON.stringify({ v: 2, name: "x" }));
    const err = await decryptItem(accountKey, "a", wrapped, enc).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsupportedPayloadError);
    expect(err).not.toBeInstanceOf(DecryptError);
    expect((err as UnsupportedPayloadError).code).toBe("unsupported_payload");
  });

  it("type: card throws UnsupportedPayloadError", async () => {
    const accountKey = generateKey();
    const { wrapped, enc } = await sealRaw(accountKey, "a", JSON.stringify({ type: "card", name: "x" }));
    await expect(decryptItem(accountKey, "a", wrapped, enc)).rejects.toBeInstanceOf(UnsupportedPayloadError);
  });

  it("corrupt JSON is still DecryptError", async () => {
    const accountKey = generateKey();
    const { wrapped, enc } = await sealRaw(accountKey, "a", "{oops");
    await expect(decryptItem(accountKey, "a", wrapped, enc)).rejects.toBeInstanceOf(DecryptError);
  });
});

describe("withPasswordChange", () => {
  it("pushes the old password when the password is cleared", () => {
    const now = new Date("2026-01-02T03:04:05.000Z");
    const prev = newItemPayload({ name: "x", password: "old" });
    const out = withPasswordChange(prev, { ...prev, password: undefined }, now);
    expect(out.passwordHistory).toEqual([{ password: "old", changedAt: now.toISOString() }]);
  });

  const now = new Date("2026-01-02T03:04:05.000Z");

  it("pushes the old password newest first with ISO timestamp", () => {
    const prev = newItemPayload({ name: "x", password: "old" });
    const out = withPasswordChange(prev, { ...prev, password: "new" }, now);
    expect(out.password).toBe("new");
    expect(out.passwordHistory).toEqual([{ password: "old", changedAt: now.toISOString() }]);
    const out2 = withPasswordChange(out, { ...out, password: "newer" }, now);
    expect(out2.passwordHistory.map((h) => h.password)).toEqual(["new", "old"]);
  });

  it("does not change history when password is unchanged", () => {
    const prev = newItemPayload({ name: "x", password: "same" });
    const out = withPasswordChange(prev, { ...prev, name: "y" }, now);
    expect(out.passwordHistory).toEqual([]);
    expect(out.name).toBe("y");
  });

  it("skips the push when there was no previous password", () => {
    const prev = newItemPayload({ name: "x" });
    const out = withPasswordChange(prev, { ...prev, password: "first" }, now);
    expect(out.passwordHistory).toEqual([]);
  });

  it("caps history at 10", () => {
    let cur = newItemPayload({ name: "x", password: "p0" });
    for (let i = 1; i <= 15; i++) cur = withPasswordChange(cur, { ...cur, password: `p${i}` }, now);
    expect(cur.passwordHistory).toHaveLength(10);
    expect(cur.passwordHistory[0]!.password).toBe("p14");
    expect(cur.passwordHistory[9]!.password).toBe("p5");
  });
});

describe("folder names", () => {
  it("round trips", async () => {
    const k = generateKey();
    const enc = await encryptFolderName(k, "f1", "Personal ✓");
    expect(await decryptFolderName(k, "f1", enc)).toBe("Personal ✓");
  });

  it("rejects a folder id swap", async () => {
    const k = generateKey();
    const enc = await encryptFolderName(k, "f1", "Personal");
    await expect(decryptFolderName(k, "f2", enc)).rejects.toBeInstanceOf(DecryptError);
  });
});

describe("a payload nested deeper than any app writes (security review 2026-12-25, seventh round)", () => {
  const key = generateKey();
  const id = "0190a0a0-0000-7000-8000-000000000001";
  /** `n` objects or lists inside each other: comparing, copying or exporting those runs out of stack. */
  const deep = (n: number, open = '{"0":', close = "}") => open.repeat(n) + "1" + close.repeat(n);
  async function sealed(json: string) {
    const itemKey = generateKey();
    return { wrapped: await wrapKey(key, itemKey, utf8("item-key:" + id)), enc: await encrypt(itemKey, utf8(json), utf8("item:" + id)) };
  }
  const read = async (json: string) => {
    const s = await sealed(json);
    return decryptItem(key, id, s.wrapped, s.enc);
  };

  it("is unreadable, wherever the nesting is", async () => {
    for (const json of [
      `{"name":"P","x":${deep(4000)}}`,
      `{"name":"P","x":${deep(4000, "[", "]")}}`,
      `{"name":"P","x":${deep(40)}}`,
      `{"name":"P","urls":[{"url":"https://a.example","x":${deep(2600)}}]}`,
      `{"name":"P","totp":{"secret":"AAAA","x":${deep(2600)}}}`,
    ]) {
      await expect(read(json)).rejects.toBeInstanceOf(DecryptError);
    }
  });

  it("isn't written either", async () => {
    const x = JSON.parse(deep(4000)) as unknown;
    await expect(encryptItem(key, id, { ...newItemPayload({ name: "P" }), x })).rejects.toBeInstanceOf(VaultError);
  });

  it("what a newer app may add, a few levels deep, stays readable and is kept", async () => {
    const p = await read(`{"name":"P","x":${deep(20)}}`);
    expect(JSON.stringify((p as Record<string, unknown>).x)).toBe(deep(20));
  });
});
