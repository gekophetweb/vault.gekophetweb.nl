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
const server = serve({ fetch: app.fetch, port: config.port });
const stopMaintenance = startMaintenance({ db, clock: () => new Date() });
console.log(`vault server listening on :${config.port}`);

// Graceful shutdown (docker stop sends SIGTERM): stop taking connections, let the pool drain, exit.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  stopMaintenance();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
  });
  await db.sql.end({ timeout: 5 }).catch(() => undefined);
  process.exit(0);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void shutdown(signal));
