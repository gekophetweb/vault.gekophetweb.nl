import type { Context } from "hono";
import type { AppDeps } from "../app.js";
import { auditReq, auditUnawaited, clientIp } from "../audit.js";
import { lockedResponse } from "../http.js";
import { clearAttempts, lockKeys, releaseAttempts, reserveAttempts } from "./lockout.js";

export type GuardOutcome = {
  res: Response;
  /** A wrong secret: stays counted (and audited as login_failed when `userId` is known). */
  failed: boolean;
  /** Success that resets the email's failure row (recovery, deletion) instead of just giving the attempt back. */
  clear?: boolean;
};

/**
 * For re-auth checks behind a session (password change, 2FA, deletes, key rotation): the caller already holds a
 * session, so the email-wide counter (meant for guessing from many networks) only lets someone who knows the address
 * lock the signed-in owner out of these. The per-network counter, the 2FA lock and the route's rate limit still apply.
 */
export const SIGNED_IN = { emailWide: false } as const;

/**
 * Re-auth and recovery checks are guessing oracles, so they share the login lockout (same counters:
 * per email and network, and per email): locked -> 423 before any Argon2 work; the attempt is
 * counted up front, a bad answer stays counted and is audited as login_failed, anything else is
 * given back. `emailWide: false` (recovery, SIGNED_IN) skips the email-wide counter: see reserveAttempts.
 */
export async function guardedByEmail(
  deps: AppDeps,
  c: Context,
  email: string,
  userId: string | undefined,
  run: () => Promise<GuardOutcome>,
  opts: { emailWide?: boolean } = {},
): Promise<Response> {
  const { db, config } = deps;
  const keys = lockKeys(config.preloginSecret, email.trim().toLowerCase(), clientIp(c), deps.clock());
  const r = await reserveAttempts(db, keys, deps.clock(), opts);
  if ("locked" in r) return lockedResponse(c, r.locked);
  let out: GuardOutcome;
  try {
    out = await run();
  } catch (e) {
    await releaseAttempts(db, r.held);
    throw e;
  }
  if (out.failed) {
    if (userId) auditUnawaited(db, userId, "login_failed", auditReq(c, config.preloginSecret));
  } else if (out.clear) await clearAttempts(db, keys);
  else await releaseAttempts(db, r.held);
  return out.res;
}
