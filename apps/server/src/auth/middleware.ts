import { and, eq, isNull } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { AppDeps } from "../app.js";
import { sessions, users } from "../db/schema.js";
import { SESSION_TTL_MS, verifyAccessToken } from "./tokens.js";

export type AuthEnv = { Variables: { userId: string; sessionId: string } };

const unauthorized = { code: "unauthorized", message: "Authentication required" } as const;

/** Valid access JWT (HS256, not expired) whose session exists, is not revoked, still has its token generation and is under 30 days old. */
export function requireAuth(deps: AppDeps) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const header = c.req.header("authorization");
    const m = header ? /^Bearer (.+)$/.exec(header) : null;
    const now = deps.clock();
    const claims = m ? await verifyAccessToken(deps.config, now, m[1]!) : null;
    if (!claims) return c.json(unauthorized, 401);
    const [row] = await deps.db.orm
      .select({ id: sessions.id, createdAt: sessions.createdAt })
      .from(sessions)
      .where(and(eq(sessions.id, claims.sessionId), eq(sessions.userId, claims.userId), eq(sessions.tokenGen, claims.gen), isNull(sessions.revokedAt)))
      .limit(1);
    if (!row || row.createdAt.getTime() + SESSION_TTL_MS <= now.getTime()) return c.json(unauthorized, 401);
    c.set("userId", claims.userId);
    c.set("sessionId", claims.sessionId);
    await next();
  });
}

/**
 * Use after requireAuth. Reads the flag on every request (not from the token), so a revocation
 * takes effect at once. Non-operators get 404, so the operator routes are not discoverable.
 */
export function requireOperator(deps: AppDeps) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const [u] = await deps.db.orm
      .select({ isOperator: users.isOperator })
      .from(users)
      .where(and(eq(users.id, c.get("userId")), isNull(users.deletedAt)))
      .limit(1);
    if (!u?.isOperator) return c.json({ code: "not_found", message: "Not found" }, 404);
    await next();
  });
}
