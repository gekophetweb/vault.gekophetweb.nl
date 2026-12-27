import type { Context } from "hono";
import type { AuthEnv } from "../auth/middleware.js";
import { fail } from "../http.js";
import { ACCOUNT_LIMIT_FACTOR } from "./rate-limit.js";

/**
 * Limits on syncs per account (eighth and ninth review). A full sync (or a reset, which answers everything) builds the
 * whole space in memory, up to its quota: an account may run SYNCS_AT_ONCE syncs at once (more wait their turn, up to
 * SYNCS_WAITING), and each space it syncs answers it SYNC_BYTES_PER_HOUR an hour, counted on what an answer carries and
 * charged before it is built. Counted per space (ninth review): a team admin who keeps purging their team's trash (each
 * purge makes the members' next team sync a reset) uses up that team's syncs, never the member's own vault or other
 * teams. Apps sync each space in turn and mostly ask only for what changed, so neither is felt.
 *
 * The bytes are per signed-in session, with ACCOUNT_LIMIT_FACTOR times as much for the account (see sessionRateLimit): one
 * stolen session used up the account's, and its owner, who had signed it out, couldn't re-encrypt the vault for an hour, as
 * that starts with a full sync (security review 2026-12-24, sixth round).
 */
export const SYNCS_AT_ONCE = 4;
export const SYNCS_WAITING = 64;
/**
 * Writes to vaults and teams one account has at once, all its spaces together; more wait their turn, without a database connection.
 * They follow each other on the row lock of the space anyway, and one that is refused costs the server as much as one that
 * goes in, so without this one account could take every connection (security review 2026-12-23). The team routes take a
 * turn as well (`inWriteTurn`): removing members, say, waited for the team's row with a connection each (security review
 * 2026-12-25, seventh round).
 */
export const WRITES_AT_ONCE = 2;
export const WRITES_WAITING = 64;
/**
 * Changes of the account itself (password, 2FA, account key, signing a device out, a new sign-in): these hold the user's
 * row, and each waited for it with a connection of its own (security review 2026-12-25, eighth round). A turn apart from
 * the one for writes: that queue can be filled with a session alone, this one takes the password (or the recovery key),
 * so a stolen session can't keep the owner's password change waiting. The password is checked before the turn.
 */
export const CHANGES_AT_ONCE = 1;
export const CHANGES_WAITING = 64;
/**
 * Sign-ups of one address: they follow each other on a database lock anyway, and each waited for it with a connection of
 * its own (security review 2026-12-25, ninth round).
 */
export const SIGNUPS_AT_ONCE = 1;
export const SIGNUPS_WAITING = 16;
export const SYNC_BYTES_PER_HOUR = 1024 * 1024 * 1024;
/**
 * An answer of at most SMALL_SYNC_BYTES still goes when those bytes are used up, from a reserve of its own: whatever used
 * them, everyday changes keep reaching the account (security review 2026-12-23).
 */
export const SMALL_SYNC_BYTES = 1024 * 1024;
export const SYNC_RESERVE_PER_HOUR = 64 * 1024 * 1024;
/**
 * What the writes of one session to one team may make each of its members fetch again in an hour, with ACCOUNT_LIMIT_FACTOR
 * times as much for its account: a stolen session used up its owner's share, also after it was signed out (security review
 * 2026-12-25, seventh round). A small request can
 * resend a lot (deleting a folder gives every item in it a new revision, trashing or restoring an item sends it again), so
 * repeating it would use up every other member's SYNC_BYTES_PER_HOUR for that team (security review 2026-12-23). It
 * fits a whole team (QUOTA_CHARS) several times, and what one account gets stays below what a member may fetch. The account's
 * own vault has the same share ("personal"): there it is the disk that would fill up (security review 2026-12-26, tenth round).
 */
export const RESENT_BYTES_PER_HOUR = 256 * 1024 * 1024;
/**
 * The same over all teams and extra vaults together, which share the same tables: with a share for each of its 21 vaults, one
 * account could write about 16 GB an hour, more than the database cleans up (security review 2026-12-26, eleventh round).
 * Twice the share of one vault, so one that is full leaves room for the others. My vault only has its own share: apps put
 * junk of a team member right by themselves, and that used up what the user needed for their own passwords (security audit
 * 2026-12-27, twelfth round).
 */
