import { describe, expect, it } from "vitest";
import { CORE_VERSION } from "../src/index";

describe("smoke", () => {
  it("exports a version", () => expect(CORE_VERSION).toBe("0.1.0"));
  it("has WebCrypto", () =>
    expect(typeof globalThis.crypto.subtle.encrypt).toBe("function"));
});
