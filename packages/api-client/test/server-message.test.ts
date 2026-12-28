import { describe, expect, it } from "vitest";
import { plainServerMessage } from "../src/index.js";

// Security audit 2026-12-27, twelfth round, finding 20: 20,000 characters of "a." from a server took 3.3 seconds to clean.
describe("plainServerMessage", () => {
  it("cleans a very long message as fast as a short one", () => {
    for (const part of ["a.", "a-", "a@", "a+", "www"]) {
      const started = performance.now();
      const out = plainServerMessage(part.repeat(10_000));
      expect(performance.now() - started).toBeLessThan(500);
      expect(out.length).toBeLessThanOrEqual(200);
    }
  });

  it("still takes a link out of the text it keeps", () => {
    expect(plainServerMessage(`Go to https://evil.example/fix now. ${"x ".repeat(5_000)}`)).toMatch(/^Go to \[link removed\] now\. x .*…$/);
  });

  it("doesn't show half of a word it cut the message in", () => {
    const at = (n: number) => plainServerMessage(`Busy${" \n".repeat(n)}vault-support.com/reset${"y".repeat(5_000)}`);
    for (let n = 370; n <= 410; n++) expect(at(n)).not.toMatch(/vault-support/);
  });

  it("leaves an ordinary message as it is", () => {
    expect(plainServerMessage("This address has too many open invites")).toBe("This address has too many open invites");
    expect(plainServerMessage("x".repeat(500))).toHaveLength(200);
  });
});
