import type { Context, MiddlewareHandler } from "hono";
import { clientIp } from "../audit.js";

export type RateLimitSpec = { limit: number; windowMs: number };
export type RateLimits = {
  prelogin: RateLimitSpec;
  login: RateLimitSpec;
  register: RateLimitSpec;
  recover: RateLimitSpec;
  /** Token refresh (many tabs and devices can share one address: generous). */
  refresh: RateLimitSpec;
  /** Team invites (each may send a mail). */
  invite: RateLimitSpec;
  /** Team role changes, per session (an account gets ACCOUNT_LIMIT_FACTOR times as many, as in all of these up to keyRotationRows; each signed one adds a member list that is kept). */
  roleChange: RateLimitSpec;
  /** Team key rotations, per session (each is up to a whole team in size). */
  rotate: RateLimitSpec;
  /** Team notes changes, per session (each body is up to the notes maximum). */
  teamNotes: RateLimitSpec;
  /** Team renames and member confirms, per session (tenth review): each makes every member sync, a confirm adds a list for good. */
  teamChange: RateLimitSpec;
  /** Emptying a team's trash (ninth review): each one makes every member's next team sync a full one. */
  teamEmptyTrash: RateLimitSpec;
  /** Holding a team's writes for a key change, per session (eighth round): each stops everybody else's saves for a moment. */
  teamHoldWrites: RateLimitSpec;
  /**
   * Account-key change uploads, per session (tenth review): each writes up to 512 KiB and totals the rows sent so far.
   * A whole vault (64 MiB in ~400 KB batches) is about 170 of them.
   */
  keyRotationRows: RateLimitSpec;
  /** Account changes, per session (an account gets ACCOUNT_LIMIT_FACTOR times as many): password, recovery key, 2FA, deletion, account-key change (each runs Argon2, mails or audits). */
  accountChange: RateLimitSpec;
  /** Reported exports, per account (each adds a row to the activity log). */
  exportLog: RateLimitSpec;
  /** New feedback threads. */
  feedbackCreate: RateLimitSpec;
  /** Feedback replies (user replies only; operator routes apply no limit). */
  feedbackMessage: RateLimitSpec;
  /** Reading a feedback conversation, per account: each answer holds all of it (security review 2026-12-23). */
  feedbackRead: RateLimitSpec;
};

/** Per client IP (role changes, team key changes, team notes, team renames and confirms 60/hour each per session, 180 per account; reported exports 60/hour per account; account changes 30/hour per session, 90 per account): prelogin 30/min, login 10/min, register 5/hour, recover 10/hour, refresh 120/min, team invites 30/hour, new feedback 10/hour, feedback replies 60/hour, reading a feedback conversation 60/min per account. */
export const DEFAULT_RATE_LIMITS: RateLimits = {
  prelogin: { limit: 30, windowMs: 60_000 },
  login: { limit: 10, windowMs: 60_000 },
  register: { limit: 5, windowMs: 3_600_000 },
  recover: { limit: 10, windowMs: 3_600_000 },
  refresh: { limit: 120, windowMs: 60_000 },
  invite: { limit: 30, windowMs: 3_600_000 },
  roleChange: { limit: 60, windowMs: 3_600_000 },
  rotate: { limit: 60, windowMs: 3_600_000 },
  teamNotes: { limit: 60, windowMs: 3_600_000 },
  teamChange: { limit: 60, windowMs: 3_600_000 },
  teamEmptyTrash: { limit: 20, windowMs: 3_600_000 },
  teamHoldWrites: { limit: 12, windowMs: 3_600_000 },
  exportLog: { limit: 60, windowMs: 3_600_000 },
  accountChange: { limit: 30, windowMs: 3_600_000 },
  keyRotationRows: { limit: 400, windowMs: 3_600_000 },
  feedbackCreate: { limit: 10, windowMs: 3_600_000 },
  feedbackMessage: { limit: 60, windowMs: 3_600_000 },
  feedbackRead: { limit: 60, windowMs: 60_000 },
};

export const SWEEP_INTERVAL_MS = 60_000;
export const MAX_KEYS = 50_000;

/**
 * Bucket key for an address: IPv4 stays whole, IPv6 collapses to its /64 prefix (one subscriber
 * can rotate through the whole /64 for free). IPv4-mapped IPv6 is treated as the IPv4 address.
 */
export function ipBucket(ip: string): string {
  let a = ip.trim().toLowerCase().split("%")[0]!;
  if (!a.includes(":")) return a;
  const mapped = /^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return mapped[1]!;
  if (a.includes(".")) return a; // some other embedded-IPv4 form: leave as is
  const [head = "", tail] = a.split("::");
  const h = head === "" ? [] : head.split(":");
  const t = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups =
    tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  a = groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":");
  return `${a}::/64`;
}

/**
 * In-memory sliding-window limiter (single process). Every request counts, whatever the outcome.
 * Over the limit: 429 `rate_limited` with `Retry-After` in seconds. Memory is bounded: expired
 * keys are swept at most once per minute, and past `maxKeys` the oldest keys are evicted.
 */
