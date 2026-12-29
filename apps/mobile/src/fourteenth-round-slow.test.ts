import { expect, it } from "vitest";
import { urlHost } from "./views";
import { hidesHost } from "./web-url";

// Security audit 2026-12-28, fourteenth round, finding 12: an address of tens of thousands of "?" or "/" was split at every one of them to get
// its host, for every item in a list. One such address in each item held up the lists of the whole team.
it.each(["?", "/", "#"])("a thousand addresses with 48,000 times %s are read quickly", (unit) => {
  const urls = Array.from({ length: 1000 }, (_, i) => `https://a${i}.example/x${unit.repeat(48_000)}`);
  for (const [read, expected] of [[urlHost, "a7.example"], [hidesHost, false]] as const) {
    const start = performance.now();
    const got = urls.map((u) => read(u));
    expect(performance.now() - start).toBeLessThan(1000);
    expect(got[7]).toBe(expected);
  }
});
