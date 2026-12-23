import type { Context } from "hono";
/**
 * Limits on syncs per account (eighth and ninth review). A full sync (or a reset, which answers everything) builds the
 * whole space in memory, up to its quota: an account may run SYNCS_AT_ONCE syncs at once (more wait their turn, up to
 * SYNCS_WAITING), and each space it syncs answers it SYNC_BYTES_PER_HOUR an hour, counted on what an answer carries and
 * charged before it is built. Counted per space (ninth review): a team admin who keeps purging their team's trash (each
 * purge makes the members' next team sync a reset) uses up that team's syncs, never the member's own vault or other
 * teams. Apps sync each space in turn and mostly ask only for what changed, so neither is felt.
 */
export const SYNCS_AT_ONCE = 4;
export const SYNCS_WAITING = 64;
export const SYNC_BYTES_PER_HOUR = 1024 * 1024 * 1024;
/** Spaces (account and space) whose bytes are kept at most; the least recently used go first. */
const MAX_SPACES = 100_000;
const HOUR_MS = 3_600_000;

export type SyncGate = {
  /**
   * A turn for one sync of `userId` (call the result when done), after waiting while the account has SYNCS_AT_ONCE
   * running. Null when too many already wait.
   */
  enter(userId: string): Promise<(() => void) | null>;
  /**
   * Charges `bytes` of an answer of space `spaceId` (a team id, null for the personal vault, or "teams" for the team list) to `userId`; false when
   * that would go over SYNC_BYTES_PER_HOUR (nothing is charged, and the answer isn't built).
   */
  spend(userId: string, spaceId: string | null, bytes: number): boolean;
};

export function syncGate(now: () => Date): SyncGate {
  const running = new Map<string, number>();
  const waiting = new Map<string, (() => void)[]>();
  const spent = new Map<string, [number, number][]>();

  const release = (userId: string) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = waiting.get(userId)?.shift();
      if (waiting.get(userId)?.length === 0) waiting.delete(userId);
      // A waiting sync takes this turn as it is: the count stays.
      if (next) return next();
      const n = (running.get(userId) ?? 1) - 1;
      if (n <= 0) running.delete(userId);
      else running.set(userId, n);
    };
  };

  return {
    async enter(userId) {
      const n = running.get(userId) ?? 0;
      if (n < SYNCS_AT_ONCE) {
        running.set(userId, n + 1);
        return release(userId);
      }
      const queue = waiting.get(userId) ?? [];
      if (queue.length >= SYNCS_WAITING) return null;
      await new Promise<void>((resolve) => {
        queue.push(resolve);
        waiting.set(userId, queue);
      });
      return release(userId);
    },
    spend(userId, spaceId, bytes) {
      const key = `${userId}\n${spaceId ?? "-"}`;
      const t = now().getTime();
      const list = (spent.get(key) ?? []).filter(([at]) => at > t - HOUR_MS);
      const total = list.reduce((n, [, b]) => n + b, 0);
      spent.delete(key);
      if (total + bytes > SYNC_BYTES_PER_HOUR) {
        if (list.length > 0) spent.set(key, list);
        return false;
      }
      if (bytes > 0) list.push([t, bytes]);
      if (list.length > 0) {
        while (spent.size >= MAX_SPACES) spent.delete(spent.keys().next().value as string);
        spent.set(key, list);
      }
      return true;
    },
  };
}

/** The answer when a sync has to wait for a later try. */
export const syncBusy = (c: Context): Response => {
  c.header("Retry-After", "30");
  return c.json({ code: "rate_limited", message: "Too many syncs at once", retryAfter: 30 }, 429);
};
