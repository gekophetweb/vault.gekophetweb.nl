import { Hono } from "hono";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { authRoutes } from "./auth/routes.js";
import { accountRoutes, recoveryRoutes } from "./account/routes.js";
import { twoFactorRoutes } from "./account/two-factor.js";
import { feedbackAdminRoutes } from "./feedback/admin-routes.js";
import { feedbackRoutes } from "./feedback/routes.js";
import { regionRoutes } from "./regions.js";
import { teamInviteRoutes } from "./teams/members.js";
import { teamRoutes } from "./teams/routes.js";
import { vaultRoutes } from "./vault/routes.js";
import type { RateLimits } from "./security/rate-limit.js";
import type { Mailer } from "./mail/mailer.js";
import { securityHeaders, webApp } from "./web.js";

export type AppDeps = {
  config: Config;
  db: Db;
  mailer: Mailer;
  clock: () => Date;
  /** Overrides for the per-IP rate limits (tests); defaults live in security/rate-limit.ts. */
  rateLimits?: Partial<RateLimits> | undefined;
  /** The built web app (apps/web/dist). When set it is served at `/` with an SPA fallback. */
  webDistDir?: string | undefined;
};

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.use("*", securityHeaders({ production: deps.config.production }));

  app.get("/api/health", async (c) => {
    try {
      await deps.db.sql`select 1`;
      return c.json({ status: "ok", db: "ok" });
    } catch {
      return c.json({ status: "error", db: "error" }, 503);
    }
  });

  app.route("/api/regions", regionRoutes(deps));

  app.route("/api/auth", authRoutes(deps));
  app.route("/api/auth", recoveryRoutes(deps));

  app.route("/api/account", twoFactorRoutes(deps));
  app.route("/api/account", accountRoutes(deps));

  app.route("/api", vaultRoutes(deps));
  app.route("/api/teams", teamRoutes(deps));
  app.route("/api/team-invites", teamInviteRoutes(deps));
  app.route("/api/feedback", feedbackRoutes(deps));
  app.route("/api/admin/feedback", feedbackAdminRoutes(deps));

  const web = deps.webDistDir ? webApp(deps.webDistDir) : null;
  app.notFound(async (c) => {
    const page = web ? await web(c) : null;
    if (page) return page;
    return c.json({ code: "not_found", message: "Not found" }, 404);
  });

  return app;
}
