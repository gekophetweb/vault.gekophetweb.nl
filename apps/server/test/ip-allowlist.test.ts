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
  it("rejects an address with a zone id instead of throwing", () => {
    expect(normalizeEntry("fe80::1%eth0")).toBeNull();
    expect(normalizeEntry("fe80::%eth0/64")).toBeNull();
  });
  it("reads an IPv4-mapped range in IPv6 prefix terms", () => {
    expect(normalizeEntry("::ffff:203.0.113.7/120")).toBe("203.0.113.0/24");
    expect(normalizeEntry("::ffff:203.0.113.7/128")).toBe("203.0.113.7/32");
    expect(normalizeEntry("::ffff:203.0.113.7")).toBe("203.0.113.7/32");
    // A mapped address with an IPv4-sized prefix would mean a huge IPv6 range: refused, not read as /24.
    expect(normalizeEntry("::ffff:203.0.113.7/24")).toBeNull();
  });
  it("caps the list at 100", () => {
    expect(MAX_IP_ENTRIES).toBe(100);
  });
});

describe("ipAllowed", () => {
  it("allows anything with an empty list", async () => {
    expect(await ipAllowed([], undefined)).toBe(true);
    expect(await ipAllowed([], "203.0.113.9")).toBe(true);
  });
  it("matches IPv4 ranges", async () => {
    expect(await ipAllowed(["10.0.0.0/8"], "10.9.9.9")).toBe(true);
    expect(await ipAllowed(["10.0.0.0/8"], "11.0.0.1")).toBe(false);
  });
  it("matches an IPv4-mapped IPv6 client against an IPv4 rule", async () => {
    expect(await ipAllowed(["203.0.113.0/24"], "::ffff:203.0.113.7")).toBe(true);
  });
  it("matches IPv6 ranges", async () => {
    expect(await ipAllowed(["2001:db8::/32"], "2001:db8:1::5")).toBe(true);
    expect(await ipAllowed(["2001:db8::/32"], "2001:db9::5")).toBe(false);
  });
  it("an IPv6 range never lets an IPv4 client in, however wide", async () => {
    for (const range of ["::/0", "::/1", "::/64", "::/80"]) {
      expect(await ipAllowed([range], "203.0.113.9"), range).toBe(false);
      expect(await ipAllowed([range], "::ffff:203.0.113.9"), range).toBe(false);
      expect(await ipAllowed([range], "::ffff:cb00:7109"), range).toBe(false);
    }
    expect(await ipAllowed(["::/0"], "2001:db8::1")).toBe(true);
    expect(await ipAllowed(["0.0.0.0/0"], "2001:db8::1")).toBe(false);
    expect(await ipAllowed(["::/0", "0.0.0.0/0"], "203.0.113.9")).toBe(true);
  });
  it("matches an IPv4-mapped client written in hex against an IPv4 rule", async () => {
    expect(await ipAllowed(["203.0.113.0/24"], "::ffff:cb00:7109")).toBe(true);
  });
  it("matches a link-local client with a zone id", async () => {
    expect(await ipAllowed(["fe80::/10"], "fe80::1%eth0")).toBe(true);
  });
  it("gives the same answer when the same list is checked again", async () => {
    const list = ["10.0.0.0/8", "2001:db8::/32"];
    for (let i = 0; i < 3; i++) {
      expect(await ipAllowed(list, "10.1.1.1")).toBe(true);
      expect(await ipAllowed(list, "11.1.1.1")).toBe(false);
    }
    expect(await ipAllowed(["11.0.0.0/8"], "11.1.1.1")).toBe(true);
  });
  it("blocks an unknown or malformed client address when a list is set", async () => {
    expect(await ipAllowed(["10.0.0.0/8"], undefined)).toBe(false);
    expect(await ipAllowed(["10.0.0.0/8"], "garbage")).toBe(false);
  });
});
