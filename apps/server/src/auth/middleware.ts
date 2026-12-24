import { and, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppDeps } from "../app.js";
import { sessions, users } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";
import { SESSION_TTL_MS, verifyAccessToken } from "./tokens.js";

export type AuthEnv = { Variables: { userId: string; sessionId: string; tokenGen: number } };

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
    c.set("tokenGen", claims.gen);
    await next();
  });
}

/**
 * False once the session of this request was signed out, or its access token ended. requireAuth looked before the body
 * was read and before any lock was waited for: a write asks again as the last thing in its transaction, or one from a
 * thief's session still went in after the owner had signed it out (security review 2026-12-23, third round). Without a
 * lock on the session: a change of credentials holds the user row first and then the session.
 */
export async function stillSignedIn(tx: Tx, c: Context<AuthEnv>): Promise<boolean> {
  const [s] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, c.get("sessionId")), eq(sessions.tokenGen, c.get("tokenGen")), isNull(sessions.revokedAt)));
  return !!s;
}

/** Thrown inside a write transaction to roll it back: its session was signed out meanwhile. The route answers 401. */
export class SignedOut extends Error {}

/** A write that needs no password: in a transaction that only commits while the session is still signed in. */
export const signedInTx = <T>(deps: Pick<AppDeps, "db">, c: Context<AuthEnv>, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  deps.db.orm.transaction(async (tx) => {
    const out = await fn(tx);
    if (!(await stillSignedIn(tx, c))) throw new SignedOut();
    return out;
  });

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
