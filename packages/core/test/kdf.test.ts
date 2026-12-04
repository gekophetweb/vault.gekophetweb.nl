import { afterEach, describe, expect, it } from "vitest";
import hkdfVector from "../test-vectors/hkdf.json";
import vectors from "../test-vectors/kdf.json";
import {
  DEFAULT_KDF,
  deriveMasterKey,
  deriveSubKeys,
  fromB64url,
  hkdf,
  KdfParamsError,
  setArgon2id,
  toB64url,
  type Argon2idFn,
  type KdfParams,
} from "../src/index.js";
import { defaultArgon2id } from "../src/crypto/kdf.js";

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
    const ikm = Uint8Array.from((hkdfVector.ikmHex.match(/../g) ?? []).map((h) => parseInt(h, 16)));
    const okm = await hkdf(ikm, hkdfVector.info, hkdfVector.length);
    const hex = [...okm].map((x) => x.toString(16).padStart(2, "0")).join("");
    expect(hex).toBe(hkdfVector.okmHex);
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
  }, 60_000);
});

describe("setArgon2id", () => {
  afterEach(() => setArgon2id(defaultArgon2id));

  it("routes deriveMasterKey through the injected function with NFC UTF-8 bytes", async () => {
    const calls: Parameters<Argon2idFn>[0][] = [];
    const out = new Uint8Array(32).fill(9);
    setArgon2id(async (args) => {
      calls.push(args);
      return out;
    });
    const salt = new Uint8Array(16).fill(1);
    const mk = await deriveMasterKey("café", salt, FAST);
    expect(mk).toBe(out);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      password: new TextEncoder().encode("café"),
      salt,
      memoryKiB: 1024,
      iterations: 1,
      parallelism: 1,
      hashLength: 32,
    });
  });

  it("restoring the default uses hash-wasm again", async () => {
    setArgon2id(async () => new Uint8Array(32));
    setArgon2id(defaultArgon2id);
    const salt = new Uint8Array(16).fill(3);
    const mk = await deriveMasterKey("pw", salt, FAST);
    const direct = await defaultArgon2id({
      password: new TextEncoder().encode("pw"),
      salt,
      memoryKiB: 1024,
      iterations: 1,
      parallelism: 1,
      hashLength: 32,
    });
    expect(mk).toEqual(direct);
  });
});

describe("deriveMasterKey validation", () => {
  afterEach(() => setArgon2id(defaultArgon2id));

  it("rejects an unknown algorithm", async () => {
    const bad = { ...FAST, alg: "pbkdf2" } as unknown as KdfParams;
    await expect(deriveMasterKey("pw", new Uint8Array(16), bad)).rejects.toBeInstanceOf(KdfParamsError);
  });

  it("rejects salts under 16 bytes", async () => {
    await expect(deriveMasterKey("pw", new Uint8Array(15), FAST)).rejects.toBeInstanceOf(KdfParamsError);
    await expect(deriveMasterKey("pw", new Uint8Array(16), FAST)).resolves.toHaveLength(32);
  });

  it("wraps implementation failures", async () => {
    setArgon2id(async () => {
      throw new Error("wasm exploded");
    });
    const err = await deriveMasterKey("pw", new Uint8Array(16), FAST).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KdfParamsError);
    expect((err as KdfParamsError).code).toBe("kdf_params");
  });

  it("DEFAULT_KDF is frozen", () => {
    expect(Object.isFrozen(DEFAULT_KDF)).toBe(true);
  });
});