export const WRITTEN_BYTES_PER_HOUR = 2 * RESENT_BYTES_PER_HOUR;
/**
 * Vault lists one session may write in an hour (ACCOUNT_LIMIT_FACTOR times as much for its account), each counted twice: the
 * one it replaces is kept. Nothing limited them (security audit 2026-12-27, twelfth round). Apart from the shares above: a
 * team member's junk that apps repair must not keep a list, with the key of a new vault in it, from being saved.
 */
export const LIST_BYTES_PER_HOUR = 64 * 1024 * 1024;
/**
 * What the key changes of teams by one session may write in an hour, likewise: 16 full teams. Also a share of their own, so
 * nothing else keeps a key from changing, and one that removes a member goes over it (teams/rotate.ts): members can make a
 * team owe key changes, and with those they would keep themselves in (security audit 2026-12-27, twelfth round).
 */
export const KEY_CHANGE_BYTES_PER_HOUR = 1024 * 1024 * 1024;
/** My vault, as the routes name it to `spendWrite` (a team goes by its id). */
export const MY_VAULT = "personal";
/** Spaces (account and space) whose bytes are kept at most; the least recently used go first. */
const MAX_SPACES = 100_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** How long a session's writes to a team wait after one was refused (SyncGate.writePaused). */
export const WRITE_PAUSE_MS = 60_000;

export type SyncGate = {
  /**
   * A turn for one sync of `userId` (call the result when done), after waiting while the account has SYNCS_AT_ONCE
   * running. Null when too many already wait.
   */
  enter(userId: string): Promise<(() => void) | null>;
  /** The same for one write to a vault or a team: WRITES_AT_ONCE, and WRITES_WAITING. Routes use `inWriteTurn`. */
  enterWrite(userId: string): Promise<(() => void) | null>;
  /** The same for one change of the account: CHANGES_AT_ONCE, and CHANGES_WAITING. Routes use `inChangeTurn`; never inside a turn for writes, or the other way around. */
  enterChange(userId: string): Promise<(() => void) | null>;
  /** The same for one sign-up of an address (its hash, not an account): SIGNUPS_AT_ONCE, and SIGNUPS_WAITING. Routes use `inSignupTurn`. */
  enterSignup(recipient: string): Promise<(() => void) | null>;
  /**
   * Charges `bytes` of an answer of space `spaceId` (a team id, null for the personal vault, "teams" for the team list, or
   * "<team id>:rosters" for its member lists, "<team id>:links" for its key links) to `userId` and their session; false
   * when that would go over SYNC_BYTES_PER_HOUR for the session or ACCOUNT_LIMIT_FACTOR times that for the account, and a
   * small one over its reserve too (nothing is charged, and the answer isn't built).
   */
  spend(userId: string, sessionId: string, spaceId: string | null, bytes: number): boolean;
  /**
   * Charges `bytes` that a write of `userId` makes team `teamId`'s members fetch, to them and their session; false over
   * RESENT_BYTES_PER_HOUR for the session, or ACCOUNT_LIMIT_FACTOR times that for the account, and over
   * WRITTEN_BYTES_PER_HOUR likewise for all its teams and extra vaults together (not MY_VAULT). Nothing is charged then.
   */
  spendWrite(userId: string, sessionId: string, teamId: string, bytes: number): boolean;
  /** Charges a vault list of `bytes` that `userId` sends; false over LIST_BYTES_PER_HOUR (nothing is charged then). */
  spendList(userId: string, sessionId: string, bytes: number): boolean;
  /** The same for a team's key change that writes `bytes`, over KEY_CHANGE_BYTES_PER_HOUR. */
  spendKeyChange(userId: string, sessionId: string, bytes: number): boolean;
  /**
   * True for WRITE_PAUSE_MS after spendWrite refused `sessionId` for `teamId`: what a write costs is only known once it is
   * done, so repeating a refused one would make the database do it, and undo it, every time (security review 2026-12-23).
   */
  writePaused(sessionId: string, teamId: string): boolean;
};

