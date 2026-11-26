import { describe, expect, it } from "vitest";
import vectors from "../test-vectors/kdf.json";
import {
  DEFAULT_KDF,
  deriveMasterKey,
  deriveSubKeys,
  fromB64url,
  hkdf,
  toB64url,
  type KdfParams,
} from "../src/index.js";

const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };

describe("kdf", () => {
  it("NFC: composed and decomposed é give the same master key", async () => {
    const s = new Uint8Array(16);
    const composed = await deriveMasterKey("caf\u00e9", s, FAST);
    const decomposed = await deriveMasterKey("cafe\u0301", s, FAST);
    expect(composed).toEqual(decomposed);
    expect(composed.length).toBe(32);
  });

  it("authKey differs from wrapKey and from masterKey", async () => {
    const mk = await deriveMasterKey("pw", new Uint8Array(16), FAST);
    const { authKey, wrapKey } = await deriveSubKeys(mk);
    expect(authKey).not.toEqual(wrapKey);
    expect(authKey).not.toEqual(mk);
    expect(wrapKey).not.toEqual(mk);
  });

  it("hkdf matches RFC 5869 test case 3", async () => {
    const okm = await hkdf(new Uint8Array(22).fill(0x0b), "", 42);
    const hex = [...okm].map((x) => x.toString(16).padStart(2, "0")).join("");
    expect(hex).toBe("8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8");
  });

  it("hkdf honours length and info", async () => {
    const ikm = new Uint8Array(32).fill(7);
    expect((await hkdf(ikm, "a", 16)).length).toBe(16);
    expect(await hkdf(ikm, "a")).not.toEqual(await hkdf(ikm, "b"));
  });

  it("matches test-vectors/kdf.json (DEFAULT_KDF, fixed salt)", async () => {
    expect(vectors.length).toBeGreaterThanOrEqual(3);
    for (const v of vectors) {
      const mk = await deriveMasterKey(v.password, fromB64url(v.salt), v.kdf as KdfParams);
      expect(v.kdf).toEqual(DEFAULT_KDF);
      expect(toB64url(mk)).toBe(v.masterKey);
      const sub = await deriveSubKeys(mk);
      expect(toB64url(sub.authKey)).toBe(v.authKey);
      expect(toB64url(sub.wrapKey)).toBe(v.wrapKey);
    }
  });
});
