import { afterEach, describe, expect, it } from "vitest";
import { defaultArgon2id } from "../src/crypto/kdf.js";
import {
  DecryptError,
  EncodingError,
  createAccount,
  deriveAuthKey,
  DEFAULT_KDF,
  deriveLoginKeys,
  openAccountKey,
  openUserKeys,
  setArgon2id,
  formatRecoveryKey,
  parseRecoveryKey,
  randomBytes,
  recoverAccount,
  rewrapForNewPassword,
  unlockAccount,
  toB64url,
  type KdfParams,
} from "../src/index.js";

const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };

describe("account", () => {
  it("create -> unlock returns same accountKey and authKey", async () => {
    const { registration: a, secrets: s } = await createAccount("hunter2", FAST);
    const u = await unlockAccount("hunter2", a.salt, a.kdf, a.wrappedAccountKey);
    expect(u.accountKey).toEqual(s.accountKey);
    expect(u.authKey).toBe(a.authKey);
    expect(await deriveAuthKey("hunter2", a.salt, a.kdf)).toBe(a.authKey);
  });

  it("unlock with wrong password rejects DecryptError", async () => {
    const { registration: a } = await createAccount("hunter2", FAST);
    await expect(unlockAccount("wrong", a.salt, a.kdf, a.wrappedAccountKey)).rejects.toBeInstanceOf(DecryptError);
  });

  it("recover with recovery key returns accountKey; lowercase/spaced key also works", async () => {
    const { registration: a, secrets: s } = await createAccount("hunter2", FAST);
    expect(await recoverAccount(s.recoveryKey, a.wrappedAccountKeyRecovery)).toEqual(s.accountKey);
    const mangled = s.recoveryKey.toLowerCase().replace(/-/g, "  ");
    expect(await recoverAccount(mangled, a.wrappedAccountKeyRecovery)).toEqual(s.accountKey);
  });

  it("rewrapForNewPassword: new password unlocks, old fails, accountKey unchanged, new salt", async () => {
    const { registration: a, secrets: s } = await createAccount("old-pw", FAST);
    const r = await rewrapForNewPassword(s.accountKey, "new-pw", FAST);
    expect(r.salt).not.toBe(a.salt);
    const u = await unlockAccount("new-pw", r.salt, FAST, r.wrappedAccountKey);
    expect(u.accountKey).toEqual(s.accountKey);
    expect(u.authKey).toBe(r.authKey);
    await expect(unlockAccount("old-pw", r.salt, FAST, r.wrappedAccountKey)).rejects.toBeInstanceOf(DecryptError);
  });
});

describe("registration vs secrets", () => {
  it("registration JSON contains neither the account key nor the recovery key", async () => {
    const setup = await createAccount("hunter2", FAST);
    const json = JSON.stringify(setup.registration);
    expect(json).not.toContain(toB64url(setup.secrets.accountKey));
    expect(json).not.toContain(setup.secrets.recoveryKey);
    expect(json).not.toContain(setup.secrets.recoveryKey.replace(/-/g, ""));
    expect(Object.keys(setup.registration).sort()).toEqual([
      "authKey",
      "kdf",
      "keys",
      "salt",
      "wrappedAccountKey",
      "wrappedAccountKeyRecovery",
    ]);
  });

  it("returns a copy of kdf: mutating it does not touch DEFAULT_KDF", async () => {
    const setup = await createAccount("hunter2");
    expect(setup.registration.kdf).toEqual(DEFAULT_KDF);
    expect(setup.registration.kdf).not.toBe(DEFAULT_KDF);
    setup.registration.kdf.memoryKiB = 1;
    expect(DEFAULT_KDF.memoryKiB).toBe(65536);
    const r = await rewrapForNewPassword(setup.secrets.accountKey, "x", FAST);
    expect(r.kdf).toEqual(FAST);
    expect(r.kdf).not.toBe(FAST);
  });
});

describe("single-Argon2 login path", () => {
  afterEach(() => setArgon2id(defaultArgon2id));

  it("deriveLoginKeys + openAccountKey runs Argon2 exactly once", async () => {
    const { registration: a, secrets: s } = await createAccount("hunter2", FAST);
    let calls = 0;
    setArgon2id((args) => {
      calls++;
      return defaultArgon2id(args);
    });
    const { authKey, wrapKey } = await deriveLoginKeys("hunter2", a.salt, a.kdf);
    const accountKey = await openAccountKey(wrapKey, a.wrappedAccountKey);
    expect(calls).toBe(1);
    expect(authKey).toBe(a.authKey);
    expect(accountKey).toEqual(s.accountKey);
  });

  it("openAccountKey with a wrong password rejects DecryptError", async () => {
    const { registration: a } = await createAccount("hunter2", FAST);
    const { wrapKey } = await deriveLoginKeys("wrong", a.salt, a.kdf);
    await expect(openAccountKey(wrapKey, a.wrappedAccountKey)).rejects.toBeInstanceOf(DecryptError);
  });
});

