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

  it("parses a valid env with defaults", () => {
    const c = loadConfig(valid);
    expect(c.port).toBe(3000);
    expect(c.kdfMin).toEqual({ memoryKiB: 65536, iterations: 3 });
    expect(c.tunnelToken).toBeUndefined();
    expect(c.webDistDir).toBeUndefined();
  });
});
