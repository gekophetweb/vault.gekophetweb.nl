// The first step of the production container (start.sh), with the database's own login: applies pending migrations and
// prints the URL of the limited user the server runs with. Only that goes to stdout.
import { createDb } from "./client.js";
import { limitedUrl } from "./limited-role.js";
import { migrate } from "./migrate.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const db = createDb(url, { max: 1, quiet: true });
try {
  await migrate(db, process.env.MIGRATIONS_DIR || undefined);
  const limited = await limitedUrl(db, url);
  if (limited === url) console.error("DATABASE_URL isn't a superuser: the server uses that login itself");
  process.stdout.write(limited);
} finally {
  await db.sql.end({ timeout: 5 });
}
