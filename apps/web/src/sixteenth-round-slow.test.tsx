import { readFileSync } from "node:fs";
import { render } from "@testing-library/react";
import { newItemPayload } from "@vault/core";
import type { DecryptedItem } from "@vault/vault-client";
import { describe, expect, it, vi } from "vitest";
import { LinkAccounts } from "./components/LinkAccounts";
import { suggestRows } from "./totp-link";

// Security audit 2026-12-31, sixteenth round.
const item = (id: string, name: string, urls: { url: string }[] = []) =>
  ({ id, folderId: null, revision: 1, updatedAt: "", deletedAt: null, payload: newItemPayload({ name, urls }) }) as unknown as DecryptedItem;
const account = (issuer: string) => newItemPayload({ name: issuer, username: "me", totp: { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30, issuer } });
const many = Array.from({ length: 2_700 }, () => ({ url: "a.bc" }));

describe("linking codes next to very long items of a team (finding 15)", () => {
  it.each<[string, (i: number) => DecryptedItem]>([
    ["names of 40,000 signs", (i) => item(`i${i}`, `${i}${"a.".repeat(20_000)}`)],
    ["2,700 addresses each", (i) => item(`i${i}`, `Service number ${i}`, many)],
  ])("each choice is quick: %s", { timeout: 60_000 }, (_, make) => {
    const items = Array.from({ length: 300 }, (_, i) => make(i));
    const rows = suggestRows(Array.from({ length: 5 }, (_, i) => account(`service${i}x`)), items);
    const t = performance.now();
    for (let n = 0; n < 5; n++) suggestRows(rows.map((r) => r.payload), items);
    expect(performance.now() - t).toBeLessThan(1_500);
    render(<LinkAccounts rows={rows} items={items} onChange={vi.fn()} />).unmount();
  });
  it("still finds the item by its name or its address", () => {
    const items = [item("a", "GitHub"), item("b", "Work", [{ url: "https://login.example.com" }])];
    expect(suggestRows([account("GitHub"), account("Example")], items).map((r) => JSON.stringify(r).includes('"a"') || JSON.stringify(r).includes('"b"'))).toEqual([true, true]);
  });
});

// Real Chrome needed 41 s for 10,000 rows with names in several scripts, and 0.8 s with this. jsdom has no layout, so only the rule is looked at.
it("rows further down a list are only laid out once they come near (finding 14)", () => {
  for (const [file, rows] of [["src/styles.css", ".item-list li:nth-child(n + 31)"], ["../extension/src/styles.css", ".row"]] as const) {
    const css = readFileSync(file, "utf8").replace(/\r|\/\*[\s\S]*?\*\//g, "");
    const rule = css.split("}").find((r) => r.includes(`${rows} {`) && r.includes("content-visibility: auto"));
    expect(rule, file).toMatch(/contain-intrinsic-size: auto none auto [\d.]+rem/);
  }
});
