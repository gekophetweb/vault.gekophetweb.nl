import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { MemoryMailer } from "./mail/mailer.js";

const config = loadConfig(process.env);
const db = createDb(config.databaseUrl);
// Task 3 replaces this with the SMTP mailer.
const mailer = new MemoryMailer();

const app = createApp({ config, db, mailer, clock: () => new Date() });
serve({ fetch: app.fetch, port: config.port });
console.log(`vault server listening on :${config.port}`);