type Hourly = {
  /** Charges `bytes` to `key`; false, and nothing charged, when they don't fit. */
  take(key: string, bytes: number): boolean;
  /** Takes back what `take` just charged. */
  giveBack(key: string, bytes: number): void;
};

/** At most `perHour` bytes in any hour for each key, added up per minute so many small charges stay cheap to keep. */
function hourly(now: () => Date, perHour: number): Hourly {
  const spent = new Map<string, [number, number][]>();
  const take = (key: string, bytes: number): boolean => {
    const t = now().getTime();
    const list = (spent.get(key) ?? []).filter(([at]) => at > t - HOUR_MS);
    const total = list.reduce((n, [, b]) => n + b, 0);
    spent.delete(key);
    const fits = total + bytes <= perHour;
    if (fits && bytes > 0) {
      const last = list.at(-1);
      if (last && t - last[0] < MINUTE_MS) last[1] += bytes;
      else list.push([t, bytes]);
    }
    if (list.length > 0) {
      while (spent.size >= MAX_SPACES) spent.delete(spent.keys().next().value as string);
      spent.set(key, list);
    }
    return fits;
  };
  const giveBack = (key: string, bytes: number): void => {
    const last = spent.get(key)?.at(-1);
    if (last) last[1] -= bytes;
  };
  return { take, giveBack };
}

type HourlyPerSession = {
  take(account: string, session: string, bytes: number): boolean;
  /** Takes back what `take` just charged. */
  giveBack(account: string, session: string, bytes: number): void;
};

/** `perHour` bytes for each session, and ACCOUNT_LIMIT_FACTOR times that for its account; what one refuses, neither is charged. */
function hourlyPerSession(now: () => Date, perHour: number): HourlyPerSession {
  const sessions = hourly(now, perHour);
  const accounts = hourly(now, perHour * ACCOUNT_LIMIT_FACTOR);
  return {
    take(account, session, bytes) {
      if (!sessions.take(session, bytes)) return false;
      if (accounts.take(account, bytes)) return true;
      sessions.giveBack(session, bytes);
      return false;
    },
    giveBack(account, session, bytes) {
      sessions.giveBack(session, bytes);
      accounts.giveBack(account, bytes);
    },
  };
}

/** Turns per account: `atOnce` at the same time, and at most `mayWait` waiting (null for the next). */
function turns(atOnce: number, mayWait: number): (userId: string) => Promise<(() => void) | null> {
  const running = new Map<string, number>();
  const waiting = new Map<string, (() => void)[]>();
  const release = (userId: string) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = waiting.get(userId)?.shift();
      if (waiting.get(userId)?.length === 0) waiting.delete(userId);
      // One that waits takes this turn as it is: the count stays.
      if (next) return next();
      const n = (running.get(userId) ?? 1) - 1;
      if (n <= 0) running.delete(userId);
      else running.set(userId, n);
    };
  };
  return async (userId) => {
    const n = running.get(userId) ?? 0;
    if (n < atOnce) {
      running.set(userId, n + 1);
      return release(userId);
    }
    const queue = waiting.get(userId) ?? [];
    if (queue.length >= mayWait) return null;
    await new Promise<void>((resolve) => {
      queue.push(resolve);
      waiting.set(userId, queue);
    });
    return release(userId);
  };
}

