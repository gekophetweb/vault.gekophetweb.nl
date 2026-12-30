import { and, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import type { AppDeps } from "../app.js";
import { audit, auditReq, auditUnawaited, clientIp } from "../audit.js";
import { sessions } from "../db/schema.js";
import { appName } from "../mail/app-name.js";
import { lockedResponse } from "../http.js";
import { clearAttempts, clearFailures, emailHash, lockKeys, lockedFor, releaseAttempt, releaseAttempts, reserveAttempt, reserveAttempts } from "./lockout.js";

export type GuardOutcome = {
  res: Response;
  /** A wrong secret: stays counted (and audited as login_failed when `userId` is known). */
  failed: boolean;
  /** Success that starts the email-wide count over (recovery, deletion) instead of just giving the attempt back. */
  clear?: boolean;
};

/**
 * For re-auth checks behind a session (password change, 2FA, deletes, key rotation): the caller already holds a
 * session, so the email-wide counter (meant for guessing from many networks) only lets someone who knows the address
 * lock the signed-in owner out of these. The per-network counter, the 2FA lock and the route's rate limit still apply,
 * and SESSION_WRONG_SECRETS.
 */
export const SIGNED_IN = { emailWide: false } as const;

/**
 * Wrong passwords or codes from one session, whatever network they come from, before it is ended and the owner is
 * mailed. Without the email-wide counter, a stolen session could try thousands a day from enough networks (security
 * review 2026-12-25, seventh round). Ending the session can't lock the owner out anywhere else. The count starts over
 * after DECAY_HOURS without a try.
 */
export const SESSION_WRONG_SECRETS = 10;

/**
 * Re-auth and recovery checks are guessing oracles, so they share the login lockout (same counters:
 * per email and network, and per email): locked -> 423 before any Argon2 work; the attempt is
 * counted up front, a bad answer stays counted and is audited as login_failed, anything else is
 * given back. `emailWide: false` (recovery, SIGNED_IN) skips the email-wide counter: see reserveAttempts. Behind a
 * session, that session has a counter of its own: SESSION_WRONG_SECRETS.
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
  const sessionId = c.get("sessionId") as string | undefined;
  const own = sessionId === undefined ? null : emailHash(config.preloginSecret, `session\n${sessionId}\nwrong-secret`);
  const tries = own === null ? null : await reserveAttempt(db, own, deps.clock(), SESSION_WRONG_SECRETS);
  if (own !== null && !tries) {
    await releaseAttempts(db, r.held);
    return lockedResponse(c, (await lockedFor(db, own, deps.clock())) ?? 1);
  }
  const giveBack = async () => {
    // Given back, never cleared: some of these answers say nothing about the password.
    if (own !== null && tries) await releaseAttempt(db, own, tries);
  };
  let out: GuardOutcome;
  try {
    out = await run();
  } catch (e) {
    await releaseAttempts(db, r.held);
    await giveBack();
    throw e;
  }
  if (out.failed) {
    if (userId) auditUnawaited(db, userId, "login_failed", auditReq(c, config.preloginSecret));
    if (userId && sessionId !== undefined && tries && tries.failed >= SESSION_WRONG_SECRETS) await endGuessing(deps, c, email, userId, sessionId);
    return out.res;
  }
  if (out.clear) {
    await clearAttempts(db, r.held);
    if (own !== null) await clearFailures(db, own);
  } else {
    await releaseAttempts(db, r.held);
    await giveBack();
  }
  return out.res;
}

/** Ends a session that sent SESSION_WRONG_SECRETS wrong passwords or codes, and tells the owner. Mail errors never change the answer. */
async function endGuessing(deps: AppDeps, c: Context, email: string, userId: string, sessionId: string): Promise<void> {
  const ended = await deps.db.orm
    .update(sessions)
    .set({ revokedAt: deps.clock() })
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId), isNull(sessions.revokedAt)))
    .returning({ deviceType: sessions.deviceType });
  if (ended.length === 0) return;
  await audit(deps.db, userId, "session_revoked", auditReq(c, deps.config.preloginSecret));
  try {
    await deps.mailer.send(
      email,
      "A device was signed out of your vault",
      `A device that was signed in to your vault with ${appName(ended[0]!.deviceType)} sent a wrong master password or code ${SESSION_WRONG_SECRETS} times, so it was signed out.\n\nIf this was you, sign in again. If it wasn't, someone had a copy of that device's session: sign in, sign out every device you don't know under Settings > Devices, and change your master password under Settings > Security.`,
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}
