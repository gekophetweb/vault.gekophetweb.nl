import { argon2id } from "hash-wasm";
import { KdfParamsError } from "../errors.js";
import { utf8 } from "./encoding.js";
import { HKDF_INFO, hkdf } from "./hkdf.js";

export type KdfParams = { alg: "argon2id"; memoryKiB: number; iterations: number; parallelism: number };

export const DEFAULT_KDF: Readonly<KdfParams> = Object.freeze({
  alg: "argon2id",
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1,
});

export type Argon2idFn = (args: {
  password: Uint8Array;
  salt: Uint8Array;
  memoryKiB: number;
  iterations: number;
  parallelism: number;
  hashLength: number;
}) => Promise<Uint8Array>;

/** Internal: the default hash-wasm adapter. Not exported from index. */
export const defaultArgon2id: Argon2idFn = ({ password, salt, memoryKiB, iterations, parallelism, hashLength }) =>
  argon2id({ password, salt, parallelism, iterations, memorySize: memoryKiB, hashLength, outputType: "binary" });

const MIN_SALT_BYTES = 16;

let currentArgon2id: Argon2idFn = defaultArgon2id;

/**
 * Replaces the Argon2id implementation (e.g. a native module on platforms without WASM).
 * The function must implement RFC 9106 Argon2id and return exactly `hashLength` bytes.
 */
export function setArgon2id(fn: Argon2idFn): void {
  currentArgon2id = fn;
}

/**
 * Floor deriveMasterKey itself enforces: only what Argon2id needs to run at all. Login and unlock paths check the
 * much higher KDF_MIN with assertKdfParams before calling, exports have their own bounds, and tests use cheap params.
 */
const KDF_FLOOR: Readonly<{ memoryKiB: number; iterations: number }> = Object.freeze({ memoryKiB: 8, iterations: 1 });

/**
 * Argon2id over the NFC-normalized, UTF-8 encoded password. Returns 32 bytes; the caller owns (and should wipe) them.
 * Refuses params above KDF_MAX (or non-integer ones) even when a caller forgot to check: defence in depth against a
 * hostile server hanging or crashing the device.
 */
export async function deriveMasterKey(password: string, salt: Uint8Array, p: KdfParams): Promise<Uint8Array> {
  assertKdfParams(p, KDF_FLOOR);
  if (!Number.isInteger(p.memoryKiB) || !Number.isInteger(p.iterations) || p.memoryKiB < 8 * p.parallelism) {
    throw new KdfParamsError("KDF parameters are invalid");
  }
  if (salt.length < MIN_SALT_BYTES) throw new KdfParamsError("KDF salt must be at least 16 bytes");
  const pw = utf8(password.normalize("NFC"));
  try {
    return await currentArgon2id({
      password: pw,
      salt,
      memoryKiB: p.memoryKiB,
      iterations: p.iterations,
      parallelism: p.parallelism,
      hashLength: 32,
    });
  } catch {
    throw new KdfParamsError("Argon2id failed");
  } finally {
    pw.fill(0);
  }
}

/** HKDF sub-keys of the master key. Does not wipe masterKey: the caller does. */
export async function deriveSubKeys(masterKey: Uint8Array): Promise<{ authKey: Uint8Array; wrapKey: Uint8Array }> {
  const [authKey, wrapKey] = await Promise.all([hkdf(masterKey, HKDF_INFO.auth), hkdf(masterKey, HKDF_INFO.wrap)]);
  return { authKey, wrapKey };
}

/** Minimum Argon2id cost a client accepts from the server (and the server accepts from clients). */
export const KDF_MIN: Readonly<{ memoryKiB: number; iterations: number }> = Object.freeze({
  memoryKiB: 65536,
  iterations: 3,
});

/**
 * Most Argon2id cost a client runs: a hostile server could otherwise send params that hang or crash the device
 * (thousands of lanes, gigabytes of memory). The API schema refuses the same.
 */
export const KDF_MAX: Readonly<{ memoryKiB: number; iterations: number; parallelism: number }> = Object.freeze({
  memoryKiB: 1_048_576,
  iterations: 20,
  parallelism: 16,
});

/**
 * Throws KdfParamsError when the params are not argon2id, are cheaper than `min` (blocks KDF downgrades) or cost more
 * than KDF_MAX.
 */
export function assertKdfParams(p: KdfParams, min: { memoryKiB: number; iterations: number } = KDF_MIN): void {
  if (p.alg !== "argon2id") throw new KdfParamsError("Unsupported KDF algorithm");
  if (!(p.memoryKiB >= min.memoryKiB)) throw new KdfParamsError("KDF memory cost is below the minimum");
  if (!(p.iterations >= min.iterations)) throw new KdfParamsError("KDF iteration count is below the minimum");
  if (!(p.memoryKiB <= KDF_MAX.memoryKiB) || !(p.iterations <= KDF_MAX.iterations)) {
    throw new KdfParamsError("KDF cost is above the maximum");
  }
  if (!Number.isInteger(p.parallelism) || p.parallelism < 1 || p.parallelism > KDF_MAX.parallelism) {
    throw new KdfParamsError("KDF parallelism is out of range");
  }
}
