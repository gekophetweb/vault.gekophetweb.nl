// `pnpm operator:grant <email>` / `pnpm operator:revoke <email>` (production: `node dist/operator.mjs grant <email>`).
import { createDb } from "./client.js";
import { setOperator } from "./operator.js";

const [action, email] = process.argv.slice(2);
const url = process.env.DATABASE_URL;
if ((action !== "grant" && action !== "revoke") || !email) {
  console.error("usage: operator <grant|revoke> <email>");
  process.exit(1);
}
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const db = createDb(url);
let result;
try {
  result = await setOperator(db, email, action === "grant");
} finally {
  await db.sql.end();
}
console.log(result);
if (result === "not_found") process.exit(1);
