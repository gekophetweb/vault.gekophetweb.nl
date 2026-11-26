import postgres, { type Sql } from "postgres";

export type Db = { sql: Sql };

export function createDb(url: string): Db {
  return { sql: postgres(url, { max: 10 }) };
}
