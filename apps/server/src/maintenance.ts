import { and, isNotNull, lt, or } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { SESSION_TTL_MS } from "./auth/tokens.js";
import { sessions } from "./db/schema.js";
import { purgeKeyRotations } from "./account/key-rotation.js";
import { purgeSpaceLists } from "./account/space-lists.js";
import { purgeSignups } from "./auth/routes.js";
import { purgeAudit } from "./audit.js";
import { purgeLoginAttempts } from "./security/lockout.js";
import { purgeDeleted } from "./vault/purge.js";
import { mailUnfinishedSignIns } from "./auth/unfinished-sign-in.js";
import type { Mailer } from "./mail/mailer.js";

const DAY_MS = 86_400_000;

/**
 * Sessions past their 30 days, and signed-out ones after a day: they open nothing any more (a refresh with one is a
 * 401 either way), and old device names and times aren't kept for good.
 */
export async function purgeSessions(db: Db, now: Date): Promise<void> {
  await db.orm
    .delete(sessions)
    .where(
      or(
        lt(sessions.createdAt, new Date(now.getTime() - SESSION_TTL_MS)),
        and(isNotNull(sessions.revokedAt), lt(sessions.revokedAt, new Date(now.getTime() - DAY_MS))),
      ),
    );
}
const BOOT_RETRY_MS = 5 * 60_000;

/**
 * Runs the periodic cleanups (trash purge, stale login attempts, abandoned sign-ups, old activity) now and then every `intervalMs`.
 * A failing job is logged by error name only and never stops the schedule. If the boot run fails it is
 * retried once after 5 minutes, then the normal cadence continues. Returns a stop function.
 */
export function startMaintenance(deps: { db: Db; clock: () => Date }, intervalMs = DAY_MS): () => Promise<void> {
  let running = false;
  let current: Promise<boolean> = Promise.resolve(true);
  let stopped = false;
  const job = async (name: string, fn: () => Promise<unknown>): Promise<boolean> => {
    // Stopped (shutdown): the jobs not started yet are left for the next start.
    if (stopped) return true;
    try {
      await fn();
      return true;
    } catch (err) {
      console.error(`maintenance ${name} failed:`, err instanceof Error ? err.name : "unknown");
      return false;
    }
  };
  /** Returns true when every job succeeded. */
  const run = (): Promise<boolean> => {
    if (running) return Promise.resolve(true);
    current = runJobs();
    return current;
  };
  const runJobs = async (): Promise<boolean> => {
    running = true;
    try {
      const a = await job("purgeDeleted", () => purgeDeleted(deps.db, deps.clock()));
      const b = await job("purgeLoginAttempts", () => purgeLoginAttempts(deps.db, deps.clock()));
      const k = await job("purgeKeyRotations", () => purgeKeyRotations(deps.db, deps.clock()));
      const s = await job("purgeSignups", () => purgeSignups(deps.db, deps.clock()));
      const l = await job("purgeAudit", () => purgeAudit(deps.db, deps.clock()));
      const n = await job("purgeSessions", () => purgeSessions(deps.db, deps.clock()));
      const h = await job("purgeSpaceLists", () => purgeSpaceLists(deps.db, deps.clock()));
      return a && b && k && s && l && n && h;
    } finally {
      running = false;
    }
  };
  let retry: ReturnType<typeof setTimeout> | undefined;
  void run().then((ok) => {
    if (ok || stopped) return;
    retry = setTimeout(() => void run(), BOOT_RETRY_MS);
    retry.unref();
  });
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref();
  // Resolves once the pass under way (if any) is over: nothing is deleted after that.
  return async () => {
    stopped = true;
    clearInterval(timer);
    clearTimeout(retry);
    await current.catch(() => undefined);
  };
}

const SIGN_IN_CHECK_MS = 5 * 60_000;

/** Looks every few minutes for sign-ins that stopped at the 2FA code (mailUnfinishedSignIns). Returns a stop function. */
export function startSignInChecks(deps: { db: Db; clock: () => Date; mailer: Mailer }, intervalMs = SIGN_IN_CHECK_MS): () => Promise<void> {
  let current: Promise<void> | null = null;
  const timer = setInterval(() => {
    current ??= mailUnfinishedSignIns(deps.db, deps.mailer, deps.clock())
      .catch((err: unknown) => console.error("sign-in check failed:", err instanceof Error ? err.name : "unknown"))
      .finally(() => (current = null));
  }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await current;
  };
}
