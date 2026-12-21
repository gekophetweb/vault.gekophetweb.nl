import { describe, expect, it } from "vitest";
import { webUrl } from "./web-url";

describe("webUrl", () => {
  it("opens http(s) and plain hosts, nothing else", () => {
    expect(webUrl("example.com/login")).toBe("https://example.com/login");
    expect(webUrl("example.com:8080/x")).toBe("https://example.com:8080/x");
    expect(webUrl("http://example.com")).toBe("http://example.com/");
    expect(webUrl("javascript:alert(1)")).toBeNull();
    expect(webUrl("data:text/html,x")).toBeNull();
  });

  it("refuses a URL with a user name or password, which reads like another site than it opens", () => {
    expect(webUrl("https://bank.example@evil.example/")).toBeNull();
    expect(webUrl("bank.example:pw@evil.example")).toBeNull();
  });

  it("refuses a backslash, which a browser reads as a slash (security review 2026-12-21, finding 5)", () => {
    expect(webUrl("https://evil.example\\@bank.example/login")).toBeNull();
    expect(webUrl("https:\\\\evil.example")).toBeNull();
  });
});
