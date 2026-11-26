import { fileURLToPath } from "node:url";
import { migrate as drizzleMigrate } from "drizzle-orm/postgres-js/migrator";
import type { Db } from "./client.js";

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

export async function migrate(db: Db): Promise<void> {
  await drizzleMigrate(db.orm, { migrationsFolder: MIGRATIONS_FOLDER });
}
