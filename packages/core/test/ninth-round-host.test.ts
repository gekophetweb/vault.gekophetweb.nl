import { describe, expect, it } from "vitest";
import { hidesHost, matchItem, matchUrl } from "../src/index.js";

// Security review 2026-12-25, ninth round, finding 15: the domain rule compares through tldts, which decodes a percent-encoded
// host like a browser, so an address that reads "github.com" plus gibberish fitted evil.example.

const TAB = "https://login.evil.example/";
/** "https://github.com.evil.example", with everything after github.com percent-encoded. */
const HIDDEN = "https://github.com" + [...".evil.example"].map((c) => "%" + c.charCodeAt(0).toString(16)).join("");

describe("a percent-encoded host doesn't fit the site it hides", () => {
  it("reads as github.com, opens evil.example, and fits neither", () => {
    expect(HIDDEN).toBe("https://github.com%2e%65%76%69%6c%2e%65%78%61%6d%70%6c%65");
    // What a browser makes of it.
    expect(new URL(HIDDEN).hostname).toBe("github.com.evil.example");
    expect(hidesHost(HIDDEN)).toBe(true);
    expect(matchUrl(TAB, HIDDEN, "domain")).toBeNull();
    expect(matchItem(TAB, [{ url: HIDDEN, match: "domain" }])).toBeNull();
    // Behind the host it is nothing special.
    expect(matchUrl(TAB, "https://login.evil.example/a%20b?c=%2f", "domain")).toBe("domain");
  });

  it("the same trick without encoding is refused since round 8", () => {
    expect(matchUrl(TAB, "https://github.com@login.evil.example/", "domain")).toBeNull();
    expect(matchUrl(TAB, "https://github.com\u2044login.evil.example/", "domain")).toBeNull();
  });

  it("the encoded form of what round 8 refuses is refused too: a slash look-alike (U+2571) and an unseen mark (U+00AD)", () => {
    expect(matchUrl(TAB, "https://github.com\u2571login.evil.example/", "domain")).toBeNull();
    expect(matchUrl(TAB, "https://github.com%E2%95%B1login.evil.example/", "domain")).toBeNull();
    expect(matchUrl(TAB, "https://github.com\u00ad.evil.example/", "domain")).toBeNull();
    expect(matchUrl(TAB, "https://github.com%C2%AD.evil.example/", "domain")).toBeNull();
  });
});
