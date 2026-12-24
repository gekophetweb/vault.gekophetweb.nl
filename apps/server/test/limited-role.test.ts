import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { limitedUrl } from "../src/db/limited-role.js";
import { TEST_DATABASE_URL } from "./helpers/config.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();
const NAME = `${new URL(TEST_DATABASE_URL).pathname.slice(1)}_app`;

/** What `run` answers, or the SQLSTATE it was refused with. */
const attempt = (run: Promise<unknown>): Promise<unknown> => run.then(() => "ok", (e: { code?: string }) => e.code);

async function as<T>(url: string, fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

describe("limitedUrl", () => {
  afterAll(async () => {
    const sql = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
    await sql.unsafe(`drop owned by "${NAME}"; drop role "${NAME}"`);
    await sql.end();
  });

  it("names a user of this database only, who can use the rows and nothing else", async () => {
    const url = await limitedUrl(db, TEST_DATABASE_URL);
    const was = new URL(TEST_DATABASE_URL);
    const now = new URL(url);
    expect([now.host, now.pathname, now.username]).toEqual([was.host, was.pathname, NAME]);
    expect(now.password).not.toBe(was.password);
    await as(url, async (sql) => {
      const [me] = await sql`select rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls from pg_roles where rolname = current_user`;
      expect(me).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false });
      const id = crypto.randomUUID();
      expect(await attempt(sql`insert into teams (id, sync_epoch) values (${id}, 'x')`)).toBe("ok");
      expect(await attempt(sql`update teams set sync_epoch = 'y' where id = ${id}`)).toBe("ok");
      expect(await sql`select sync_epoch from teams where id = ${id}`).toEqual([{ sync_epoch: "y" }]);
      expect(await attempt(sql`delete from teams where id = ${id}`)).toBe("ok");
      const refused = [
        "drop table teams",
        "truncate teams",
        "alter table teams add column x int",
        "create table mine (x int)",
        "create temp table mine (x int)",
        "create schema mine",
        "create role mine",
        "select * from drizzle.__drizzle_migrations",
        "select pg_read_file('/etc/passwd')",
        "copy teams to program 'cat'",
        "copy teams from '/etc/passwd'",
        "select rolpassword from pg_authid",
      ];
      for (const q of refused) expect([q, await attempt(sql.unsafe(q))]).toEqual([q, "42501"]);
    });
  });

  it("gives a new password every time, and reaches every table", async () => {
    const first = await limitedUrl(db, TEST_DATABASE_URL);
    const second = await limitedUrl(db, TEST_DATABASE_URL);
    expect(await as(first, (sql) => attempt(sql`select 1`))).toBe("28P01");
    const missing = await as(second, (sql) => sql`
      select relname from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace
      and not (has_table_privilege(oid, 'select') and has_table_privilege(oid, 'insert') and has_table_privilege(oid, 'update') and has_table_privilege(oid, 'delete'))`);
    expect([...missing]).toEqual([]);
  });

  it("takes away rights the user had got since", async () => {
    await limitedUrl(db, TEST_DATABASE_URL);
    await db.sql.unsafe(`alter role "${NAME}" superuser createrole; grant truncate on teams to "${NAME}"`);
    const url = await limitedUrl(db, TEST_DATABASE_URL);
    expect(await as(url, (sql) => attempt(sql`truncate teams`))).toBe("42501");
  });

  it("undoes what the user set for itself, and the groups it was put in", async () => {
    const first = await limitedUrl(db, TEST_DATABASE_URL);
    await as(first, (sql) => sql.unsafe(`alter role "${NAME}" set statement_timeout = '1ms'; alter role "${NAME}" in database "${new URL(TEST_DATABASE_URL).pathname.slice(1)}" set lock_timeout = '1ms'`));
    await db.sql.unsafe(`grant pg_read_server_files, pg_monitor to "${NAME}"`);
    const url = await limitedUrl(db, TEST_DATABASE_URL);
    expect([...(await db.sql`select setconfig from pg_db_role_setting s join pg_roles r on r.oid = s.setrole where rolname = ${NAME}`)]).toEqual([]);
    expect([...(await db.sql`select roleid::regrole::text from pg_auth_members where member = ${NAME}::regrole`)]).toEqual([]);
    expect(await as(url, (sql) => attempt(sql`select pg_sleep(0.05)`))).toBe("ok");
  });

  it("keeps a login that isn't a superuser: it is limited already, and can't make users", async () => {
    const url = await limitedUrl(db, TEST_DATABASE_URL);
    const sql = postgres(url, { max: 1 });
    try {
      expect(await limitedUrl({ sql }, url)).toBe(url);
    } finally {
      await sql.end();
    }
  });
});
