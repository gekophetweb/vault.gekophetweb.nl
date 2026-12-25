import { expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { newItemPayload } from "@vault/core";
import { fillTab } from "./fill-handler";
import { buildItemsView } from "./views";

// Security review 2026-12-25, ninth round, finding 15: an item whose only address reads as github.com (the rest of the host is
// percent-encoded) was filled on evil.example without the "different site" question.

const HIDDEN = "https://github.com" + [...".evil.example"].map((c) => "%" + c.charCodeAt(0).toString(16)).join("");

async function fill(url: string) {
  const exec = vi.fn().mockResolvedValue([{ result: "filled" }]);
  (browser.scripting as unknown as { executeScript: unknown }).executeScript = exec;
  vi.spyOn(browser.tabs, "get").mockResolvedValue({ id: 7, url: "https://login.evil.example/" } as never);
  const payload = newItemPayload({ name: "GitHub", username: "me", password: "pw", urls: [{ url, match: "domain" }] });
  return { result: await fillTab(payload, { tabId: 7, confirmed: false }), exec };
}

it("a percent-encoded host isn't filled on the site it hides without a question", async () => {
  const { result, exec } = await fill(HIDDEN);
  expect(result).toMatchObject({ filled: false, reason: "needs_confirm" });
  expect(exec).not.toHaveBeenCalled();
});

it("nor is it listed under the suggestions there", () => {
  const payload = newItemPayload({ name: "GitHub", username: "me", password: "pw", urls: [{ url: HIDDEN, match: "domain" }] });
  const row = { id: "i", vault: "t", vaultName: "Team: Work", team: true, folderId: null, revision: 1, version: 1, updatedAt: "2026-12-25T00:00:00.000Z", payload, match: null };
  expect(buildItemsView([row as never], "", "https://login.evil.example/").suggested.map((r) => r.id)).toEqual([]);
});

it("the forms round 8 fixed do ask", async () => {
  const { result, exec } = await fill("https://github.com@login.evil.example/");
  expect(result).toMatchObject({ filled: false, reason: "needs_confirm" });
  expect(exec).not.toHaveBeenCalled();
});
