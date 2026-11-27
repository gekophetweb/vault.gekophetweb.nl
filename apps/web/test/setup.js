// Vitest setup (plain JS on purpose: it uses Node APIs the browser tsconfig does not type).
import "fake-indexeddb/auto";
import { webcrypto } from "node:crypto";
import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// jsdom's `crypto` has no SubtleCrypto; the vault crypto needs it.
Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});
