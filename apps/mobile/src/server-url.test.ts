import { describe, expect, it } from "vitest";
import { normalizeServer } from "./server-url";

describe("normalizeServer", () => {
  it.each([
    ["https://vault.example.com/", false, "https://vault.example.com"],
    ["  HTTPS://Vault.Example.com/app/login ", false, "https://vault.example.com"],
    ["vault.example.com", false, "https://vault.example.com"],
    ["http://10.0.2.2:3000", true, "http://10.0.2.2:3000"],
    ["http://192.168.1.20:3000", true, "http://192.168.1.20:3000"],
  ])("normalizes %s", (input, dev, origin) => expect(normalizeServer(input, dev)).toEqual({ ok: true, origin }));

  it.each([
    ["http://10.0.2.2:3000", false],
    ["http://example.com", true],
    ["ftp://x", true],
    ["", true],
  ])("refuses %s", (input, dev) => expect(normalizeServer(input, dev).ok).toBe(false));

  it.each([
    "http://localhost:3000",
    "http://127.0.0.1:8787",
    "http://[::1]:8787",
    "http://10.1.2.3",
    "http://172.16.0.5:3000",
    "http://172.31.255.1",
  ])("allows dev http to the local machine or a private network: %s", (input) => {
    expect(normalizeServer(input, true).ok).toBe(true);
    expect(normalizeServer(input, false).ok).toBe(false);
  });

  it.each(["http://172.32.0.1", "http://192.169.1.1", "http://11.0.0.1", "http://10.0.2.2.example.com"])(
    "refuses dev http to a public host: %s",
    (input) => expect(normalizeServer(input, true).ok).toBe(false),
  );

  it.each([
    ["https://vault.example.com:443/x", false, "https://vault.example.com"],
    ["https://vault.example.com:8443", false, "https://vault.example.com:8443"],
    ["https://vault.example.com?x=1", false, "https://vault.example.com"],
    ["https://vault.example.com#frag", false, "https://vault.example.com"],
    ["Vault.Example.COM/path?q#f", false, "https://vault.example.com"],
    ["http://[::1]:8787", true, "http://[::1]:8787"],
    ["http://LOCALHOST:80/", true, "http://localhost"],
    ["https://203.0.113.7", false, "https://203.0.113.7"],
  ])("normalizes %s (by hand)", (input, dev, origin) => expect(normalizeServer(input, dev)).toEqual({ ok: true, origin }));

  it.each([
    "not a url",
    "https://not a url",
    "https://user:pw@vault.example.com",
    "https://user@vault.example.com",
    "https://vault.example.com:0",
    "https://vault.example.com:65536",
    "https://vault.example.com:12a",
    "https://vault.example.com.",
    "https://vault..example.com",
    "https://-vault.example.com",
    "https://vault-.example.com",
    "https://vault_example.com",
    "https://",
    "https://:443",
    "https://[::1",
    "https://[zz::1]",
    "https://a:b:c",
    "https://256.1.1.1",
    "https://1.2.3",
    "javascript://alert(1)",
  ])("refuses %s", (input) => expect(normalizeServer(input, true).ok).toBe(false));

  it("does not depend on the global URL (React Native has only a shim)", () => {
    const Real = globalThis.URL;
    globalThis.URL = function () {
      throw new Error("no URL here");
    } as unknown as typeof URL;
    try {
      expect(normalizeServer("https://vault.example.com/", false)).toEqual({ ok: true, origin: "https://vault.example.com" });
      expect(normalizeServer("  HTTPS://Vault.Example.com/app/login ", false)).toEqual({ ok: true, origin: "https://vault.example.com" });
      expect(normalizeServer("vault.example.com", false)).toEqual({ ok: true, origin: "https://vault.example.com" });
      expect(normalizeServer("http://10.0.2.2:3000", true)).toEqual({ ok: true, origin: "http://10.0.2.2:3000" });
      expect(normalizeServer("http://192.168.1.20:3000", true)).toEqual({ ok: true, origin: "http://192.168.1.20:3000" });
      expect(normalizeServer("http://10.0.2.2:3000", false).ok).toBe(false);
      expect(normalizeServer("http://example.com", true).ok).toBe(false);
      expect(normalizeServer("ftp://x", true).ok).toBe(false);
      expect(normalizeServer("", true).ok).toBe(false);
    } finally {
      globalThis.URL = Real;
    }
  });

  it("refuses something that is not an address, with a message", () => {
    const r = normalizeServer("not a url", false);
    expect(r).toMatchObject({ ok: false });
    expect(r.ok === false && r.message.length > 0).toBe(true);
  });
});
