import type { Context, MiddlewareHandler } from "hono";
import type { AuthEnv } from "../auth/middleware.js";

/** How long a body may take to arrive in full (408 after), at most: see readMs. */
export const BODY_READ_MS = 60_000;
/** The slowest a body may come, beyond BODY_GRACE_MS. */
export const BODY_BYTES_PER_SECOND = 64 * 1024;
/**
 * A body must keep pace (ninth review): after BODY_GRACE_MS, at least its share of the bytes it reserved for the time
 * gone by, as if it arrived evenly within readMs. A slow trickle holding a big reservation is cut off early.
 */
export const BODY_GRACE_MS = 5_000;
/**
 * How long a body of `reserved` bytes may take: a small one gets less. Else a tiny one that never sends its last byte
 * keeps pace for a minute, and two of them hold every key change from their network (security review 2026-12-23).
 */
const readMs = (reserved: number): number => Math.min(BODY_READ_MS, BODY_GRACE_MS + (reserved / BODY_BYTES_PER_SECOND) * 1000);

/**
 * Reads a body, keeping it to its pace (ninth review): "late" when it hasn't arrived after readMs,
 * or after BODY_GRACE_MS has fewer bytes than its even share of `reserved` for the time gone by; "large" when it has
 * more than `reserved`. Not Hono's bodyLimit: that reads a body without a stated length to its end before anything here
 * runs, at whatever pace it comes (security review 2026-12-23). Errors of the stream are thrown.
 */
export async function paced(c: Context, reserved: number): Promise<{ text: string } | "late" | "large"> {
  const body = c.req.raw.body;
  if (!body) return { text: "" };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  const start = Date.now();
  const limit = readMs(reserved);
  const behind = () => {
    const gone = Date.now() - start;
    if (gone >= limit) return true;
    if (gone < BODY_GRACE_MS) return false;
    return got < (reserved * (gone - BODY_GRACE_MS)) / (limit - BODY_GRACE_MS);
  };
  let next = reader.read();
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick = new Promise<"tick">((resolve) => {
        timer = setTimeout(() => resolve("tick"), 500);
      });
      const r = await Promise.race([next, tick]).finally(() => clearTimeout(timer));
      if (r === "tick") {
        if (behind()) {
          next.catch(() => undefined);
          void reader.cancel().catch(() => undefined);
          return "late";
        }
        continue;
      }
      if (r.done) break;
      chunks.push(r.value);
      got += r.value.byteLength;
      if (got > reserved) {
        void reader.cancel().catch(() => undefined);
        return "large";
      }
      // After every piece too, not only in a silence: a steady trickle of tiny ones never leaves one (security review 2026-12-23).
      if (behind()) {
        void reader.cancel().catch(() => undefined);
        return "late";
      }
      next = reader.read();
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // A read still pending after a cancel: the stream goes with the connection.
    }
  }
  const all = new Uint8Array(got);
  let at = 0;
  for (const ch of chunks) {
    all.set(ch, at);
    at += ch.byteLength;
  }
  return { text: new TextDecoder().decode(all) };
}

/** Ends the connection of a body that was cut off, and with it what it would still have buffered. */
export function hangUp(c: Context): void {
  (c.env as { incoming?: { destroy(): void } } | undefined)?.incoming?.destroy();
}

/** Keeps a body read here for the handler (Hono reads it once). */
export function keepBody(c: Context, text: string): void {
  (c.req as unknown as { bodyCache: Record<string, unknown> }).bodyCache.text = Promise.resolve(text);
}

/** Waits until a read has ended, or a second after it was cut off, whatever happens to it: its bytes count until then. */
export const readEnded = (read: Promise<unknown>): Promise<unknown> =>
  Promise.race([read.catch(() => undefined), new Promise((r) => setTimeout(r, 1_000))]);

/** Account requests with a body at once, from being read to being answered, of one session. */
export const ACCOUNT_UPLOADS_PER_SESSION = 4;
/** The same of one account: more than one session gets, so a stolen one can't keep its owner from changing the password. */
export const ACCOUNT_UPLOADS_PER_ACCOUNT = 12;
/** Bytes of them the server holds at once, all accounts together. */
export const ACCOUNT_BYTES_IN_FLIGHT = 64 * 1024 * 1024;

/**
 * Reads the body of an account request, under limits on what is held at once (security review 2026-12-23, third round):
 * Hono's bodyLimit reads one without a stated length to its end, however long that takes and however many there are. A
 * body reserves the length it states, or `max` without one (a proxy may leave it out). Each `max` has its own bytes,
 * so account-key changes, the largest, can't keep the small requests out. After requireAuth.
 */
export function accountUploads(): (max: number, tooLarge: (c: Context) => Response) => MiddlewareHandler<AuthEnv> {
  const running = new Map<string, number>();
  const add = (key: string, n: number) => {
    const next = (running.get(key) ?? 0) + n;
    if (next > 0) running.set(key, next);
    else running.delete(key);
  };
  return (max, tooLarge) => {
    let held = 0;
    return async (c, next) => {
      if (!c.req.raw.body) return next();
      const declared = Number(c.req.header("content-length") ?? NaN);
      const stated = Number.isSafeInteger(declared) && declared >= 0;
      if (stated && declared > max) return tooLarge(c);
      const reserved = stated ? declared : max;
      const session = `s ${c.get("sessionId")}`;
      const account = `a ${c.get("userId")}`;
      if (
        (running.get(session) ?? 0) >= ACCOUNT_UPLOADS_PER_SESSION ||
        (running.get(account) ?? 0) >= ACCOUNT_UPLOADS_PER_ACCOUNT ||
        held + reserved > ACCOUNT_BYTES_IN_FLIGHT
      ) {
        c.header("Retry-After", "5");
        return c.json({ code: "rate_limited", message: "Too many requests at once. Try again in a moment.", retryAfter: 5 }, 429);
      }
      held += reserved;
      add(session, 1);
      add(account, 1);
      const read = paced(c, reserved);
      try {
        const got = await read;
        if (got === "large") return tooLarge(c);
        if (got === "late") {
          hangUp(c);
          return c.json({ code: "timeout", message: "The request took too long to arrive" }, 408);
        }
        keepBody(c, got.text);
        await next();
      } finally {
        await readEnded(read);
        held -= reserved;
        add(session, -1);
        add(account, -1);
      }
    };
  };
}
