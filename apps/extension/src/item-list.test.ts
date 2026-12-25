import { describe, expect, it } from "vitest";
import { newItemPayload } from "@vault/core";
import type { ItemRow } from "./messages";
import { MAX_LIST_ROWS, buildItemsView, listView } from "./views";

/** Chrome refuses a larger message, and the popup then had no list at all. */
const CHROME_MESSAGE_MAX = 64 * 1024 * 1024;

const row = (id: number, over: Partial<ItemRow> = {}, payload: Parameters<typeof newItemPayload>[0] = { name: `Item ${id}` }): ItemRow => ({
  id: `0190a0a0-0000-7000-8000-${String(id).padStart(12, "0")}`,
  vault: "0190a0a0-0000-7000-8000-0000000000ee",
  vaultName: "Team: T",
  team: true,
  folderId: null,
  revision: 1,
  version: "v".repeat(60_000),
  updatedAt: "",
  match: null,
  payload: newItemPayload(payload),
  ...over,
});

describe("the list as the popup gets it (security review 2026-12-25, eighth round)", () => {
  it("holds what a row shows, and no secret", () => {
    const p = { name: "Bank", username: "ann", password: "s3cret", notes: "n0te", totp: { secret: "JBSWY3DPEHPK3PXP" } };
    const view = listView(buildItemsView([row(1, {}, p), row(2)], "", null));
    expect(view.items[0]).toEqual({ id: row(1).id, vault: row(1).vault, vaultName: "Team: T", team: true, folderId: null, match: null, name: "Bank", username: "ann", password: true, totp: true });
    expect(view.items[1]).toMatchObject({ username: "", password: false, totp: false });
    expect(JSON.stringify(view)).not.toMatch(/s3cret|n0te|JBSWY3DP|vvvv/);
    expect(view.more).toBe(0);
  });

  it("is found by the whole name, also where the row shows only the start", () => {
    const long = row(1, {}, { name: "A".repeat(4000) + "needle" });
    const view = listView(buildItemsView([long], "needle", null));
    expect(view.items).toHaveLength(1);
    expect(view.items[0]!.name.length).toBeLessThan(200);
  });

  it("always fits in a message, and leaves out items of teams before the user's own", () => {
    // Characters that JSON writes as six.
    const big = "\u0001".repeat(20_000);
    const payload = newItemPayload({ name: big, username: big, password: "x", urls: [{ url: "https://a.example" }] });
    const rows = Array.from({ length: 30_000 }, (_, i) => ({ ...row(i, { vaultName: big }), payload }));
    const own = row(99_999, { team: false, vault: "personal", vaultName: "My vault" }, { name: "Zzz mine", urls: [{ url: "https://a.example" }] });
    const view = listView(buildItemsView([...rows, own], "", "https://a.example/"));
    expect(JSON.stringify({ ok: true, value: view }).length).toBeLessThan(CHROME_MESSAGE_MAX);
    expect(view.items).toHaveLength(MAX_LIST_ROWS);
    expect(view.more).toBe(30_001 - MAX_LIST_ROWS);
    expect(view.items.some((r) => r.name === "Zzz mine")).toBe(true);
    expect(view.suggested[0]!.name).toBe("Zzz mine");
  });
});
