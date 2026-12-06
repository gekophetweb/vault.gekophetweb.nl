import { setArgon2id } from "@vault/core";
import { expect, it } from "vitest";

import { runVectors } from "./vectors";

it("every shared vector passes on Node", async () => {
  const results = await runVectors();
  expect(results.length).toBeGreaterThan(0);
  expect(new Set(results.map((r) => r.suite))).toEqual(new Set(["kdf", "hkdf", "aead", "seal", "totp"]));
  expect(results.filter((r) => !r.ok)).toEqual([]);
}, 60_000);

// Last in the file on purpose: it leaves the broken Argon2 installed (Vitest isolates test files).
it("reports a broken primitive as a failure, not a throw", async () => {
  setArgon2id(async () => new Uint8Array(32));
  const results = await runVectors();
  expect(results.some((r) => r.suite === "kdf" && !r.ok)).toBe(true);
}, 60_000);
