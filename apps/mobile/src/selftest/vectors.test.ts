import { setArgon2id } from "@vault/core";
import { expect, it } from "vitest";

import { runVectors } from "./vectors";

it("every shared vector passes on Node", async () => {
  const results = await runVectors();
  const counts = Object.fromEntries(
    ["kdf", "hkdf", "aead", "seal", "totp"].map((s) => [s, results.filter((r) => r.suite === s).length]),
  );
  // kdf 3; hkdf 1; aead 3 decrypt + 3 encrypt; seal 3 open + 3 seal-then-open + fingerprint; totp 6 + 3 HOTP.
  expect(counts).toEqual({ kdf: 3, hkdf: 1, aead: 6, seal: 7, totp: 9 });
  expect(results).toHaveLength(26);
  expect(results.filter((r) => !r.ok)).toEqual([]);
}, 60_000);

it("reports a wrong AES-GCM encrypt as a failure", async () => {
  const subtle = globalThis.crypto.subtle;
  const encrypt = subtle.encrypt.bind(subtle);
  // Shadow the prototype method on this instance; deleting the own property restores it.
  Object.defineProperty(subtle, "encrypt", {
    configurable: true,
    value: async (...args: Parameters<SubtleCrypto["encrypt"]>) => {
      const ct = new Uint8Array(await encrypt(...args));
      ct[0] = ct[0]! ^ 1;
      return ct.buffer;
    },
  });
  try {
    const failed = (await runVectors()).filter((r) => !r.ok).map((r) => `${r.suite} #${r.index}`);
    // The three encrypt checks (aead #3-#5) and the three seal-then-open checks (seal #3-#5).
    expect(failed).toEqual(["aead #3", "aead #4", "aead #5", "seal #3", "seal #4", "seal #5"]);
  } finally {
    Reflect.deleteProperty(subtle, "encrypt");
  }
}, 60_000);

// Last in the file on purpose: it leaves the broken Argon2 installed (Vitest isolates test files).
it("reports a broken primitive as a failure, not a throw", async () => {
  setArgon2id(async () => new Uint8Array(32));
  const results = await runVectors();
  expect(results.some((r) => r.suite === "kdf" && !r.ok)).toBe(true);
}, 60_000);
