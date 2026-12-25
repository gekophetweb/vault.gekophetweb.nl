import { describe, expect, it } from "vitest";
import { hidesHost as original } from "@vault/core";
import { urlHost } from "./views";
import { hidesHost, webUrl } from "./web-url";

describe("webUrl", () => {
  it("accepts http and https", () => {
    expect(webUrl("https://example.com/login")).toBe("https://example.com/login");
    expect(webUrl("http://example.com")).toBe("http://example.com/");
  });
  it("reads a URL without a scheme as https, a host and port included", () => {
    expect(webUrl("example.com")).toBe("https://example.com/");
    expect(webUrl("example.com:8080/login")).toBe("https://example.com:8080/login");
  });
  it("refuses every other scheme and junk", () => {
    for (const u of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "intent://x#Intent;end", "mailto:a@example.nl", "", "   ", "http://"]) {
      expect(webUrl(u)).toBeNull();
    }
  });
  it("matches the scheme case-insensitively and lower-cases scheme and host", () => {
    expect(webUrl("HTTPS://Example.com/Login")).toBe("https://example.com/Login");
    expect(webUrl("Http://EXAMPLE.com")).toBe("http://example.com/");
    expect(webUrl("JavaScript:alert(1)")).toBeNull();
  });
  it("drops a default port and keeps the rest of the address", () => {
    expect(webUrl("https://example.com:443/a?b=1#c")).toBe("https://example.com/a?b=1#c");
    expect(webUrl("https://example.com?q=1")).toBe("https://example.com/?q=1");
    expect(webUrl("http://[::1]:8080/x")).toBe("http://[::1]:8080/x");
  });
  it("refuses user info, spaces, bad ports and empty hosts", () => {
    for (const u of ["https://google.com@evil.example", "https://exa mple.com", "https://example.com:99999", "https://example.com:x", "https://:80/"]) {
      expect(webUrl(u)).toBeNull();
    }
  });
  it("does not depend on the global URL (React Native has only a regex shim)", () => {
    const Real = globalThis.URL;
    globalThis.URL = function () {
      throw new Error("no URL here");
    } as unknown as typeof URL;
    try {
      expect(webUrl("HTTPS://Example.com/login")).toBe("https://example.com/login");
      expect(webUrl("example.com:8080/login")).toBe("https://example.com:8080/login");
      expect(webUrl("http://example.com")).toBe("http://example.com/");
      expect(webUrl("data:text/html,x")).toBeNull();
    } finally {
      globalThis.URL = Real;
    }
  });

  it.each([
    ["more slashes than two", "https:///evil.example"],
    ["fewer slashes than two", "https:evil.example"],
    ["a line break in the host", "https://bank.example\n.evil.com"],
    ["a tab in the host", "https://bank.example\t.evil.com"],
    ["a space nobody sees", "https://bank.example\u200b.evil.com"],
    ["a mark that turns the text around", "https://\u202emoc.live"],
    ["another sign for the dot", "https://bank.example\u3002evil.com"],
    ["a slash that isn't one", "https://bank.example\u2044login.evil.com"],
    ["no scheme, and no host", "//evil.example"],
    ["a percent-encoded host (ninth round)", "https://github.com%2e%65vil.example"],
  ])("refuses %s: it reads like another address than the one it opens (security review 2026-12-25, seventh round)", (_, url) => {
    expect(webUrl(url)).toBeNull();
  });

  it("has the rule of core, sign for sign", () => {
    for (const url of ["", "https://", "//a.example", "a.example:80/x", "https:80", "https:80a.example", "https:a.example", "https:///a.example", "https://b@a.example", "https://a.example/@", "a\\b"]) {
      expect(hidesHost(url), url).toBe(original(url));
    }
    for (let c = 0; c <= 0xffff; c++) {
      const url = `https://a${String.fromCharCode(c)}b.example`;
      if (hidesHost(url) !== original(url)) expect.fail(`differs for U+${c.toString(16)}`);
    }
  });

  it.each([
    "https://b\u00fccher.example/",
    "https://B\u00dcCHER.example:8443/a?b#c",
    "https://b\u0430nk.example/login", // a Cyrillic a
    "https://bank.example\u2571login.evil.com/", // a line that looks like a slash
    "https://bank.example\u30ce.evil.com/", // a Katakana letter that does too
    "https://bank\ua4f8example.evil.com/", // a Lisu letter that looks like a dot
    "https://\u4f8b\u3048.\u30c6\u30b9\u30c8/",
    "https://\u043f\u0440\u0438\u043c\u0435\u0440.\u0440\u0444/",
    "https://\u{1f600}\u{1f4a9}abc.example/",
    "https://a\uff42c.example/",
  ])("opens %j under the name a browser gives the host, and shows that (security review 2026-12-25, eighth round)", (url) => {
    const real = new URL(url); // Node follows the browsers here
    expect(webUrl(url)).toBe(real.href);
    expect(urlHost(webUrl(url)!)).toBe(real.hostname);
  });

  it("refuses a host with a sign that stands for a slash, or a name too long for one", () => {
    expect(webUrl("https://bank.example\u2100.evil.com/")).toBeNull();
    expect(webUrl(`https://${"\u00fc".repeat(80)}.example/`)).toBeNull();
  });
});
