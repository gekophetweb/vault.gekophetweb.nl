import { describe, expect, it } from "vitest";
import { urlHost } from "../src/index.js";

describe("urlHost", () => {
  it("names the host a browser opens", () => {
    // A browser ends the host at a backslash as at a slash, and drops tabs and line breaks (security review 2026-12-21, finding 5).
    expect(urlHost("https://evil.example\\@bank.example/login")).toBe("evil.example");
    expect(urlHost("https:\\\\evil.example\\login")).toBe("evil.example");
    expect(urlHost("https://evil.exa\tmple/")).toBe("evil.example");
    expect(urlHost("https://bank.example@evil.example/")).toBe("evil.example");
    expect(urlHost("example.com:8080/x")).toBe("example.com");
  });
});
