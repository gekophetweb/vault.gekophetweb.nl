// `pnpm db:migrate`: applies pending migrations to DATABASE_URL and exits.
import { createDb } from "./client.js";
import { migrate } from "./migrate.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const db = createDb(url);
try {
  await migrate(db);
  console.log("migrations applied");
} finally {
  await db.sql.end();
}
