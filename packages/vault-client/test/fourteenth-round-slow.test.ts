import { expect, it } from "vitest";
import { urlHost } from "../src/index.js";

// Security audit 2026-12-28, fourteenth round, finding 12: an address of tens of thousands of "?" or "/" was split at every one of them to get
// its host, for every item in a list. One such address in each item held up the lists of the whole team.
it.each(["?", "/", "#", "\\"])("the hosts of a thousand addresses with 48,000 times %s are quickly found", (unit) => {
  const urls = Array.from({ length: 1000 }, (_, i) => `https://a${i}.example/x${unit.repeat(48_000)}`);
  const start = performance.now();
  const hosts = urls.map(urlHost);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(hosts[7]).toBe("a7.example");
});
