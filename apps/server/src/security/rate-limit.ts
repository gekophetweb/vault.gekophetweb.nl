import type { Context, MiddlewareHandler } from "hono";
import { clientIp } from "../audit.js";

export type RateLimitSpec = { limit: number; windowMs: number };
export type RateLimits = { prelogin: RateLimitSpec; login: RateLimitSpec; register: RateLimitSpec };

/** Per client IP: prelogin 30/min, login 10/min, register 5/hour. */
export const DEFAULT_RATE_LIMITS: RateLimits = {
  prelogin: { limit: 30, windowMs: 60_000 },
  login: { limit: 10, windowMs: 60_000 },
  register: { limit: 5, windowMs: 3_600_000 },
};

const SWEEP_AT = 10_000;

/**
 * In-memory sliding-window limiter (single process). Every request counts, whatever the outcome.
 * Over the limit: 429 `rate_limited` with `Retry-After` in seconds.
 */
export function rateLimit(opts: {
  key: (c: Context) => string;
  limit: number;
  windowMs: number;
  now?: () => Date;
}): MiddlewareHandler {
  const hits = new Map<string, number[]>();
  const now = opts.now ?? (() => new Date());

  return async (c, next) => {
    const t = now().getTime();
    const cutoff = t - opts.windowMs;
    const key = opts.key(c);

    if (hits.size >= SWEEP_AT) {
      for (const [k, ts] of hits) if ((ts.at(-1) ?? 0) <= cutoff) hits.delete(k);
    }

    const recent = (hits.get(key) ?? []).filter((x) => x > cutoff);
    if (recent.length >= opts.limit) {
      hits.set(key, recent);
      const retryAfter = Math.max(1, Math.ceil((recent[0]! + opts.windowMs - t) / 1000));
      c.header("Retry-After", String(retryAfter));
      return c.json({ code: "rate_limited", message: "Too many requests" }, 429);
    }
    recent.push(t);
    hits.set(key, recent);
    await next();
  };
}

/** Limiter keyed by client IP and route. Without a known IP all requests share one bucket. */
export function ipRateLimit(route: string, spec: RateLimitSpec, now: () => Date): MiddlewareHandler {
  return rateLimit({ key: (c) => `${clientIp(c) ?? "unknown"}|${route}`, ...spec, now });
}
