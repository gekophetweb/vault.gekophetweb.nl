import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import * as schema from "./schema.js";

export type Db = { sql: Sql; orm: PostgresJsDatabase<typeof schema> };

/** `quiet` drops Postgres NOTICE messages (migrations print "already exists, skipping" on every boot). */
export function createDb(url: string, opts: { max?: number; quiet?: boolean } = {}): Db {
  const sql = postgres(url, { max: opts.max ?? 10, ...(opts.quiet ? { onnotice: () => {} } : {}) });
  return { sql, orm: drizzle(sql, { schema }) };
}
