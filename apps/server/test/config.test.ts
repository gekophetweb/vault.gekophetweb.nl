import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const valid = {
  DATABASE_URL: "postgres://vault:vault@db:5432/vault",
  JWT_SECRET: "j".repeat(40),
  SERVER_ENC_KEY: "A".repeat(43),
  PRELOGIN_SECRET: "p".repeat(32),
  SMTP_URL: "smtp://mailpit:1025",
  MAIL_FROM: "vault@example.test",
  APP_ORIGIN: "http://localhost:5173",
};

describe("loadConfig", () => {
  it("throws naming every missing variable", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({})).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({})).toThrow(/SERVER_ENC_KEY/);
  });

  it("names invalid variables (short JWT secret, bad enc key)", () => {
    const run = () => loadConfig({ ...valid, JWT_SECRET: "short", SERVER_ENC_KEY: "nope" });
    expect(run).toThrow(/JWT_SECRET/);
    expect(run).toThrow(/SERVER_ENC_KEY/);
  });

  it("SERVER_ENC_KEY: accepts openssl rand -base64 32 output (+, / and =) and stores it as base64url", () => {
    const bytes = new Uint8Array(32);
    bytes.set([0xfb, 0xef, 0xbe, 0xff, 0xff, 0xff]); // base64 "++++////"
    for (let i = 6; i < 32; i++) bytes[i] = i * 7;
    const b64 = Buffer.from(bytes).toString("base64");
    expect(b64).toMatch(/\+/);
    expect(b64).toMatch(/\//);
    expect(b64.endsWith("=")).toBe(true);
    const want = Buffer.from(bytes).toString("base64url");
    expect(loadConfig({ ...valid, SERVER_ENC_KEY: b64 }).serverEncKey).toBe(want);
    expect(loadConfig({ ...valid, SERVER_ENC_KEY: `${b64}\n` }).serverEncKey).toBe(want);
    expect(loadConfig({ ...valid, SERVER_ENC_KEY: want }).serverEncKey).toBe(want);
    expect(Buffer.from(loadConfig({ ...valid, SERVER_ENC_KEY: b64 }).serverEncKey, "base64url")).toEqual(Buffer.from(bytes));
  });

  it("SERVER_ENC_KEY: refuses anything but exactly 32 bytes, naming the variable and never the value", () => {
    const secretish = Buffer.alloc(31, 0xab).toString("base64");
    for (const bad of [
      secretish,
      Buffer.alloc(33, 0xab).toString("base64"),
      "!".repeat(43),
      "A".repeat(42) + "*",
    ]) {
      let msg = "";
      try {
        loadConfig({ ...valid, SERVER_ENC_KEY: bad });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toMatch(/SERVER_ENC_KEY/);
      expect(msg).not.toContain(bad);
    }
  });

  it("parses a valid env with defaults", () => {
    const c = loadConfig(valid);
    expect(c.port).toBe(3000);
    expect(c.kdfMin).toEqual({ memoryKiB: 65536, iterations: 3 });
    expect(c.tunnelToken).toBeUndefined();
    expect(c.webDistDir).toBeUndefined();
  });
});
