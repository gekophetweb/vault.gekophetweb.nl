import type { Db } from "./db/client.js";
import { purgeKeyRotations } from "./account/key-rotation.js";
import { purgeSignups } from "./auth/routes.js";
import { purgeAudit } from "./audit.js";
import { purgeLoginAttempts } from "./security/lockout.js";
import { purgeDeleted } from "./vault/purge.js";

const DAY_MS = 86_400_000;
const BOOT_RETRY_MS = 5 * 60_000;

/**
 * Runs the periodic cleanups (trash purge, stale login attempts, abandoned sign-ups, old activity) now and then every `intervalMs`.
 * A failing job is logged by error name only and never stops the schedule. If the boot run fails it is
 * retried once after 5 minutes, then the normal cadence continues. Returns a stop function.
 */
export function startMaintenance(deps: { db: Db; clock: () => Date }, intervalMs = DAY_MS): () => void {
  let running = false;
  let stopped = false;
  const job = async (name: string, fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      await fn();
      return true;
    } catch (err) {
      console.error(`maintenance ${name} failed:`, err instanceof Error ? err.name : "unknown");
      return false;
    }
  };
  /** Returns true when every job succeeded. */
  const run = async (): Promise<boolean> => {
    if (running) return true;
    running = true;
    try {
      const a = await job("purgeDeleted", () => purgeDeleted(deps.db, deps.clock()));
      const b = await job("purgeLoginAttempts", () => purgeLoginAttempts(deps.db, deps.clock()));
      const k = await job("purgeKeyRotations", () => purgeKeyRotations(deps.db, deps.clock()));
      const s = await job("purgeSignups", () => purgeSignups(deps.db, deps.clock()));
      const l = await job("purgeAudit", () => purgeAudit(deps.db, deps.clock()));
      return a && b && k && s && l;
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
  return () => {
    stopped = true;
    clearInterval(timer);
    clearTimeout(retry);
  };
}
