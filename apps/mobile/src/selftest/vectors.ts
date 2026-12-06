// The shared crypto vectors (packages/core/test-vectors), checked through @vault/core's public API on whatever
// platform this runs on. On the phone that proves quick-crypto's WebCrypto and the native Argon2id give the same
// bytes as Node and the browser, in both directions: core's fixed-IV encrypt and fixed-ephemeral seal are not
// public, so the encrypt direction is checked with WebCrypto directly against the vectors' ciphertext, and the
// seal direction by sealing on the device and opening with the vector's key.
import {
  base32Encode,
  decrypt,
  deriveMasterKey,
  deriveSubKeys,
  fingerprint,
  fromB64url,
  generateTotp,
  hkdf,
  hotp,
  openSealed,
  seal,
  toB64url,
  utf8,
  type KdfParams,
  type TotpConfig,
} from "@vault/core";

import aeadVectors from "../../../../packages/core/test-vectors/aead.json";
import hkdfVector from "../../../../packages/core/test-vectors/hkdf.json";
import kdfVectors from "../../../../packages/core/test-vectors/kdf.json";
import sealVectors from "../../../../packages/core/test-vectors/seal.json";
import totpVectors from "../../../../packages/core/test-vectors/totp.json";

export type Suite = "kdf" | "hkdf" | "aead" | "seal" | "totp";
// `ms` is how long the vector took, so the self-test screen can show the Argon2 cost on the device.
export type VectorResult = { suite: Suite; index: number; ok: boolean; error?: string; ms: number };

type Check = { suite: Suite; run: () => Promise<void> };

const hex = (s: string): Uint8Array => new Uint8Array((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));
const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

function expectEqual(name: string, actual: string, expected: string): void {
  if (actual !== expected) throw new Error(`${name}: got ${actual}, expected ${expected}`);
}

function kdfChecks(): Check[] {
  return kdfVectors.map((v) => ({
    suite: "kdf",
    run: async () => {
      const mk = await deriveMasterKey(v.password, fromB64url(v.salt), v.kdf as KdfParams);
      expectEqual("masterKey", toB64url(mk), v.masterKey);
      const sub = await deriveSubKeys(mk);
      expectEqual("authKey", toB64url(sub.authKey), v.authKey);
      expectEqual("wrapKey", toB64url(sub.wrapKey), v.wrapKey);
    },
  }));
}

function hkdfChecks(): Check[] {
  return [
    {
      suite: "hkdf",
      run: async () => {
        const okm = await hkdf(hex(hkdfVector.ikmHex), hkdfVector.info, hkdfVector.length);
        expectEqual("okm", toHex(okm), hkdfVector.okmHex);
      },
    },
  ];
}

// Copy into a plain-ArrayBuffer-backed view, as WebCrypto's BufferSource type requires.
const buf = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

/**
 * The encrypt direction, which core's fixed-IV encrypt (not public) would check: AES-256-GCM through WebCrypto
 * with the vector's key, IV and AAD must give exactly the ciphertext in the vector's "v1.<iv>.<ct>" string.
 */
async function encryptMatches(v: (typeof aeadVectors)[number]): Promise<void> {
  const [version, ivPart, ctPart, ...rest] = v.enc.split(".");
  if (version !== "v1" || ivPart === undefined || ctPart === undefined || rest.length > 0) {
    throw new Error(`malformed vector ${v.enc}`);
  }
  expectEqual("iv", toHex(fromB64url(ivPart)), v.ivHex);
  const { subtle } = globalThis.crypto;
  const key = await subtle.importKey("raw", buf(hex(v.keyHex)), "AES-GCM", false, ["encrypt"]);
  const params = { name: "AES-GCM", iv: buf(hex(v.ivHex)), additionalData: buf(hex(v.aadHex)) };
  const ct = new Uint8Array(await subtle.encrypt(params, key, buf(hex(v.plaintextHex))));
  expectEqual("ciphertext", toHex(ct), toHex(fromB64url(ctPart)));
}

