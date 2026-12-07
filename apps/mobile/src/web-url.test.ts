import { describe, expect, it } from "vitest";
import { webUrl } from "./web-url";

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
});
