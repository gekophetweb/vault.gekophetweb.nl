import { describe, expect, it } from "vitest";
import vectorsJson from "../../test-vectors/seal.json";
import { DecryptError, fromB64url, fromUtf8, toB64url, utf8 } from "../../src/index.js";
import { fingerprint, generateKeyPair, openSealed, seal, sealWithEphemeral } from "../../src/crypto/seal.js";

const hex = (s: string): Uint8Array =>
  new Uint8Array((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));

describe("seal", () => {
  it("generates 32-byte keypairs", () => {
    const kp = generateKeyPair();
    expect(kp.publicKey.length).toBe(32);
    expect(kp.privateKey.length).toBe(32);
  });
  it("round-trips", async () => {
    const kp = generateKeyPair();
    const s = await seal(kp.publicKey, utf8("team key"), utf8("aad"));
    expect(s).toMatch(/^s1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(fromUtf8(await openSealed(kp, s, utf8("aad")))).toBe("team key");
  });
  it("wrong AAD, wrong key, flipped byte and unknown prefix throw DecryptError", async () => {
    const kp = generateKeyPair();
    const s = await seal(kp.publicKey, utf8("x"), utf8("a"));
    await expect(openSealed(kp, s, utf8("b"))).rejects.toBeInstanceOf(DecryptError);
    await expect(openSealed(generateKeyPair(), s, utf8("a"))).rejects.toBeInstanceOf(DecryptError);
    const [p, eph, iv, ct] = s.split(".");
    const bytes = fromB64url(ct!);
    bytes[0] = bytes[0]! ^ 1;
    await expect(openSealed(kp, `${p}.${eph}.${iv}.${toB64url(bytes)}`, utf8("a"))).rejects.toBeInstanceOf(DecryptError);
    await expect(openSealed(kp, `s2.${eph}.${iv}.${ct}`, utf8("a"))).rejects.toBeInstanceOf(DecryptError);
    await expect(openSealed(kp, "garbage", utf8("a"))).rejects.toBeInstanceOf(DecryptError);
  });
  it("rejects a low-order ephemeral key when opening", async () => {
    const kp = generateKeyPair();
    const s = await seal(kp.publicKey, utf8("x"), utf8("a"));
    const [p, , iv, ct] = s.split(".");
    await expect(
      openSealed(kp, `${p}.${toB64url(new Uint8Array(32))}.${iv}.${ct}`, utf8("a")),
    ).rejects.toBeInstanceOf(DecryptError);
  });
  it("two seals of the same input differ", async () => {
    const kp = generateKeyPair();
    expect(await seal(kp.publicKey, utf8("x"), utf8("a"))).not.toBe(await seal(kp.publicKey, utf8("x"), utf8("a")));
  });
  it("rejects low-order recipient keys", async () => {
    await expect(seal(new Uint8Array(32), utf8("x"), utf8("a"))).rejects.toThrow();
    await expect(
      seal(hex("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800"), utf8("x"), utf8("a")),
    ).rejects.toThrow();
  });
  it("fingerprints are 8 groups of 4 hex chars and match the vector", async () => {
    const fp = await fingerprint(hex(vectorsJson.fingerprint.publicKeyHex));
    expect(fp).toMatch(/^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
    expect(fp).toBe(vectorsJson.fingerprint.value);
    expect(vectorsJson.fingerprint.publicKeyHex).toBe("01".repeat(32));
  });
  it("matches test-vectors/seal.json", async () => {
    expect(vectorsJson.cases.length).toBe(3);
    for (const v of vectorsJson.cases) {
      const priv = hex(v.recipientPrivHex);
      const pub = hex(v.recipientPubHex);
      const aad = hex(v.aadHex);
      const pt = hex(v.plaintextHex);
      expect(await sealWithEphemeral(hex(v.ephPrivHex), hex(v.ivHex), pub, pt, aad)).toBe(v.sealed);
      expect(await openSealed({ publicKey: pub, privateKey: priv }, v.sealed, aad)).toEqual(pt);
    }
  });
});
