import { Hono, type Context } from "hono";
import { MAX_TEAMS_PER_USER } from "@vault/api-client";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { retrying } from "./db/transactions.js";
import { jsonOnly } from "./http.js";
import { requireAuth, type AuthEnv } from "./auth/middleware.js";
import { authRoutes } from "./auth/routes.js";
import { keyRotationRoutes } from "./account/key-rotation.js";
import { accountRoutes, recoveryRoutes } from "./account/routes.js";
import { twoFactorRoutes } from "./account/two-factor.js";
import { feedbackAdminRoutes } from "./feedback/admin-routes.js";
import { feedbackRoutes } from "./feedback/routes.js";
import { regionRoutes } from "./regions.js";
import { teamInviteRoutes } from "./teams/members.js";
import { teamRoutes } from "./teams/routes.js";
import { vaultRoutes } from "./vault/routes.js";
import type { RateLimits } from "./security/rate-limit.js";
import { syncGate, type SyncGate } from "./security/sync-gate.js";
import { accountUploads, authUploads, signedInUploads, type Uploads } from "./security/uploads.js";
import { ProxyTrust } from "./security/proxy-trust.js";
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
  /** Sync limits per account, shared by personal and team syncs (made here when absent). */
  syncGate?: SyncGate | undefined;
  /** Reads the bodies of the vault, team, invite and feedback routes, all under one limit (made here when absent). */
  uploads?: Uploads<AuthEnv> | undefined;
};

/** Largest request body on /api/auth (login, register, recovery: keys and wrapped keys). */
export const AUTH_BODY_BYTES = 64 * 1024;
/** Largest request body on /api/account (the encrypted space list may be 256 KiB). */
export const ACCOUNT_BODY_BYTES = 512 * 1024;
/**
 * Largest key-rotation commit: the account body plus two hand-over lists for each team the account may alone administer,
 * each as large as a list may be (CommitKeyRotationRequest). With the account limit, the only admin of many large
 * teams couldn't replace a leaked account key (security review 2026-12-21, finding 12). The session is
 * checked before any of it is read, and the password before anything is written.
 */
export const KEY_ROTATION_COMMIT_BYTES = ACCOUNT_BODY_BYTES + MAX_TEAMS_PER_USER * 2 * 91 * 1024;
const KEY_ROTATION_COMMIT = /^\/api\/account\/key-rotation\/[^/]+\/commit$/;
const bodyLimitError = (c: Context) => c.json({ code: "validation", message: "Request body too large" }, 413);

export function createApp(given: AppDeps): Hono {
  const deps: AppDeps = { ...given, db: retrying(given.db), syncGate: given.syncGate ?? syncGate(given.clock), uploads: given.uploads ?? signedInUploads() };
  const app = new Hono();

  app.use("*", securityHeaders({ production: deps.config.production }));
  // Read by clientIp: which peers may name the client in cf-connecting-ip.
  const proxyTrust = new ProxyTrust(deps.config.trustedProxies, { required: deps.config.production });
  app.use("*", async (c, next) => {
    c.set("proxyTrust", proxyTrust);
    await next();
  });

  // No answer of the API is for a browser to keep, unless it says so itself: they hold addresses, names of devices and
  // ciphertext, and stayed in the disk cache after signing out (security review 2026-12-25, ninth round).
  app.use("/api/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  });

  app.use("/api/auth/*", jsonOnly);
  // Auth and account bodies are small (the space list, up to 256 KiB, is the largest): a cap keeps a stream of
  // huge JSON bodies from being buffered and parsed, also on routes with no rate limit.
  app.use("/api/auth/*", authUploads()(AUTH_BODY_BYTES, bodyLimitError));
  // Every account route needs a session: first, so nothing of a body is read for anyone else (security review 2026-12-23).
  app.use("/api/account/*", requireAuth(deps));
  const account = accountUploads();
  const accountLimit = account(ACCOUNT_BODY_BYTES, bodyLimitError);
  const commitLimit = account(KEY_ROTATION_COMMIT_BYTES, bodyLimitError);
  app.use("/api/account/*", (c: Context<AuthEnv>, next) => (KEY_ROTATION_COMMIT.test(c.req.path) ? commitLimit(c, next) : accountLimit(c, next)));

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
  app.route("/api/account", keyRotationRoutes(deps));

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
