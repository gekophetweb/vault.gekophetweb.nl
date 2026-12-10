import { Hono } from "hono";
import type { AppDeps } from "./app.js";

/**
 * GET /api/regions: every region of this vault and which one this is. Public and config only, so
 * clients can offer a region switch. Never holds account data.
 */
export function regionRoutes(deps: Pick<AppDeps, "config">): Hono {
  const app = new Hono();
  app.get("/", (c) => {
    c.header("Cache-Control", "public, max-age=300");
    return c.json({ current: deps.config.region, regions: deps.config.regions });
  });
  return app;
}
