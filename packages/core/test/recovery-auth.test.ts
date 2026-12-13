import { describe, expect, it } from "vitest";
import type { KdfParams } from "../src/index.js";
import {
  DEFAULT_KDF,
  KDF_MIN,
  KdfParamsError,
  assertKdfParams,
  deriveRecoveryAuth,
  fromB64url,
  generateKey,
  formatRecoveryKey,
  createAccount,
  createRecoveryMaterial,
  recoverAccount,
} from "../src/index.js";

describe("deriveRecoveryAuth", () => {
  const key = formatRecoveryKey(generateKey());

  it("is deterministic, 32 bytes of b64url, and tolerant of recovery key formatting", async () => {
    const a = await deriveRecoveryAuth(key);
    expect(fromB64url(a)).toHaveLength(32);
    expect(await deriveRecoveryAuth(key)).toBe(a);
    expect(await deriveRecoveryAuth(key.toLowerCase().replace(/-/g, " "))).toBe(a);
  });

  it("differs per recovery key", async () => {
    expect(await deriveRecoveryAuth(formatRecoveryKey(generateKey()))).not.toBe(await deriveRecoveryAuth(key));
  });
});

describe("assertKdfParams", () => {
  it("has frozen minimums", () => {
    expect(KDF_MIN).toEqual({ memoryKiB: 65536, iterations: 3 });
    expect(Object.isFrozen(KDF_MIN)).toBe(true);
  });

  it("accepts the default and anything at or above the minimum", () => {
    expect(() => assertKdfParams(DEFAULT_KDF)).not.toThrow();
    expect(() => assertKdfParams({ ...DEFAULT_KDF, memoryKiB: 131072, iterations: 5 })).not.toThrow();
  });

  it("rejects low memory, low iterations and other algorithms", () => {
    expect(() => assertKdfParams({ ...DEFAULT_KDF, memoryKiB: 1024 })).toThrow(KdfParamsError);
    expect(() => assertKdfParams({ ...DEFAULT_KDF, iterations: 2 })).toThrow(KdfParamsError);
    expect(() => assertKdfParams({ ...DEFAULT_KDF, alg: "pbkdf2" } as never)).toThrow(KdfParamsError);
  });

  it("honours a custom minimum", () => {
    const fast = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 } as const;
    expect(() => assertKdfParams(fast, { memoryKiB: 1024, iterations: 1 })).not.toThrow();
    expect(() => assertKdfParams(fast)).toThrow(KdfParamsError);
  });
});

const FAST_KDF: KdfParams = { ...DEFAULT_KDF, memoryKiB: 1024, iterations: 1 };

describe("createRecoveryMaterial", () => {
  it("makes a new recovery key that opens the same account key, with its own auth secret", async () => {
    const { secrets, registration } = await createAccount("pw", FAST_KDF);
    const fresh = await createRecoveryMaterial(secrets.accountKey);
    expect(fresh.recoveryKey).not.toBe(secrets.recoveryKey);
    expect(fresh.recoveryAuth).toBe(await deriveRecoveryAuth(fresh.recoveryKey));
    expect(fresh.recoveryAuth).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await recoverAccount(fresh.recoveryKey, fresh.wrappedAccountKeyRecovery)).toEqual(secrets.accountKey);
    // The old key doesn't open the new wrapping.
    await expect(recoverAccount(secrets.recoveryKey, fresh.wrappedAccountKeyRecovery)).rejects.toThrow();
    expect(registration.wrappedAccountKeyRecovery).not.toBe(fresh.wrappedAccountKeyRecovery);
  });
});
