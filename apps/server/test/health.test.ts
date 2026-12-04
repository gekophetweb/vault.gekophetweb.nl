import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createDb, type Db } from "../src/db/client.js";
import { MemoryMailer } from "../src/mail/mailer.js";
import { TEST_DATABASE_URL, testConfig } from "./helpers/config.js";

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
