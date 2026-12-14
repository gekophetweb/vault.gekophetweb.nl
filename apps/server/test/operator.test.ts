import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { MemoryMailer } from "../src/mail/mailer.js";
import { requireAuth, requireOperator, type AuthEnv } from "../src/auth/middleware.js";
import { setOperator } from "../src/db/operator.js";
import { bearer, loginOk, newUser, registerAndVerify, setup } from "./helpers/auth.js";
import { testConfig } from "./helpers/config.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();

/** A tiny app guarded by requireAuth + requireOperator, sharing the db with the real app. */
function guarded(s: ReturnType<typeof setup>) {
  const deps = {
    config: testConfig({ kdfMin: { memoryKiB: 1024, iterations: 1 } }),
    db,
    mailer: new MemoryMailer(),
    clock: () => new Date(s.now.t),
  };
  const app = new Hono<AuthEnv>();
  app.get("/ops", requireAuth(deps), requireOperator(deps), (c) => c.json({ ok: true }));
  return app;
}

describe("setOperator", () => {
  it("grants, is idempotent, reports unknown emails and audits without an ip hash", async () => {
    const s = setup(db);
    await registerAndVerify(s, "alice@example.com");
    expect(await setOperator(db, "ALICE@example.com", true)).toBe("granted");
    expect(await setOperator(db, "ALICE@example.com", true)).toBe("unchanged");
    expect(await setOperator(db, "nobody@example.com", true)).toBe("not_found");
    expect(await setOperator(db, "alice@example.com", false)).toBe("revoked");
    expect(await setOperator(db, "alice@example.com", false)).toBe("unchanged");

    const rows = await db.sql`select event, ip_hash, user_agent from audit_log where event like 'operator_%' order by created_at, id`;
    expect(rows.map((r) => r.event)).toEqual(["operator_granted", "operator_revoked"]);
    expect(rows.every((r) => r.ip_hash === null && r.user_agent === null)).toBe(true);
  });
});

describe("setOperator atomicity", () => {
  it("leaves the flag unchanged when the audit insert fails", async () => {
    const s = setup(db);
    await registerAndVerify(s, "alice@example.com");
    await db.sql.unsafe(`
      create or replace function operator_test_fail() returns trigger as $$
      begin raise exception 'forced failure'; end $$ language plpgsql;
      create trigger operator_test_fail before insert on audit_log
        for each row execute function operator_test_fail();
    `);
    try {
      await expect(setOperator(db, "alice@example.com", true)).rejects.toThrow();
    } finally {
      await db.sql.unsafe("drop trigger operator_test_fail on audit_log; drop function operator_test_fail();");
    }
    const rows = await db.sql`select is_operator from users where lower(email) = 'alice@example.com'`;
    expect(rows[0]!.is_operator).toBe(false);
  });
});

describe("GET /api/account isOperator", () => {
  it("is false by default and true after the grant", async () => {
    const s = setup(db);
    const u = await newUser(s, "alice@example.com");
    const info = async () => (await (await s.app.request("/api/account", { headers: u.auth })).json()) as { isOperator: boolean };
    expect((await info()).isOperator).toBe(false);
    await setOperator(db, "alice@example.com", true);
    expect((await info()).isOperator).toBe(true);
  });
});

describe("requireOperator", () => {
  it("answers 404 to a normal user and 200 to an operator", async () => {
    const s = setup(db);
    const app = guarded(s);
    const u = await newUser(s, "alice@example.com");
    const res = await app.request("/ops", { headers: u.auth });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
    await setOperator(db, "alice@example.com", true);
    expect((await app.request("/ops", { headers: u.auth })).status).toBe(200);
  });

  it("rejects unauthenticated callers with 401", async () => {
    const s = setup(db);
    expect((await guarded(s).request("/ops")).status).toBe(401);
  });

  it("revocation takes effect on the same access token", async () => {
    const s = setup(db);
    const app = guarded(s);
    const reg = await registerAndVerify(s, "alice@example.com");
    const session = await loginOk(s, reg.authKey);
    const h = bearer(session.accessToken);
    await setOperator(db, "alice@example.com", true);
    expect((await app.request("/ops", { headers: h })).status).toBe(200);
    await setOperator(db, "alice@example.com", false);
    expect((await app.request("/ops", { headers: h })).status).toBe(404);
  });
});
