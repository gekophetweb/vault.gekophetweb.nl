import type { Context } from "hono";
import type { AppDeps } from "../app.js";
import { audit, auditReq } from "../audit.js";
import { lockedResponse } from "../http.js";
import { clearFailures, emailHash, lockedFor, releaseAttempt, reserveAttempt } from "./lockout.js";

export type GuardOutcome = {
  res: Response;
  /** A wrong secret: stays counted (and audited as login_failed when `userId` is known). */
  failed: boolean;
  /** Success that resets the email's failure row (recovery, deletion) instead of just giving the attempt back. */
  clear?: boolean;
};

/**
 * Re-auth and recovery checks are guessing oracles, so they share the login lockout (same row, per
 * email): locked -> 423 before any Argon2 work; the attempt is counted up front, a bad answer
 * stays counted and is audited as login_failed, anything else is given back.
 */
export async function guardedByEmail(
  deps: AppDeps,
  c: Context,
  email: string,
  userId: string | undefined,
  run: () => Promise<GuardOutcome>,
): Promise<Response> {
  const { db, config } = deps;
  const hash = emailHash(config.preloginSecret, email.trim().toLowerCase());
  const reserved = await reserveAttempt(db, hash, deps.clock());
  if (!reserved) return lockedResponse(c, (await lockedFor(db, hash, deps.clock())) ?? 1);
  let out: GuardOutcome;
  try {
    out = await run();
  } catch (e) {
    await releaseAttempt(db, hash, reserved.tookLock);
    throw e;
  }
  if (out.failed) {
    if (userId) await audit(db, userId, "login_failed", auditReq(c, config.preloginSecret));
  } else if (out.clear) await clearFailures(db, hash);
  else await releaseAttempt(db, hash, reserved.tookLock);
  return out.res;
}
