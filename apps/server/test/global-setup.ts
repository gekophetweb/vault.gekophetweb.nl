import postgres from "postgres";

// Creates vault_test when missing (e.g. an old dev volume without the init script).
export default async function setup(): Promise<void> {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://vault:vault@db:5432/vault_test");
  const dbName = url.pathname.slice(1);
  url.pathname = "/vault";
  const sql = postgres(url.toString(), { max: 1 });
  try {
    const rows = await sql`select 1 from pg_database where datname = ${dbName}`;
    if (rows.length === 0) await sql.unsafe(`create database "${dbName.replace(/"/g, '""')}"`);
  } finally {
    await sql.end();
  }
}
