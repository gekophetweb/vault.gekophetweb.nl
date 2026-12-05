import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/client.js";
import { MemoryMailer } from "../src/mail/mailer.js";
import { testConfig } from "./helpers/config.js";

const eu = { id: "eu", name: "EU", origin: "https://vault.example.test" };
const usa = { id: "usa", name: "USA", origin: "https://usa.vault.example.test" };

describe("GET /api/regions", () => {
  it("lists the configured regions and this one, cacheable, without auth", async () => {
    const app = createApp({
      config: testConfig({ regions: [eu, usa], region: "usa" }),
      db: {} as Db,
      mailer: new MemoryMailer(),
      clock: () => new Date(),
    });
    const res = await app.request("/api/regions");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ current: "usa", regions: [eu, usa] });
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("content-security-policy")).toBeTruthy();
  });
});
