import { randomBytes } from "node:crypto";
import type { Db } from "./client.js";

/**
 * The connection URL the server itself runs with: a database user `<database>_app` that can read and change the rows of
 * the app's tables and nothing else (no tables made or dropped, no files or programs on the database server, no other
 * users, no migration history). Made or put right here on every start, with a new password that is stored nowhere, by the
 * superuser of `adminUrl`. A login that isn't a superuser comes back as it is: it is limited already, and can't do this.
 */
export async function limitedUrl(db: Pick<Db, "sql">, adminUrl: string): Promise<string> {
  const [me] = await db.sql<{ name: string; database: string; superuser: boolean }[]>`
    select current_user as name, current_database() as database, rolsuper as superuser from pg_roles where rolname = current_user`;
  if (!me?.superuser) return adminUrl;
  const role = `${me.database}_app`;
  // Postgres cuts longer names off, which could name another user.
  if (role === me.name || Buffer.byteLength(role) > 63) throw new Error(`can't make the database user ${role}: rename the database or its superuser`);
  const password = randomBytes(24).toString("hex");
  const [r, d] = [role, me.database].map((n) => `"${n.replaceAll('"', '""')}"`) as [string, string];
  await db.sql.begin(async (sql) => {
    const found = await sql`select 1 from pg_roles where rolname = ${role}`;
    if (found.length === 0) await sql.unsafe(`create role ${r}`);
    // What it set for itself, and groups it was put in, are gone too.
    const groups = await sql<{ name: string }[]>`
      select quote_ident(g.rolname) as name from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = (select oid from pg_roles where rolname = ${role})`;
    for (const g of groups) await sql.unsafe(`revoke ${g.name} from ${r} cascade`);
    await sql.unsafe(`
      alter role ${r} reset all;
      alter role ${r} in database ${d} reset all;
      alter role ${r} with login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit password '${password}';
      revoke create, temporary on database ${d} from public;
      revoke create on schema public from public;
      revoke all on database ${d} from ${r};
      revoke all on schema public from ${r};
      revoke all on all tables in schema public from ${r};
      revoke all on all sequences in schema public from ${r};
      grant connect on database ${d} to ${r};
      grant usage on schema public to ${r};
      grant select, insert, update, delete on all tables in schema public to ${r};
      grant usage, select on all sequences in schema public to ${r};
    `);
  });
  const url = new URL(adminUrl);
  url.username = encodeURIComponent(role);
  url.password = password;
  return url.toString();
}
