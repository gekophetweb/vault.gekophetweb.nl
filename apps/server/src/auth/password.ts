import { randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";

/**
 * The server only ever stores Argon2id(authKey) (and Argon2id(recoveryAuth)), hashed again
 * with a per-hash salt. These helpers use the library defaults on purpose.
 */
export const hashSecret = (secret: string): Promise<string> => hash(secret);

export async function verifySecret(storedHash: string, secret: string): Promise<boolean> {
  try {
    return await verify(storedHash, secret);
  } catch {
    return false;
  }
}

// Computed at startup so the first unknown-email login is not measurably slower.
const dummy = hash(`dummy-${randomBytes(16).toString("hex")}`);
dummy.catch(() => undefined);
/** A valid hash nobody knows the preimage of: lets login do the same work for unknown emails. */
export const dummyHash = (): Promise<string> => dummy;
