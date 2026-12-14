import { describe, expect, it } from "vitest";
import { cacheIsStale } from "../src/index.js";

const api = (r: () => Promise<{ salt: string }>) => ({ prelogin: r });

describe("cacheIsStale", () => {
  it("is stale only when the server answers with another salt", async () => {
    expect(await cacheIsStale(api(async () => ({ salt: "new" })), "a@example.com", "old")).toBe(true);
    expect(await cacheIsStale(api(async () => ({ salt: "old" })), "a@example.com", "old")).toBe(false);
  });

  it("offline, failing, slow or without an email the cache stands", async () => {
    expect(await cacheIsStale(api(async () => Promise.reject(new TypeError("Failed to fetch"))), "a@example.com", "old")).toBe(false);
    expect(await cacheIsStale(api(() => new Promise(() => {})), "a@example.com", "old", 20)).toBe(false);
    expect(await cacheIsStale(api(async () => ({ salt: "new" })), null, "old")).toBe(false);
  });
});
