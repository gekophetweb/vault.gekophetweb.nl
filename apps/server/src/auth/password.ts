import { randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";

/**
 * The server only ever stores Argon2id(authKey) (and Argon2id(recoveryAuth)), hashed again with a per-hash salt.
 * The parameters are pinned here, never left to the library's defaults (these are its 2.x defaults, so stored hashes
 * keep matching): a default that changes in an update would give new hashes, and the dummy hash for unknown
 * emails, another cost than the stored ones, and login timing would tell which accounts exist.
 */
export const ARGON2_OPTIONS = {
  algorithm: 2, // Algorithm.Argon2id (a const enum, not importable under isolatedModules)
  memoryCost: 19_456, // KiB
  timeCost: 2,
  parallelism: 1,
} as const;

export const hashSecret = (secret: string): Promise<string> => hash(secret, ARGON2_OPTIONS);

export async function verifySecret(storedHash: string, secret: string): Promise<boolean> {
  try {
    return await verify(storedHash, secret);
  } catch {
    return false;
  }
}

// Computed at startup so the first unknown-email login is not measurably slower.
const dummy = hash(`dummy-${randomBytes(16).toString("hex")}`, ARGON2_OPTIONS);
dummy.catch(() => undefined);
/** A valid hash nobody knows the preimage of: lets login do the same work for unknown emails. */
export const dummyHash = (): Promise<string> => dummy;
