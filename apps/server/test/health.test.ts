import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDb, type Db } from "../src/db/client.js";
import { MemoryMailer } from "../src/mail/mailer.js";

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://vault:vault@db:5432/vault_test";

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    ...loadConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      JWT_SECRET: "j".repeat(40),
      SERVER_ENC_KEY: "A".repeat(43),
      PRELOGIN_SECRET: "p".repeat(32),
      SMTP_URL: "smtp://mailpit:1025",
      MAIL_FROM: "vault@example.test",
      APP_ORIGIN: "http://localhost:5173",
    }),
    ...overrides,
  };
}

const realDb = createDb(TEST_DATABASE_URL);
afterAll(async () => {
  await realDb.sql.end();
});

describe("GET /api/health", () => {
  it("returns 200 with ok when the database answers", async () => {
    const app = createApp({
      config: testConfig(),
      db: realDb,
      mailer: new MemoryMailer(),
      clock: () => new Date(),
    });
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", db: "ok" });
  });

  it("returns 503 when the database query rejects", async () => {
    const brokenDb = {
      sql: () => Promise.reject(new Error("down")),
    } as unknown as Db;
    const app = createApp({
      config: testConfig(),
      db: brokenDb,
      mailer: new MemoryMailer(),
      clock: () => new Date(),
    });
    const res = await app.request("/api/health");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "error", db: "error" });
  });
});
