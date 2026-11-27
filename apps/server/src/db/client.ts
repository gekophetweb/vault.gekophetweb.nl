import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import * as schema from "./schema.js";

export type Db = { sql: Sql; orm: PostgresJsDatabase<typeof schema> };

export function createDb(url: string): Db {
  const sql = postgres(url, { max: 10, onnotice: () => {} });
  return { sql, orm: drizzle(sql, { schema }) };
}
