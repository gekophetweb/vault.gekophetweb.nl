// Vitest setup. WxtVitest() already wires the fake `browser` API (wxt/testing/fake-browser).
import "fake-indexeddb/auto";
import { webcrypto } from "node:crypto";
import { afterEach } from "vitest";
import { cleanup, configure } from "@testing-library/react";
import { fakeBrowser } from "wxt/testing/fake-browser";

// jsdom's `crypto` has no SubtleCrypto; the vault crypto needs it.
Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });

configure({ asyncUtilTimeout: 4000 });

afterEach(() => {
  cleanup();
  fakeBrowser.reset();
});