describe("recoverAccount errors", () => {
  it("wrong but well-formed recovery key rejects DecryptError", async () => {
    const { registration: a } = await createAccount("hunter2", FAST);
    const other = formatRecoveryKey(randomBytes(32));
    await expect(recoverAccount(other, a.wrappedAccountKeyRecovery)).rejects.toBeInstanceOf(DecryptError);
  });

  it("malformed recovery key rejects EncodingError", async () => {
    const { registration: a } = await createAccount("hunter2", FAST);
    await expect(recoverAccount("not-a-key", a.wrappedAccountKeyRecovery)).rejects.toBeInstanceOf(EncodingError);
  });
});

describe("recovery key format", () => {
  it("round-trips and is 13 groups of 4", () => {
    const b = randomBytes(32);
    const s = formatRecoveryKey(b);
    expect(s).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){12}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(parseRecoveryKey(s)).toEqual(b);
    expect(parseRecoveryKey(s.toLowerCase().replace(/-/g, " "))).toEqual(b);
  });

  it("maps O->0 and I/L->1", () => {
    const b = new Uint8Array(32);
    const s = formatRecoveryKey(b); // all zeros
    expect(parseRecoveryKey(s.replace(/0/g, "O"))).toEqual(b);
    const ones = formatRecoveryKey(Uint8Array.from({ length: 32 }, () => 0x08)); // 00001 000 ...
    expect(parseRecoveryKey(ones.replace(/1/g, "l"))).toEqual(Uint8Array.from({ length: 32 }, () => 0x08));
  });

  it("rejects 51-char input, bad chars, nonzero padding", () => {
    const s = formatRecoveryKey(randomBytes(32)).replace(/-/g, "");
    expect(() => parseRecoveryKey(s.slice(0, 51))).toThrow(EncodingError);
    expect(() => parseRecoveryKey(s + "0")).toThrow(EncodingError);
    expect(() => parseRecoveryKey("U" + s.slice(1))).toThrow(EncodingError);
    // last char carries 1 data bit + 4 padding bits; a set padding bit is rejected
    const z = formatRecoveryKey(new Uint8Array(32)).replace(/-/g, "");
    expect(() => parseRecoveryKey(z.slice(0, 51) + "1")).toThrow(EncodingError);
  });

  it("accepts last char with the data bit set and zero padding", () => {
    const b = new Uint8Array(32);
    b[31] = 1; // final bit set
    const s = formatRecoveryKey(b).replace(/-/g, "");
    expect(s.endsWith("G")).toBe(true); // 0b10000 = 16 = G
    expect(parseRecoveryKey(s)).toEqual(b);
  });

  it("formatRecoveryKey rejects non-32-byte input", () => {
    expect(() => formatRecoveryKey(new Uint8Array(31))).toThrow(EncodingError);
    expect(() => formatRecoveryKey(new Uint8Array(33))).toThrow(EncodingError);
  });
});

describe("account user keys", () => {
  it("createAccount returns keys that open with the account key", async () => {
    const { registration: a, secrets: s } = await createAccount("hunter2", FAST);
    expect(await openUserKeys(s.accountKey, a.keys)).toEqual(s.userKeys);
  });
});

describe("key material hygiene", () => {
  afterEach(() => setArgon2id(defaultArgon2id));

  /** Records every master key Argon2id hands out, so a test can check they were wiped afterwards. */
  function trackMasterKeys() {
    const keys: Uint8Array[] = [];
    setArgon2id(async (args) => {
      const mk = await defaultArgon2id(args);
      keys.push(mk);
      return mk;
    });
    return keys;
  }
  const wiped = (b: Uint8Array) => b.every((x) => x === 0);

  it("wipes the master key after deriving the sub-keys (register, login, unlock, password change)", async () => {
    const keys = trackMasterKeys();
    const { registration: a, secrets: s } = await createAccount("hunter2", FAST);
    await deriveLoginKeys("hunter2", a.salt, a.kdf);
    const u = await unlockAccount("hunter2", a.salt, a.kdf, a.wrappedAccountKey);
    expect(u.accountKey).toEqual(s.accountKey);
    const next = await rewrapForNewPassword(s.accountKey, "new-pw", FAST);
    expect(keys).toHaveLength(4);
    for (const k of keys) expect(wiped(k)).toBe(true);
    // ...without breaking the material derived from it.
    expect((await unlockAccount("new-pw", next.salt, next.kdf, next.wrappedAccountKey)).authKey).toBe(next.authKey);
  });
});
