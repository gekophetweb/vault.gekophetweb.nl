import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import { SmtpMailer } from "./mail/smtp.js";
import { startMaintenance } from "./maintenance.js";

const config = loadConfig(process.env);
const db = createDb(config.databaseUrl);
const mailer = new SmtpMailer(config.smtpUrl, config.mailFrom);

// Apply pending migrations before taking traffic (dev and prod alike). Drizzle records what ran.
await migrate(db);

const app = createApp({ config, db, mailer, clock: () => new Date(), webDistDir: config.webDistDir });
serve({ fetch: app.fetch, port: config.port });
startMaintenance({ db, clock: () => new Date() });
console.log(`vault server listening on :${config.port}`);
