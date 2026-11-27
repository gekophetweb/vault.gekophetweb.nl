import { fileURLToPath } from "node:url";
import { migrate as drizzleMigrate } from "drizzle-orm/postgres-js/migrator";
import type { Db } from "./client.js";

// From source this is apps/server/drizzle. The bundled server lives elsewhere, so the image sets
// MIGRATIONS_DIR (Config.migrationsDir) and main.ts passes it in.
const DEFAULT_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

export async function migrate(db: Db, folder: string = DEFAULT_FOLDER): Promise<void> {
  await drizzleMigrate(db.orm, { migrationsFolder: folder });
}
