import { Hono } from "hono";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { authRoutes } from "./auth/routes.js";
import { accountRoutes, recoveryRoutes } from "./account/routes.js";
import { twoFactorRoutes } from "./account/two-factor.js";
import { vaultRoutes } from "./vault/routes.js";
import type { RateLimits } from "./security/rate-limit.js";
import type { Mailer } from "./mail/mailer.js";

export type AppDeps = {
  config: Config;
  db: Db;
  mailer: Mailer;
  clock: () => Date;
  /** Overrides for the per-IP rate limits (tests); defaults live in security/rate-limit.ts. */
  rateLimits?: Partial<RateLimits> | undefined;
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
  app.route("/api/auth", recoveryRoutes(deps));

  app.route("/api/account", twoFactorRoutes(deps));
  app.route("/api/account", accountRoutes(deps));

  app.route("/api", vaultRoutes(deps));

  return app;
}
