import { readFileSync } from "node:fs";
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

  it("REQUIRE_SIGNED_ROSTERS is on unless switched off", () => {
    const on = (v?: string) => loadConfig({ ...valid, ...(v === undefined ? {} : { REQUIRE_SIGNED_ROSTERS: v }) }).requireSignedRosters;
    for (const v of [undefined, "", "true", "1", "typo"]) expect(on(v), String(v)).toBe(true);
    for (const v of ["false", "0", " FALSE "]) expect(on(v), v).toBe(false);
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

  describe("the public secrets of .env.example", () => {
    // Read from the file itself, so a changed example can't slip past the check.
    const example = Object.fromEntries(
      [...readFileSync(new URL("../../../.env.example", import.meta.url), "utf8").matchAll(/^([A-Z_]+)=(.*?)\r?$/gm)].map((m) => [m[1]!, m[2]!]),
    );

    it.each(["JWT_SECRET", "SERVER_ENC_KEY", "PRELOGIN_SECRET"])("%s is refused in production, naming it and never its value", (name) => {
      const value = example[name]!;
      expect(value).toBeTruthy();
      let msg = "";
      try {
        loadConfig({ ...valid, NODE_ENV: "production", [name]: value });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain(`${name}: is the public example value`);
      expect(msg).not.toContain(value);
    });

    it("SERVER_ENC_KEY is refused in its padded form too", () => {
      const padded = `${example.SERVER_ENC_KEY}=`;
      expect(() => loadConfig({ ...valid, NODE_ENV: "production", SERVER_ENC_KEY: padded })).toThrow(/SERVER_ENC_KEY: is the public example value/);
    });

    it("work outside production, and other secrets work in it", () => {
      expect(loadConfig({ ...valid, ...example }).jwtSecret).toBe(example.JWT_SECRET);
      expect(loadConfig({ ...valid, NODE_ENV: "production" }).production).toBe(true);
    });
  });

  it("parses a valid env with defaults", () => {
    const c = loadConfig(valid);
    expect(c.port).toBe(3000);
    expect(c.kdfMin).toEqual({ memoryKiB: 65536, iterations: 3 });
    expect(c.tunnelToken).toBeUndefined();
    expect(c.webDistDir).toBeUndefined();
  });
});

describe("regions", () => {
  const remote = { ...valid, APP_ORIGIN: "https://vault.example.test" };
  const two = "eu=EU=https://vault.example.test,usa=USA=https://usa.vault.example.test";
  const message = (env: Record<string, string>) => {
    try {
      loadConfig(env);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };

  it("defaults to one region from APP_ORIGIN", () => {
    const c = loadConfig(valid);
    expect(c.regions).toEqual([{ id: "default", name: "localhost", origin: "http://localhost:5173" }]);
    expect(c.region).toBe("default");
  });

  it("parses REGIONS and REGION, trimming entries and ignoring a trailing comma", () => {
    const c = loadConfig({ ...remote, REGIONS: " eu=EU=https://vault.example.test , usa=USA=https://usa.vault.example.test,", REGION: "eu" });
    expect(c.regions).toEqual([
      { id: "eu", name: "EU", origin: "https://vault.example.test" },
      { id: "usa", name: "USA", origin: "https://usa.vault.example.test" },
    ]);
    expect(c.region).toBe("eu");
  });

  it("accepts APP_ORIGIN with a trailing slash", () => {
    expect(loadConfig({ ...remote, APP_ORIGIN: "https://vault.example.test/", REGIONS: two, REGION: "eu" }).region).toBe("eu");
  });

  it("names REGIONS for a bad entry", () => {
    for (const bad of [
      "eu=EU",
      "EU=EU=https://vault.example.test",
      "eu=EU=http://vault.example.test",
      "eu=EU=https://vault.example.test/x",
      "eu= =https://vault.example.test",
      "eu=EU=https://vault.example.test,eu=X=https://b.test",
      "eu=EU=https://vault.example.test,us=EU=https://b.test",
      "eu=EU=https://vault.example.test,us=US=https://vault.example.test",
    ]) {
      expect(message({ ...remote, REGIONS: bad, REGION: "eu" }), bad).toMatch(/REGIONS:/);
    }
  });

  it("names REGION when missing, unknown, not this origin, or set without REGIONS", () => {
    expect(message({ ...remote, REGIONS: two })).toMatch(/REGION:/);
    expect(message({ ...remote, REGIONS: two, REGION: "xx" })).toMatch(/REGION:/);
    expect(message({ ...remote, REGIONS: two, REGION: "usa" })).toMatch(/REGION:/);
    expect(message({ ...remote, REGION: "eu" })).toMatch(/REGION:/);
  });

  it("allows http for localhost", () => {
    expect(loadConfig({ ...valid, REGIONS: "dev=Dev=http://localhost:5173", REGION: "dev" }).regions).toHaveLength(1);
  });
});
