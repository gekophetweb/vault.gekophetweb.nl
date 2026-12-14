import { describe, expect, it } from "vitest";
import vectorsJson from "../../test-vectors/aead.json";
import {
  DecryptError,
  EncodingError,
  decrypt,
  encrypt,
  fromB64url,
  VaultError,
  fromUtf8,
  generateKey,
  generateKeyPair,
  sealTeamKey,
  toB64url,
  unwrapKey,
  utf8,
  wrapKey,
} from "../../src/index.js";
import { encryptWithIv } from "../../src/crypto/aead.js";

const hex = (s: string): Uint8Array =>
  new Uint8Array((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));

describe("encoding", () => {
  it("round-trips b64url without padding", () => {
    for (let n = 0; n < 10; n++) {
      const b = new Uint8Array(n).map((_, i) => (i * 37 + 250) & 0xff);
      const s = toB64url(b);
      expect(s).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(fromB64url(s)).toEqual(b);
    }
  });
  it("rejects bad b64url", () => {
    for (const bad of ["ab=", "a+b/", "a", "ab cd", "ab\n"]) {
      expect(() => fromB64url(bad)).toThrow(EncodingError);
    }
  });
  it("rejects non-canonical trailing bits", () => {
    expect(() => fromB64url("AB")).toThrow(EncodingError);
    expect(fromB64url("AA")).toEqual(new Uint8Array([0]));
  });
  it("round-trips utf8", () => {
    expect(fromUtf8(utf8("héllo ✓ 😀"))).toBe("héllo ✓ 😀");
  });
});

describe("aead", () => {
  it("round-trips", async () => {
    const k = generateKey();
    expect(k.length).toBe(32);
    const e = await encrypt(k, utf8("hello"), utf8("item:1"));
    expect(e).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(fromUtf8(await decrypt(k, e, utf8("item:1")))).toBe("hello");
  });
  it("wrong key → DecryptError", async () => {
    const e = await encrypt(generateKey(), utf8("x"));
    await expect(decrypt(generateKey(), e)).rejects.toBeInstanceOf(DecryptError);
  });
  it("flipped ciphertext byte → DecryptError", async () => {
    const k = generateKey();
    const e = await encrypt(k, utf8("hello world"));
    const [v, iv, ct] = e.split(".");
    const bytes = fromB64url(ct!);
    bytes[0] = bytes[0]! ^ 1;
    await expect(decrypt(k, `${v}.${iv}.${toB64url(bytes)}`)).rejects.toBeInstanceOf(DecryptError);
  });
  it("different AAD → DecryptError", async () => {
    const k = generateKey();
    const e = await encrypt(k, utf8("x"), utf8("a"));
    await expect(decrypt(k, e, utf8("b"))).rejects.toBeInstanceOf(DecryptError);
    await expect(decrypt(k, e)).rejects.toBeInstanceOf(DecryptError);
  });
  it("malformed or unknown version → DecryptError", async () => {
    const k = generateKey();
    const good = await encrypt(k, utf8("x"));
    const [, iv, ct] = good.split(".");
    const bad = [
      "v2.x.y",
      "garbage",
      "",
      `v1.${iv}`,
      `v1.${iv}.${ct}.extra`,
      `v1.!!!!.${ct}`,
      `v1.${toB64url(new Uint8Array(8))}.${ct}`,
      `v1.${iv}.=`,
    ];
    for (const b of bad) {
      await expect(decrypt(k, b)).rejects.toBeInstanceOf(DecryptError);
    }
  });
  it("requires 32-byte keys", async () => {
    const short = new Uint8Array(16);
    const iv = new Uint8Array(12);
    await expect(encrypt(short, utf8("x"))).rejects.toThrow("AES-256-GCM requires a 32-byte key");
    const err = await encrypt(short, utf8("x")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VaultError);
    expect((err as VaultError).code).toBe("key_length");
    await expect(encryptWithIv(short, iv, utf8("x"))).rejects.toThrow("AES-256-GCM requires a 32-byte key");
    const e = await encrypt(generateKey(), utf8("x"));
    await expect(decrypt(short, e)).rejects.toBeInstanceOf(DecryptError);
  });
  it("two encryptions of same input differ (random IV)", async () => {
    const k = generateKey();
    expect(await encrypt(k, utf8("x"))).not.toBe(await encrypt(k, utf8("x")));
  });
  it("wrapKey/unwrapKey round-trip", async () => {
    const w = generateKey();
    const k = generateKey();
    const e = await wrapKey(w, k, utf8("wrap"));
    expect(await unwrapKey(w, e, utf8("wrap"))).toEqual(k);
    await expect(unwrapKey(w, e, utf8("other"))).rejects.toBeInstanceOf(DecryptError);
  });
  it("matches test-vectors/aead.json", async () => {
    const vectors = vectorsJson as { keyHex: string; ivHex: string; plaintextHex: string; aadHex: string; enc: string }[];
    expect(vectors.length).toBe(3);
    for (const v of vectors) {
      const key = hex(v.keyHex);
      const aad = hex(v.aadHex);
      expect(await encryptWithIv(key, hex(v.ivHex), hex(v.plaintextHex), aad)).toBe(v.enc);
      expect(await decrypt(key, v.enc, aad)).toEqual(hex(v.plaintextHex));
    }
  });

  it("refuses a wiped (all-zero) key, to encrypt with or to wrap", async () => {
    const wiped = new Uint8Array(32);
    const refused = { code: "key_wiped" };
    await expect(encrypt(wiped, utf8("secret"))).rejects.toMatchObject(refused);
    await expect(wrapKey(generateKey(), wiped, utf8("aad"))).rejects.toMatchObject(refused);
    await expect(sealTeamKey(wiped, generateKeyPair().publicKey, { teamId: "t", keyVersion: 1 }, "u")).rejects.toMatchObject(refused);
  });
});