export function rateLimit(opts: {
  key: (c: Context) => string;
  limit: number;
  windowMs: number;
  now?: () => Date;
  maxKeys?: number;
  /** Called on every sweep (tests). */
  onSweep?: () => void;
  /** After the request: true gives the request back (it isn't counted), e.g. one a later step refused as busy. */
  refund?: (c: Context) => boolean;
}): MiddlewareHandler {
  const hits = new Map<string, number[]>();
  const now = opts.now ?? (() => new Date());
  const maxKeys = opts.maxKeys ?? MAX_KEYS;
  let lastSweep = Number.NEGATIVE_INFINITY;

  return async (c, next) => {
    const t = now().getTime();
    const cutoff = t - opts.windowMs;
    const key = opts.key(c);

    if (t - lastSweep >= SWEEP_INTERVAL_MS) {
      lastSweep = t;
      opts.onSweep?.();
      for (const [k, ts] of hits) if ((ts.at(-1) ?? 0) <= cutoff) hits.delete(k);
    }

    const recent = (hits.get(key) ?? []).filter((x) => x > cutoff);
    const limited = recent.length >= opts.limit;
    if (!limited) recent.push(t);
    // Re-insert so Map order is least-recently-used first, then evict from the front.
    hits.delete(key);
    while (hits.size >= maxKeys) hits.delete(hits.keys().next().value as string);
    hits.set(key, recent);

    if (limited) {
      const retryAfter = Math.max(1, Math.ceil((recent[0]! + opts.windowMs - t) / 1000));
      c.header("Retry-After", String(retryAfter));
      return c.json({ code: "rate_limited", message: "Too many requests", retryAfter }, 429);
    }
    await next();
    if (opts.refund?.(c)) {
      const kept = hits.get(key);
      const at = kept?.lastIndexOf(t) ?? -1;
      if (at >= 0) kept!.splice(at, 1);
    }
  };
}

/** Limiter keyed by client IP (IPv6 by /64) and route. Without a known IP all requests share one bucket. */
/** An IPv4 address, or an IPv6 /48 (a routed site, which may hold 65 536 /64s). */
export function ipNetwork(ip: string | null | undefined): string {
  if (!ip) return "unknown";
  const b = ipBucket(ip);
  return b.endsWith("::/64") ? `${b.slice(0, -5).split(":").slice(0, 3).join(":")}::/48` : b;
}

/** How many times the per-address limit a whole IPv6 /48 gets (see networkRateLimit). */
export const NETWORK_LIMIT_FACTOR = 4;

/**
 * The same limit per IPv6 /48, NETWORK_LIMIT_FACTOR times as high, next to the per-address one: each /64 of a /48 has
 * its own address limit, so without this one site could run Argon2 (login, sign-up, recovery) as fast as it likes and
 * keep everyone else's sign-ins waiting. For IPv4 it is the address limit again, so it never bites first.
 */
export function networkRateLimit(route: string, spec: RateLimitSpec, now: () => Date): MiddlewareHandler {
  return rateLimit({
    key: (c) => `${ipNetwork(clientIp(c))}|net|${route}`,
    ...spec,
    limit: spec.limit * NETWORK_LIMIT_FACTOR,
    now,
  });
}

/** How many times the limit of one session a whole account gets (see accountRateLimit). */
export const ACCOUNT_LIMIT_FACTOR = 3;

/**
 * Per signed-in session (after requireAuth): one budget for every account change `route` names, so a stolen session
 * can't keep the server hashing, mailing or auditing for it. The account has its own, ACCOUNT_LIMIT_FACTOR times as
 * high: with only that one, a stolen session kept its owner from changing the password for an hour, also after it was
 * signed out (security review 2026-12-23, fourth round).
 */
export function accountRateLimit(
  route: string,
  deps: { rateLimits?: Partial<RateLimits> | undefined; clock: () => Date },
): MiddlewareHandler {
  return sessionRateLimit(route, { ...DEFAULT_RATE_LIMITS.accountChange, ...deps.rateLimits?.accountChange, now: deps.clock });
}

/**
 * `opts.limit` per signed-in session, and ACCOUNT_LIMIT_FACTOR times that for its account (see accountRateLimit), for
 * the requests `route` names. Every limit on what an owner or admin does after a theft is one of these: re-encrypting,
 * changing a team's key, removing someone (security review 2026-12-24, fifth round).
 */
export function sessionRateLimit(
  route: string,
  opts: RateLimitSpec & { now: () => Date; refund?: (c: Context) => boolean },
): MiddlewareHandler {
  const perSession = rateLimit({ ...opts, key: (c) => `${String(c.get("sessionId"))}|session|${route}` });
  const perAccount = rateLimit({
    ...opts,
    key: (c) => `${String(c.get("userId"))}|account|${route}`,
    limit: opts.limit * ACCOUNT_LIMIT_FACTOR,
  });
  // The session first: what it is refused doesn't count for the account.
  return async (c, next) => {
    let res: Response | void = undefined;
    const refused = await perSession(c, async () => {
      res = await perAccount(c, next);
    });
    return refused ?? res;
  };
}

export function ipRateLimit(route: string, spec: RateLimitSpec, now: () => Date): MiddlewareHandler {
  return rateLimit({
    key: (c) => {
      const ip = clientIp(c);
      return `${ip ? ipBucket(ip) : "unknown"}|${route}`;
    },
    ...spec,
    now,
  });
}
