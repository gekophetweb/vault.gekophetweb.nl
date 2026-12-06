// The shared crypto vectors (packages/core/test-vectors), checked through @vault/core's public API on whatever
// platform this runs on. On the phone that proves quick-crypto's WebCrypto and the native Argon2id give the same
// bytes as Node and the browser. AEAD and seal vectors are checked by opening them: sealing with a fixed IV or
// ephemeral key is not part of the public API (core's own tests cover that direction).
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

function aeadChecks(): Check[] {
  return aeadVectors.map((v) => ({
    suite: "aead",
    run: async () => {
      const pt = await decrypt(hex(v.keyHex), v.enc, hex(v.aadHex));
      expectEqual("plaintext", toHex(pt), v.plaintextHex);
    },
  }));
}

function sealChecks(): Check[] {
  return [
    ...sealVectors.cases.map(
      (v): Check => ({
        suite: "seal",
        run: async () => {
          const keyPair = { publicKey: hex(v.recipientPubHex), privateKey: hex(v.recipientPrivHex) };
          const pt = await openSealed(keyPair, v.sealed, hex(v.aadHex));
          expectEqual("plaintext", toHex(pt), v.plaintextHex);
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
