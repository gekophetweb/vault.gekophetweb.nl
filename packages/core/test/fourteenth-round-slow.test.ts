import { describe, expect, it } from "vitest";
import { hidesHost, matchUrl, siteOrigin } from "../src/index.js";

// Security audit 2026-12-28, fourteenth round, finding 12: an address of tens of thousands of "?" or "/" was split at every one of them to get
// its host, for every item in a list. One such address in each item held up the lists of the whole team.
const LIMIT_MS = 1000;
const TAB = "https://login.example/";

describe.each(["?", "/", "#", "/?"])("a thousand addresses with 48,000 times %s", (unit) => {
  const urls = Array.from({ length: 1000 }, (_, i) => `https://a${i}.example/login.example${unit.repeat(48_000 / unit.length)}`);

  it.each([
    ["matched with a page", (u: string) => matchUrl(TAB, u, "domain"), null],
    ["checked for a hidden host", (u: string) => hidesHost(u), false],
    ["read for their site", (u: string) => siteOrigin(u)?.slice(0, 9), "https://a"],
  ] as const)("are quickly %s", (_, read, expected) => {
    const start = performance.now();
    const got = new Set<unknown>(urls.map((u) => read(u)));
    expect(performance.now() - start).toBeLessThan(LIMIT_MS);
    expect([...got]).toEqual([expected]);
  });
});
