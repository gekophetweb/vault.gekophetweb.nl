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

  it("refuses something that is not an address, with a message", () => {
    const r = normalizeServer("not a url", false);
    expect(r).toMatchObject({ ok: false });
    expect(r.ok === false && r.message.length > 0).toBe(true);
  });
});
