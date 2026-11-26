import { argon2id } from "hash-wasm";
import { HKDF_INFO, hkdf } from "./hkdf.js";

export type KdfParams = { alg: "argon2id"; memoryKiB: number; iterations: number; parallelism: number };

export const DEFAULT_KDF: KdfParams = { alg: "argon2id", memoryKiB: 65536, iterations: 3, parallelism: 1 };

// TODO: Phase 2: enforce minimum KDF params from server
/** Argon2id over the NFC-normalized password. Returns 32 bytes. */
export async function deriveMasterKey(password: string, salt: Uint8Array, p: KdfParams): Promise<Uint8Array> {
  return argon2id({
    password: password.normalize("NFC"),
    salt,
    parallelism: p.parallelism,
    iterations: p.iterations,
    memorySize: p.memoryKiB,
    hashLength: 32,
    outputType: "binary",
  });
}

export async function deriveSubKeys(masterKey: Uint8Array): Promise<{ authKey: Uint8Array; wrapKey: Uint8Array }> {
  const [authKey, wrapKey] = await Promise.all([hkdf(masterKey, HKDF_INFO.auth), hkdf(masterKey, HKDF_INFO.wrap)]);
  return { authKey, wrapKey };
}
