import type { Db } from "./db/client.js";
import { purgeLoginAttempts } from "./security/lockout.js";
import { purgeDeleted } from "./vault/purge.js";

const DAY_MS = 86_400_000;

/**
 * Runs the periodic cleanups (trash purge, stale login attempts) now and then every `intervalMs`.
 * A failing job is logged by error name only and never stops the schedule. Returns a stop function.
 */
export function startMaintenance(deps: { db: Db; clock: () => Date }, intervalMs = DAY_MS): () => void {
  let running = false;
  const job = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      console.error(`maintenance ${name} failed:`, err instanceof Error ? err.name : "unknown");
    }
  };
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await job("purgeDeleted", () => purgeDeleted(deps.db, deps.clock()));
      await job("purgeLoginAttempts", () => purgeLoginAttempts(deps.db, deps.clock()));
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
