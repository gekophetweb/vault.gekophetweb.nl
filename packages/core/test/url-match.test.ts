import { describe, expect, it } from "vitest";
import { MATCH_RANK, isWebUrl, matchItem, matchUrl, siteOrigin } from "../src/url-match.js";

describe("matchUrl", () => {
  const cases: [string, string, string, string | null, string][] = [
    ["https://login.example.co.uk/a", "https://example.co.uk", "domain", "domain", "co.uk registrable domain"],
    ["https://a.github.io", "https://b.github.io", "domain", null, "private suffix"],
    ["https://a.github.io", "https://a.github.io/x", "domain", "domain", "same private domain"],
    ["https://evil.co.uk", "https://example.co.uk", "domain", null, "public suffix is not shared"],
    ["https://login.example.com/x", "https://login.example.com", "host", "host", "same host"],
    ["https://www.example.com", "https://login.example.com", "host", null, "different host"],
    ["https://example.com:8443/", "https://example.com", "host", "host", "port on the tab only"],
    ["https://example.com/", "https://example.com:8443", "host", "host", "port on the item only"],
    ["https://example.com:8443/", "https://example.com:9443", "host", "host", "different ports"],
    ["https://www.example.com:8443/", "https://example.com:8443", "host", null, "same port, different host"],
    ["https://example.com:8443/a", "https://example.com/a", "exact", null, "exact still needs the port"],
    ["https://example.com:443/", "https://example.com", "host", "host", "default port"],
    ["http://example.com:80/", "http://example.com", "host", "host", "default http port"],
    ["https://example.com:8443/", "https://example.com:8443", "host", "host", "same port"],
    ["https://example.com/login?next=1#f", "https://example.com/login", "exact", "exact", "query and fragment ignored"],
    ["https://example.com/login/", "https://example.com/login", "exact", "exact", "trailing slash"],
    ["https://example.com/other", "https://example.com/login", "exact", null, "path differs"],
    ["http://example.com/login", "https://example.com/login", "exact", null, "scheme differs"],
    ["https://example.com", "https://example.com", "never", null, "never"],
    ["https://example.com/x", "  EXAMPLE.com/login ", "domain", "domain", "no scheme, case, spaces"],
    ["http://localhost:5173/", "http://localhost:3000", "domain", "domain", "localhost, port ignored"],
    ["http://localhost:3000/a", "localhost:3000", "domain", "domain", "localhost same port"],
    ["http://192.168.1.10/", "192.168.1.10", "domain", "domain", "ip by host"],
    ["http://192.168.1.11/", "192.168.1.10", "domain", null, "other ip"],
    ["http://[::1]:8080/", "http://[::1]:8080", "domain", "domain", "ipv6"],
    ["https://example.com", "not a url", "domain", null, "garbage"],
    ["https://example.com", "", "domain", null, "empty"],
    ["chrome://extensions", "chrome://extensions", "exact", null, "non-web tab"],
    ["https://example.com", "ftp://example.com", "domain", null, "non-web item"],
    ["https://user:pw@example.com/", "https://example.com", "host", "host", "userinfo dropped"],
  ];
  it.each(cases)("%s vs %s (%s) -> %s [%s]", (tab, item, rule, expected) => {
    expect(matchUrl(tab, item, rule as "domain")).toBe(expected);
  });
});

describe("matchItem", () => {
  it("returns the strongest match", () => {
    expect(
      matchItem("https://login.example.com/x", [
        { url: "https://example.com", match: "domain" },
        { url: "https://login.example.com", match: "host" },
      ]),
    ).toBe("host");
  });
  it("is null with no matches or no urls", () => {
    expect(matchItem("https://a.com", [])).toBeNull();
    expect(matchItem("https://a.com", [{ url: "https://b.com", match: "domain" }])).toBeNull();
  });
});

describe("MATCH_RANK, isWebUrl, siteOrigin", () => {
  it("ranks exact above host above domain", () => {
    expect(MATCH_RANK).toEqual({ exact: 3, host: 2, domain: 1 });
  });
  it("isWebUrl", () => {
    expect(isWebUrl("https://a.com")).toBe(true);
    expect(isWebUrl("HTTP://a.com")).toBe(true);
    expect(isWebUrl("about:addons")).toBe(false);
    expect(isWebUrl("a.com")).toBe(false);
  });
  it("siteOrigin", () => {
    expect(siteOrigin("https://login.example.com/path?q")).toBe("https://login.example.com");
    expect(siteOrigin("http://localhost:5173/x")).toBe("http://localhost:5173");
    expect(siteOrigin("https://example.com:443/x")).toBe("https://example.com");
    expect(siteOrigin("file:///C:/x.html")).toBeNull();
  });
  it("reads a backslash like a slash, as browsers do", () => {
    expect(siteOrigin("https://evil.test\\@bank.com/x")).toBe("https://evil.test");
    expect(matchUrl("https://evil.test\\@bank.com/", "https://bank.com", "domain")).toBeNull();
    expect(matchUrl("https://bank.com\\path", "https://bank.com/path", "exact")).toBe("exact");
  });
});
