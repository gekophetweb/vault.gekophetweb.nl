import type { Context } from "hono";
/**
 * Limits on syncs per account (eighth review). A full sync (or a reset, which answers everything) builds the whole space
 * in memory, up to its quota: an account may run SYNCS_AT_ONCE syncs at once (more wait their turn, up to SYNCS_WAITING),
 * and get FULL_SYNCS_PER_HOUR full answers an hour. Apps sync each space in turn or a few at once, so neither is felt.
 */
export const SYNCS_AT_ONCE = 4;
export const SYNCS_WAITING = 64;
export const FULL_SYNCS_PER_HOUR = 300;
const HOUR_MS = 3_600_000;

export type SyncGate = {
  /**
   * A turn for one sync of `userId` (call the result when done), after waiting while the account has SYNCS_AT_ONCE
   * running. Null when too many already wait, or when `full` and the account had its full syncs for the hour.
   */
  enter(userId: string, full: boolean): Promise<(() => void) | null>;
  /** Counts a full answer for `userId`; false when it is over the hourly limit (it isn't sent then). */
  countFull(userId: string): boolean;
};

export function syncGate(now: () => Date): SyncGate {
  const running = new Map<string, number>();
  const waiting = new Map<string, (() => void)[]>();
  const fulls = new Map<string, number[]>();

  const recent = (userId: string): number[] => {
    const cutoff = now().getTime() - HOUR_MS;
    const list = (fulls.get(userId) ?? []).filter((t) => t > cutoff);
    if (list.length === 0) fulls.delete(userId);
    else fulls.set(userId, list);
    return list;
  };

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
    async enter(userId, full) {
      if (full && recent(userId).length >= FULL_SYNCS_PER_HOUR) return null;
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
    countFull(userId) {
      const list = recent(userId);
      if (list.length >= FULL_SYNCS_PER_HOUR) return false;
      list.push(now().getTime());
      fulls.set(userId, list);
      return true;
    },
  };
}

/** The answer when a sync has to wait for a later try. */
export const syncBusy = (c: Context): Response => {
  c.header("Retry-After", "30");
  return c.json({ code: "rate_limited", message: "Too many syncs at once", retryAfter: 30 }, 429);
};