export function syncGate(now: () => Date): SyncGate {
  const syncs = hourlyPerSession(now, SYNC_BYTES_PER_HOUR);
  const reserve = hourlyPerSession(now, SYNC_RESERVE_PER_HOUR);
  const writes = hourlyPerSession(now, RESENT_BYTES_PER_HOUR);
  const written = hourlyPerSession(now, WRITTEN_BYTES_PER_HOUR);
  const lists = hourlyPerSession(now, LIST_BYTES_PER_HOUR);
  const keyChanges = hourlyPerSession(now, KEY_CHANGE_BYTES_PER_HOUR);
  const refused = new Map<string, number>();

  return {
    enter: turns(SYNCS_AT_ONCE, SYNCS_WAITING),
    enterWrite: turns(WRITES_AT_ONCE, WRITES_WAITING),
    enterChange: turns(CHANGES_AT_ONCE, CHANGES_WAITING),
    enterSignup: turns(SIGNUPS_AT_ONCE, SIGNUPS_WAITING),
    spend(userId, sessionId, spaceId, bytes) {
      const account = `${userId}\n${spaceId ?? "-"}`;
      const session = `${sessionId}\n${spaceId ?? "-"}`;
      return syncs.take(account, session, bytes) || (bytes <= SMALL_SYNC_BYTES && reserve.take(account, session, bytes));
    },
    spendWrite(userId, sessionId, teamId, bytes) {
      const key = `${sessionId}\n${teamId}`;
      const account = `${userId}\n${teamId}`;
      if (writes.take(account, key, bytes)) {
        if (teamId === MY_VAULT || written.take(userId, sessionId, bytes)) return true;
        writes.giveBack(account, key, bytes);
      }
      refused.delete(key);
      while (refused.size >= MAX_SPACES) refused.delete(refused.keys().next().value as string);
      refused.set(key, now().getTime());
      return false;
    },
    spendList: (userId, sessionId, bytes) => lists.take(userId, sessionId, 2 * bytes),
    spendKeyChange: (userId, sessionId, bytes) => keyChanges.take(userId, sessionId, bytes),
    writePaused(sessionId, teamId) {
      const key = `${sessionId}\n${teamId}`;
      const at = refused.get(key);
      if (at === undefined) return false;
      if (now().getTime() - at < WRITE_PAUSE_MS) return true;
      refused.delete(key);
      return false;
    },
  };
}

/** Runs `fn` in the account's turn for writes (SyncGate.enterWrite), or answers 429 when too many already wait for one. */
export const inWriteTurn = <T>(gate: SyncGate, c: Context<AuthEnv>, fn: () => Promise<T>): Promise<T | Response> =>
  inTurn(gate.enterWrite(c.get("userId")), c, fn);

/** Runs `fn` in the turn for changes of account `userId` (SyncGate.enterChange), or answers 429 when too many already wait for one. */
export const inChangeTurn = <T>(gate: SyncGate, c: Context, userId: string, fn: () => Promise<T>): Promise<T | Response> =>
  inTurn(gate.enterChange(userId), c, fn);

/** Runs `fn` in the turn for sign-ups of one address (SyncGate.enterSignup), or answers 429 when too many already wait for one. */
export const inSignupTurn = <T>(gate: SyncGate, c: Context, recipient: string, fn: () => Promise<T>): Promise<T | Response> =>
  inTurn(gate.enterSignup(recipient), c, fn);

async function inTurn<T>(turn: Promise<(() => void) | null>, c: Context, fn: () => Promise<T>): Promise<T | Response> {
  const done = await turn;
  if (!done) {
    c.header("Retry-After", "5");
    return fail(c, 429, "rate_limited", "Too many changes at once");
  }
  try {
    return await fn();
  } finally {
    done();
  }
}

/** What someone reads when the writes to `space` (MY_VAULT, or a team) are over the hourly limit. */
export const tooManyWrites = (space: string): string => `Too many large changes to ${space === MY_VAULT ? "your vault" : "this team"} in the last hour`;

/** The answer to a write to `space` while the session's writes there are paused (SyncGate.writePaused), else null. */
export function pausedWrites(gate: SyncGate, c: Context<AuthEnv>, space: string): Response | null {
  if (!gate.writePaused(c.get("sessionId"), space)) return null;
  c.header("Retry-After", String(WRITE_PAUSE_MS / 1000));
  return fail(c, 429, "rate_limited", tooManyWrites(space));
}

/** The answer when a sync has to wait for a later try. */
export const syncBusy = (c: Context): Response => {
  c.header("Retry-After", "30");
  return c.json({ code: "rate_limited", message: "Too many syncs at once", retryAfter: 30 }, 429);
};
