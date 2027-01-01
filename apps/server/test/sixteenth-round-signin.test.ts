import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { loginBody, registerAndVerify, setup } from "./helpers/auth.js";
import * as schema from "../src/db/schema.js";
import { TEST_DATABASE_URL } from "./helpers/config.js";
import { withTestDb } from "./helpers/db.js";

// Security audit 2026-12-31, sixteenth round, finding 13: a wrong sign-in was answered faster for an address whose owner signed in
// from the same network before, as less of it was counted.
withTestDb();
const MANY = { limit: 1e9, windowMs: 1000 };
const rateLimits = { login: MANY, register: MANY };
const from = (ip: string) => ({ "cf-connecting-ip": ip });
const NET = "203.0.113.9";

describe("wrong sign-ins from one address", () => {
  it("write as much to the database for an account that signed in from there as for any other address", async () => {
    let queries: string[] = [];
    const sql = postgres(TEST_DATABASE_URL, { onnotice: () => {} });
    const counted = { sql, orm: drizzle(sql, { schema, logger: { logQuery: (q) => void queries.push(q) } }) };
    const s = setup(counted, { rateLimits });
    const { authKey } = await registerAndVerify(s, "here@example.com");
    await s.post("/api/auth/login", loginBody(authKey, "here@example.com"), from(NET));
    await registerAndVerify(s, "elsewhere@example.com");
    const writes = async (email: string) => {
      queries = [];
      expect((await s.post("/api/auth/login", loginBody("x".repeat(43), email), from(NET))).status).toBe(401);
      return queries.filter((q) => /^(insert|update|delete)/i.test(q) && !q.includes("audit_log")).length;
    };
    const out = { here: await writes("here@example.com"), elsewhere: await writes("elsewhere@example.com"), nobody: await writes("nobody@example.com") };
    expect(out).toEqual({ here: 4, elsewhere: 4, nobody: 4 });
    await sql.end();
  });
});
