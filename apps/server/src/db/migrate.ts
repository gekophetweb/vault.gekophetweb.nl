import { fileURLToPath } from "node:url";
import { migrate as drizzleMigrate } from "drizzle-orm/postgres-js/migrator";
import type { Db } from "./client.js";

// From source this is apps/server/drizzle. The bundled server lives elsewhere, so the image sets MIGRATIONS_DIR.
const MIGRATIONS_FOLDER = process.env.MIGRATIONS_DIR || fileURLToPath(new URL("../../drizzle", import.meta.url));

export async function migrate(db: Db): Promise<void> {
  await drizzleMigrate(db.orm, { migrationsFolder: MIGRATIONS_FOLDER });
}
