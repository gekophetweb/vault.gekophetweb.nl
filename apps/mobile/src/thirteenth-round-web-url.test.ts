import { expect, it } from "vitest";
import { webUrl } from "./web-url";

// Security audit 2026-12-28, thirteenth round, finding 22: one address of 20,000 letters kept the item's page busy for seconds.
it("a host that is too long to be one is refused at once", () => {
  const host = Array.from({ length: 20_000 }, (_, i) => String.fromCharCode(0x4e00 + i)).join("");
  const start = performance.now();
  expect(webUrl(`https://${host}.example/`)).toBeNull();
  expect(performance.now() - start).toBeLessThan(300);
  expect(webUrl(`https://${"a".repeat(254)}/`)).toBeNull();
});

it("a long host that can be one still opens, and so does a long address", () => {
  const host = Array.from({ length: 4 }, () => "a".repeat(60)).join(".") + ".example";
  expect(host.length).toBeLessThanOrEqual(253);
  expect(webUrl(`https://${host}/${"p".repeat(3000)}`)).toContain(host);
  expect(webUrl("https://münchen.example/")).toContain("xn--mnchen-3ya.example");
});
