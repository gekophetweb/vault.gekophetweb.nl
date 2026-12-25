import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { newItemPayload } from "@vault/core";
import { fillTab } from "./fill-handler";
import { buildItemsView } from "./views";

let exec: ReturnType<typeof vi.fn>;
beforeEach(() => {
  exec = vi.fn().mockResolvedValue([{ result: "filled" }]);
  (browser.scripting as unknown as { executeScript: unknown }).executeScript = exec;
  vi.spyOn(browser.tabs, "get").mockResolvedValue({ id: 7, url: "https://login.evil.example/" } as never);
});

// Since round seven such an address has no Open button; it was still suggested on, and filled in, the hidden site.
describe("an item whose address hides its host (security review 2026-12-25, eighth round)", () => {
  it.each([
    "https://github.com@evil.example/login",
    "https://login.evil.example\\@github.com/login",
    "https:///login.evil.example",
    "https://github.com\u2044login.evil.example",
    "https://github.com\u2571login.evil.example",
    "https://github.com\u200b.evil.example",
  ])("%j is not suggested, and filled only after asking", async (url) => {
    const payload = newItemPayload({ name: "GitHub", username: "team", password: "s3cret", urls: [{ url }] });
    const row = { id: "1", vault: "t", vaultName: "Team: T", team: true, folderId: null, revision: 1, version: "1", updatedAt: "", payload, match: null };
    expect(buildItemsView([row], "", "https://login.evil.example/").suggested).toEqual([]);
    expect(await fillTab(payload, { tabId: 7, confirmed: false })).toMatchObject({ filled: false, reason: "needs_confirm" });
    expect(exec).not.toHaveBeenCalled();
  });
});
