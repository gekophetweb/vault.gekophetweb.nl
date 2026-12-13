import { describe, expect, it } from "vitest";
import { DEFAULT_KDF, KDF_MAX, KdfParamsError, assertKdfParams, samePort } from "../src/index.js";

describe("assertKdfParams upper bounds", () => {
  it("accepts the default and the maximum", () => {
    expect(() => assertKdfParams(DEFAULT_KDF)).not.toThrow();
    expect(() => assertKdfParams({ ...DEFAULT_KDF, ...KDF_MAX, alg: "argon2id" })).not.toThrow();
  });

  it("refuses params a hostile server could use to hang the device", () => {
    for (const p of [
      { parallelism: 0 },
      { parallelism: 17 },
      { parallelism: 1.5 },
      { parallelism: 100_000 },
      { memoryKiB: KDF_MAX.memoryKiB + 1 },
      { iterations: KDF_MAX.iterations + 1 },
    ]) {
      expect(() => assertKdfParams({ ...DEFAULT_KDF, ...p }), JSON.stringify(p)).toThrow(KdfParamsError);
    }
  });
});

describe("samePort", () => {
  it("compares ports, with the scheme's default for a missing one", () => {
    expect(samePort("https://a.example/x", "https://a.example:443/")).toBe(true);
    expect(samePort("http://a.example/", "http://a.example:80")).toBe(true);
    expect(samePort("https://a.example:8443/", "https://a.example/")).toBe(false);
    expect(samePort("http://a.example/", "https://a.example/")).toBe(false);
    expect(samePort("a.example:5001", "https://a.example:5001/")).toBe(true);
    expect(samePort("about:blank", "https://a.example/")).toBe(false);
  });
});
