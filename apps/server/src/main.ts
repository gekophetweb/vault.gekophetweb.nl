import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import { SmtpMailer } from "./mail/smtp.js";
import { startMaintenance, startSignInChecks } from "./maintenance.js";

const config = loadConfig(process.env);
if (config.production && config.trustedProxies.length === 0) {
  console.warn(
    "TRUSTED_PROXIES is not set: no visitor's address is known, so they all share one rate limit and " +
      "teams with an IP allowlist can't be opened. Set it to the proxy in front of the app (docs/deploy.md).",
  );
}
const db = createDb(config.databaseUrl);
const mailer = new SmtpMailer(config.smtpUrl, config.mailFrom);

// Apply pending migrations before taking traffic (dev and prod alike). Drizzle records what ran.
// A short-lived quiet connection: only the migrations silence Postgres NOTICEs.
// In the production image start.sh did it already, with a login this process doesn't have.
if (!config.databasePrepared) {
  const migrationDb = createDb(config.databaseUrl, { max: 1, quiet: true });
  try {
    await migrate(migrationDb, config.migrationsDir);
  } finally {
    await migrationDb.sql.end({ timeout: 5 });
  }
}

const app = createApp({ config, db, mailer, clock: () => new Date(), webDistDir: config.webDistDir });
const server = serve({ fetch: app.fetch, port: config.port });
// A request must arrive in full within this (Node's default is 5 minutes): a key change gets 60 s of it (eighth review).
(server as import("node:http").Server).requestTimeout = 120_000;
const stopMaintenance = startMaintenance({ db, clock: () => new Date() });
const stopSignInChecks = startSignInChecks({ db, clock: () => new Date(), mailer });
console.log(`vault server listening on :${config.port}`);

// Graceful shutdown (docker stop sends SIGTERM): stop taking connections, let the pool drain, exit.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    console.log(`${signal} received again, exiting now`);
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  // A cleanup under way finishes before the database closes (the 10 s above still bounds it).
  const maintenanceDone = Promise.all([stopMaintenance(), stopSignInChecks()]);
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
  });
  await maintenanceDone;
  await db.sql.end({ timeout: 5 }).catch(() => undefined);
  process.exit(0);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void shutdown(signal));
