// Vitest setup (plain JS on purpose: it uses Node APIs the browser tsconfig does not type).
import "fake-indexeddb/auto";
import { webcrypto } from "node:crypto";
import { afterEach } from "vitest";
import { cleanup, configure } from "@testing-library/react";

// jsdom's `crypto` has no SubtleCrypto; the vault crypto needs it.
Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });

// findBy*/waitFor give up after 1 s by default; with the whole suite running at once on a busy
// machine, crypto-heavy flows (key rotation, import) can need longer. Tests still fail on a real miss.
configure({ asyncUtilTimeout: 4000 });

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});
