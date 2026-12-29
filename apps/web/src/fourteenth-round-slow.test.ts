import { newItemPayload } from "@vault/core";
import type { DecryptedItem } from "@vault/vault-client";
import { expect, it } from "vitest";
import { sameService, suggestRows } from "./totp-link";

// Security audit 2026-12-28, fourteenth round, finding 12: an address of tens of thousands of "?" or "/" was split at every one of them to get
// its host, for every item in a list. One such address in each item held up the lists of the whole team.
// Here too for every account in an import from Google Authenticator, and a host of 24,000 dots as well.
const item = (id: string, url: string) =>
  ({ id, folderId: null, revision: 1, updatedAt: "", deletedAt: null, payload: newItemPayload({ name: "x", urls: [{ url, match: "domain" }] }) }) as unknown as DecryptedItem;
const account = (issuer: string) => newItemPayload({ name: issuer, username: "me", totp: { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30, issuer } });

it.each([["question marks", `/${"?".repeat(48_000)}`], ["dots in the host", ".a".repeat(24_000)], ["names in the host", `${"@".repeat(48_000)}b`]])("an import next to addresses with many %s is quick", (_, rest) => {
  const items = Array.from({ length: 300 }, (_, i) => item(`i${i}`, `https://a${i}.example${rest}`));
  const start = performance.now();
  suggestRows([account("service"), account("other")], items);
  expect(performance.now() - start).toBeLessThan(1000);
});

it("the service is still found in an ordinary address", () => {
  for (const url of ["https://login.github.com/x?y#z", "github.com:8443", "https://me@github.com/", "HTTPS://GitHub.com"]) expect(sameService(account("github"), item("i", url))).toBe(true);
  expect(sameService(account("github"), item("i", "https://bank.example/github"))).toBe(false);
});
