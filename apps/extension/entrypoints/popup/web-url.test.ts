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
  ])("refuses %s: it reads like another address than the one it opens (security review 2026-12-25, seventh round)", (_, url) => {
    expect(webUrl(url)).toBeNull();
  });

  it("still opens a host with letters of other alphabets, and a space in the path", () => {
    expect(webUrl("https://b\u00fccher.example/a b")).toBe("https://xn--bcher-kva.example/a%20b");
  });
});
