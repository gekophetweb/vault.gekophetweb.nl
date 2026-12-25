import { describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import vectors from "../test-vectors/sign-keys.json";
import {
  DecryptError,
  createSignKeys,
  fromB64url,
  generateKey,
  generateKeyPair,
  openSignKeys,
  signEncryptionKey,
  signKeyHash,
  signTeamChange,
  toB64url,
  verifyEncryptionKey,
  verifyTeamChange,
} from "../src/index.js";

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

describe("sign keys", () => {
  it("createSignKeys -> openSignKeys round-trips", async () => {
    const ak = generateKey();
    const { upload, keys } = await createSignKeys(ak);
    const opened = await openSignKeys(ak, upload);
    expect(opened.publicKey).toEqual(keys.publicKey);
    expect(opened.privateKey).toEqual(keys.privateKey);
    expect(upload.signPublicKey).toBe(toB64url(keys.publicKey));
  });

  it("rejects the wrong account key", async () => {
    const { upload } = await createSignKeys(generateKey());
    await expect(openSignKeys(generateKey(), upload)).rejects.toBeInstanceOf(DecryptError);
  });

  it("rejects a signPublicKey that does not match the private key", async () => {
    const ak = generateKey();
    const { upload } = await createSignKeys(ak);
    const other = toB64url((await createSignKeys(ak)).keys.publicKey);
    await expect(openSignKeys(ak, { ...upload, signPublicKey: other })).rejects.toBeInstanceOf(DecryptError);
    await expect(openSignKeys(ak, { ...upload, signPublicKey: "!!" })).rejects.toBeInstanceOf(DecryptError);
  });

  it("a small-order signing key (the identity point) never verifies, though under ZIP-215 it 'signs' everything", () => {
    const identity = new Uint8Array(32);
    identity[0] = 1;
    const sig = new Uint8Array(64);
    sig.set(identity, 0); // R = identity, S = 0
    const enc = generateKeyPair().publicKey;
    // What the library's default would say: the trap this guards against.
    expect(ed25519.verify(sig, new Uint8Array([1, 2, 3]), identity)).toBe(true);
    expect(verifyEncryptionKey(identity, "user-1", enc, toB64url(sig))).toBe(false);
  });

  it("verifyEncryptionKey accepts only the signed (userId, key)", async () => {
    const { keys } = await createSignKeys(generateKey());
    const enc = generateKeyPair().publicKey;
    const sig = signEncryptionKey(keys, "user-1", enc);
    expect(verifyEncryptionKey(keys.publicKey, "user-1", enc, sig)).toBe(true);
    expect(verifyEncryptionKey(keys.publicKey, "user-2", enc, sig)).toBe(false);
    expect(verifyEncryptionKey(keys.publicKey, "user-1", generateKeyPair().publicKey, sig)).toBe(false);
    const raw = fromB64url(sig);
    raw[10] = raw[10]! ^ 1;
    expect(verifyEncryptionKey(keys.publicKey, "user-1", enc, toB64url(raw))).toBe(false);
    expect(verifyEncryptionKey((await createSignKeys(generateKey())).keys.publicKey, "user-1", enc, sig)).toBe(false);
    expect(verifyEncryptionKey(keys.publicKey, "user-1", enc, "not a sig!")).toBe(false);
  });

  it("rejects an encryption key that is not 32 bytes", async () => {
    const { keys } = await createSignKeys(generateKey());
    const enc = generateKeyPair().publicKey;
    const sig = signEncryptionKey(keys, "user-1", enc);
    for (const bad of [enc.slice(0, 31), new Uint8Array(33), new Uint8Array(0)]) {
      expect(() => signEncryptionKey(keys, "user-1", bad)).toThrow();
      expect(verifyEncryptionKey(keys.publicKey, "user-1", bad, sig)).toBe(false);
    }
  });

  it("rejects a userId containing a NUL byte", async () => {
    const { keys } = await createSignKeys(generateKey());
    const enc = generateKeyPair().publicKey;
    const sig = signEncryptionKey(keys, "user-1", enc);
    expect(() => signEncryptionKey(keys, "user-1\0x", enc)).toThrow();
    expect(verifyEncryptionKey(keys.publicKey, "user-1\0x", enc, sig)).toBe(false);
  });

  it("frozen vectors verify and reproduce", async () => {
    const seed = fromHex(vectors.seedHex);
    const pub = ed25519.getPublicKey(seed);
    expect(toB64url(pub)).toBe(vectors.signPublicKey);
    const enc = fromHex(vectors.encPublicKeyHex);
    expect(signEncryptionKey({ publicKey: pub, privateKey: seed }, vectors.userId, enc)).toBe(vectors.keySig);
    expect(verifyEncryptionKey(pub, vectors.userId, enc, vectors.keySig)).toBe(true);
    const opened = await openSignKeys(fromHex(vectors.accountKeyHex), {
      signPublicKey: vectors.signPublicKey,
      signPrivateKeyEnc: vectors.signPrivateKeyEnc,
    });
    expect(opened.privateKey).toEqual(seed);
    expect(await signKeyHash(pub)).toBe(vectors.signKeyHash);
    expect(await signTeamChange({ publicKey: pub, privateKey: seed }, vectors.teamChange)).toBe(vectors.teamChangeSig);
    expect(await verifyTeamChange(vectors.signPublicKey, vectors.teamChange, vectors.teamChangeSig)).toBe(true);
  });

  it("a signed team change covers every part of the request, and nothing signed for another purpose passes", async () => {
    const { keys } = await createSignKeys(generateKey());
    const pub = toB64url(keys.publicKey);
    const r = { userId: "user-1", method: "POST", path: "/api/teams/t/rotate", accessToken: "a.b.c", body: "{}" };
    const sig = await signTeamChange(keys, r);
    expect(await verifyTeamChange(pub, r, sig)).toBe(true);
    for (const other of [{ userId: "user-2" }, { method: "PATCH" }, { path: "/api/teams/u/rotate" }, { accessToken: "a.b.d" }, { body: "{ }" }]) {
      expect(await verifyTeamChange(pub, { ...r, ...other }, sig)).toBe(false);
    }
    expect(await verifyTeamChange(toB64url((await createSignKeys(generateKey())).keys.publicKey), r, sig)).toBe(false);
    expect(await verifyTeamChange(pub, r, signEncryptionKey(keys, "user-1", generateKeyPair().publicKey))).toBe(false);
    expect(await verifyTeamChange(pub, r, "not a sig!")).toBe(false);
  });

  it("signKeyHash is the b64url SHA-256 of the key, and refuses a key that is not 32 bytes", async () => {
    const { keys } = await createSignKeys(generateKey());
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(keys.publicKey)));
    expect(await signKeyHash(keys.publicKey)).toBe(toB64url(digest));
    expect(await signKeyHash(keys.publicKey)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const bad of [keys.publicKey.slice(0, 31), new Uint8Array(33)]) {
      await expect(signKeyHash(bad)).rejects.toThrow();
    }
  });
});
