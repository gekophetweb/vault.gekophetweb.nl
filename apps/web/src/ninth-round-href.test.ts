import { expect, it } from "vitest";
import { webHref } from "./components/ItemList";

// Security review 2026-12-25, ninth round, finding 15: the web app linked a percent-encoded host, which the row shows as stored,
// so it read "github.com%2e%65..." where the browser opens github.com.evil.example.
const HIDDEN = "https://github.com" + [...".evil.example"].map((c) => "%" + c.charCodeAt(0).toString(16)).join("");

it("gives no link for a percent-encoded host, but does for one with a percent sign behind it", () => {
  expect(webHref(HIDDEN)).toBeNull();
  expect(webHref("https://example.com/a%20b")).toBe("https://example.com/a%20b");
});

it("a user name in front of the host gives no link", () => {
  expect(webHref("https://github.com@login.evil.example/")).toBeNull();
});
