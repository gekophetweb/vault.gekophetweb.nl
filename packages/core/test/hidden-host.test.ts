import { describe, expect, it } from "vitest";
import { hidesHost, matchItem, matchUrl } from "../src/index.js";

const TAB = "https://login.evil.example/";

describe("an address that hides its host (security review 2026-12-25, eighth round)", () => {
  it.each([
    "https://github.com@login.evil.example/",
    "https://login.evil.example\\@github.com/",
    "https:///login.evil.example",
    "https:login.evil.example",
    "https://github.com\u200b.evil.example",
    "https://github.com\u2044login.evil.example",
  ])("%j fits no page, under any rule", (url) => {
    expect(hidesHost(url)).toBe(true);
    for (const rule of ["domain", "host", "exact"] as const) expect(matchUrl(TAB, url, rule)).toBeNull();
    expect(matchItem(TAB, [{ url, match: "domain" }])).toBeNull();
  });

  it.each(["https://github.com\u2571login.evil.example/", "https://github.com\u30ce.evil.example/"])(
    "%j fits no page either: a letter that looks like a slash, in front of an ASCII domain",
    (url) => expect(matchUrl(TAB, url, "domain")).toBeNull(),
  );

  it("an ordinary address still fits, with an @ or other letters in its path", () => {
    expect(matchUrl(TAB, "https://evil.example/@me/b\u00fccher", "domain")).toBe("domain");
    expect(matchUrl("https://xn--bcher-kva.example/", "https://xn--bcher-kva.example/", "host")).toBe("host");
    expect(matchUrl("http://[::1]:8080/", "http://[::1]:8080", "domain")).toBe("domain");
  });
});
