import { Hono } from "hono";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { authRoutes } from "./auth/routes.js";
import type { Mailer } from "./mail/mailer.js";

export type AppDeps = {
  config: Config;
  db: Db;
  mailer: Mailer;
  clock: () => Date;
};

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.get("/api/health", async (c) => {
    try {
      await deps.db.sql`select 1`;
      return c.json({ status: "ok", db: "ok" });
    } catch {
      return c.json({ status: "error", db: "error" }, 503);
    }
  });

  app.route("/api/auth", authRoutes(deps));

  return app;
}
