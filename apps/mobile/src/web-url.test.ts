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
});