function aeadChecks(): Check[] {
  return [
    ...aeadVectors.map(
      (v): Check => ({
        suite: "aead",
        run: async () => {
          const pt = await decrypt(hex(v.keyHex), v.enc, hex(v.aadHex));
          expectEqual("plaintext", toHex(pt), v.plaintextHex);
        },
      }),
    ),
    ...aeadVectors.map((v): Check => ({ suite: "aead", run: () => encryptMatches(v) })),
  ];
}

function sealChecks(): Check[] {
  const keyPairOf = (v: (typeof sealVectors.cases)[number]) => ({
    publicKey: hex(v.recipientPubHex),
    privateKey: hex(v.recipientPrivHex),
  });
  return [
    ...sealVectors.cases.map(
      (v): Check => ({
        suite: "seal",
        run: async () => {
          const pt = await openSealed(keyPairOf(v), v.sealed, hex(v.aadHex));
          expectEqual("plaintext", toHex(pt), v.plaintextHex);
        },
      }),
    ),
    // The seal direction (fixed-ephemeral sealing is not public): seal to the vector's recipient on this
    // device, then open with the vector's private key. Opening a vector above proves HKDF, AES-GCM decrypt
    // and X25519 match; this adds random ephemeral keys and AES-GCM encrypt through seal().
    ...sealVectors.cases.map(
      (v): Check => ({
        suite: "seal",
        run: async () => {
          const sealed = await seal(hex(v.recipientPubHex), hex(v.plaintextHex), hex(v.aadHex));
          const pt = await openSealed(keyPairOf(v), sealed, hex(v.aadHex));
          expectEqual("round-trip plaintext", toHex(pt), v.plaintextHex);
        },
      }),
    ),
    {
      suite: "seal",
      run: async () => {
        const fp = await fingerprint(hex(sealVectors.fingerprint.publicKeyHex));
        expectEqual("fingerprint", fp, sealVectors.fingerprint.value);
      },
    },
  ];
}

function totpChecks(): Check[] {
  const { rfc6238, rfc4226 } = totpVectors;
  const cfg = (seed: string, algorithm: TotpConfig["algorithm"]): TotpConfig => ({
    secret: base32Encode(utf8(seed)),
    algorithm,
    digits: 8,
    period: 30,
  });
  const totp: Check[] = rfc6238.cases.map((c) => ({
    suite: "totp",
    run: async () => {
      expectEqual(`SHA1 t=${c.t}`, await generateTotp(cfg(rfc6238.seedSha1, "SHA1"), c.t * 1000), c.sha1);
      expectEqual(`SHA256 t=${c.t}`, await generateTotp(cfg(rfc6238.seedSha256, "SHA256"), c.t * 1000), c.sha256);
      expectEqual(`SHA512 t=${c.t}`, await generateTotp(cfg(rfc6238.seedSha512, "SHA512"), c.t * 1000), c.sha512);
    },
  }));
  const counters: Check[] = rfc4226.codes.map((code, counter) => ({
    suite: "totp",
    run: async () => {
      expectEqual(`HOTP ${counter}`, await hotp(utf8(rfc4226.seed), BigInt(counter), "SHA1", rfc4226.digits), code);
    },
  }));
  return [...totp, ...counters];
}

/** Runs every vector one after another; a failing or throwing vector is reported, never thrown. */
export async function runVectors(): Promise<VectorResult[]> {
  const checks = [...kdfChecks(), ...hkdfChecks(), ...aeadChecks(), ...sealChecks(), ...totpChecks()];
  const counts = new Map<Suite, number>();
  const results: VectorResult[] = [];
  for (const check of checks) {
    const index = counts.get(check.suite) ?? 0;
    counts.set(check.suite, index + 1);
    const t0 = performance.now();
    try {
      await check.run();
      results.push({ suite: check.suite, index, ok: true, ms: performance.now() - t0 });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      results.push({ suite: check.suite, index, ok: false, error, ms: performance.now() - t0 });
    }
  }
  return results;
}
