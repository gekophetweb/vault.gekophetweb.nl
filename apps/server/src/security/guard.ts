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
 * Re-auth and recovery checks are guessing oracles, so they share the login lockout (same counters:
 * per email and network, and per email): locked -> 423 before any Argon2 work; the attempt is
 * counted up front, a bad answer stays counted and is audited as login_failed, anything else is
 * given back. `emailWide: false` (recovery) skips the email-wide counter: see reserveAttempts.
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
  const keys = lockKeys(config.preloginSecret, email.trim().toLowerCase(), clientIp(c));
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
