import { describe, expect, it } from "vitest";
import { ipAllowed, MAX_IP_ENTRIES, normalizeEntry } from "../src/teams/ip-allowlist.js";

describe("normalizeEntry", () => {
  it("turns single addresses into host ranges", () => {
    expect(normalizeEntry("203.0.113.7")).toBe("203.0.113.7/32");
    expect(normalizeEntry("2001:db8::1")).toBe("2001:db8::1/128");
  });
  it("trims and zeroes host bits", () => {
    expect(normalizeEntry(" 10.1.2.3/8 ")).toBe("10.0.0.0/8");
    expect(normalizeEntry("2001:db8::/32")).toBe("2001:db8::/32");
    expect(normalizeEntry("2001:db8:ffff::1/32")).toBe("2001:db8::/32");
  });
  it("rejects what is not an address or range", () => {
    for (const bad of ["nope", "10.0.0.0/33", "2001:db8::/129", "", "10.0.0.0/", "10.0.0.0/08x", "1.2.3"]) {
      expect(normalizeEntry(bad), bad).toBeNull();
    }
  });
  it("caps the list at 100", () => {
    expect(MAX_IP_ENTRIES).toBe(100);
  });
});

describe("ipAllowed", () => {
  it("allows anything with an empty list", () => {
    expect(ipAllowed([], undefined)).toBe(true);
    expect(ipAllowed([], "203.0.113.9")).toBe(true);
  });
  it("matches IPv4 ranges", () => {
    expect(ipAllowed(["10.0.0.0/8"], "10.9.9.9")).toBe(true);
    expect(ipAllowed(["10.0.0.0/8"], "11.0.0.1")).toBe(false);
  });
  it("matches an IPv4-mapped IPv6 client against an IPv4 rule", () => {
    expect(ipAllowed(["203.0.113.0/24"], "::ffff:203.0.113.7")).toBe(true);
  });
  it("matches IPv6 ranges", () => {
    expect(ipAllowed(["2001:db8::/32"], "2001:db8:1::5")).toBe(true);
    expect(ipAllowed(["2001:db8::/32"], "2001:db9::5")).toBe(false);
  });
  it("blocks an unknown or malformed client address when a list is set", () => {
    expect(ipAllowed(["10.0.0.0/8"], undefined)).toBe(false);
    expect(ipAllowed(["10.0.0.0/8"], "garbage")).toBe(false);
  });
});
