import type { Context, Env, MiddlewareHandler } from "hono";
import { clientIp } from "../audit.js";
import type { AuthEnv } from "../auth/middleware.js";
import { ipNetwork } from "./rate-limit.js";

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
 * Asked for every piece of a body before it is kept: `take` false refuses it. `cut` (set here) ends the read from outside.
 * `patient`: only BODY_READ_MS counts, not the pace.
 */
export type Meter = { take: (bytes: number) => boolean; cut?: () => void; patient?: boolean };

/**
 * Reads a body, keeping it to its pace (ninth review): "late" when it hasn't arrived after readMs,
 * or after BODY_GRACE_MS has fewer bytes than its even share of `reserved` for the time gone by; "large" when it has
 * more than `reserved`; "refused" when `meter` says so. Not Hono's bodyLimit: that reads a body without a stated length
 * to its end before anything here runs, at whatever pace it comes (security review 2026-12-23). Errors of the stream
 * are thrown.
 */
export async function paced(c: Context, reserved: number): Promise<{ text: string } | "late" | "large">;
export async function paced(c: Context, reserved: number, meter: Meter): Promise<{ text: string } | "late" | "large" | "refused">;
export async function paced(c: Context, reserved: number, meter?: Meter): Promise<{ text: string } | "late" | "large" | "refused"> {
  const body = c.req.raw.body;
  if (!body) return { text: "" };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  let cut = false;
  if (meter) {
    meter.cut = () => {
      cut = true;
      // Ends the read that waits below.
      void reader.cancel().catch(() => undefined);
    };
  }
  const start = Date.now();
  const limit = meter?.patient ? BODY_READ_MS : readMs(reserved);
  const behind = () => {
    const gone = Date.now() - start;
    if (gone >= limit) return true;
    if (meter?.patient || gone < BODY_GRACE_MS) return false;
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
      if (cut) return "refused";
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
      if (meter && !meter.take(r.value.byteLength)) {
        void reader.cancel().catch(() => undefined);
        return "refused";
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

/** Account requests with a body at once, from their first byte to being answered, of one session. */
export const ACCOUNT_UPLOADS_PER_SESSION = 4;
/** The same of one account: more than one session gets, so a stolen one can't keep its owner from changing the password. */
export const ACCOUNT_UPLOADS_PER_ACCOUNT = 12;
/** Bytes of them the server holds at once, all accounts together. */
export const ACCOUNT_BYTES_IN_FLIGHT = 64 * 1024 * 1024;
/** Sign-in, sign-up and recovery requests with a body at once from one network (ipNetwork). */
export const AUTH_UPLOADS_PER_NETWORK = 32;
/** Bytes of them the server holds at once, all networks together. */
export const AUTH_BYTES_IN_FLIGHT = 16 * 1024 * 1024;
/**
 * Vault, team, invite and feedback requests with a body at once of one session. Apps send one save at a time for each
 * space, so at most one for the personal vault and each team.
 */
export const UPLOADS_PER_SESSION = 32;
/** The same of one account. */
export const UPLOADS_PER_ACCOUNT = 96;
/** Bytes of them the server holds at once, all accounts and all these routes together. */
export const UPLOAD_BYTES_IN_FLIGHT = 64 * 1024 * 1024;

export type Uploads<E extends Env> = (max: number, tooLarge: (c: Context) => Response) => MiddlewareHandler<E>;
type Upload = Meter & { owner: string; got: number; reading: boolean };

/**
 * Reads the body of a request under limits on what is held at once (security review 2026-12-23, third round): Hono's
 * bodyLimit reads one without a stated length to its end, however long that takes and however many there are.
 *
 * Only what has arrived counts, never what a request says will come (fourth round): a few accounts that only stated a
 * length kept everybody else from changing a password. So an upload takes its place at its first byte, and a request
 * without a body takes none. When `budget` is full, the owner holding the most gives way, not whoever comes next.
 *
 * `places`: how many uploads each key may have at once; the last key owns the bytes. Each `max` has its own bytes, so
 * account-key changes, the largest, can't keep the small requests out; with `shared` they are all together. `patient`: a
 * slow one has the full BODY_READ_MS, whatever its size. `share`: the part of `budget` one owner may hold with more than
 * one upload; what has arrived in full can't be cut off any more, so without it a single account's requests that are
 * being handled could keep everybody else out.
 */
function limitedUploads<E extends Env>(
  places: (c: Context<E>) => [key: string, limit: number][],
  budget: number,
  { shared = false, patient = false, share = 1 } = {},
): Uploads<E> {
  const running = new Map<string, number>();
  const add = (key: string, n: number) => {
    const next = (running.get(key) ?? 0) + n;
    if (next > 0) running.set(key, next);
    else running.delete(key);
  };
  const memory = () => {
    const live = new Set<Upload>();
    const owned = new Map<string, number>();
    let held = 0;
    const count = (u: Upload, n: number) => {
      u.got += n;
      held += n;
      const all = (owned.get(u.owner) ?? 0) + n;
      if (all > 0) owned.set(u.owner, all);
      else owned.delete(u.owner);
    };
    const release = (u: Upload) => count(u, -u.got);
    /** Cuts off the largest unfinished upload of whoever holds the most; false when there is none. */
    const makeRoom = (): boolean => {
      const reading = [...live].filter((u) => u.reading && u.got > 0);
      const by = new Map<string, number>();
      for (const u of reading) by.set(u.owner, (by.get(u.owner) ?? 0) + u.got);
      const [most] = [...by].sort((a, b) => b[1] - a[1]);
      const [largest] = reading.filter((u) => u.owner === most?.[0]).sort((a, b) => b.got - a.got);
      if (!largest) return false;
      largest.reading = false;
      release(largest);
      largest.cut?.();
      return true;
    };
    const keep = (u: Upload, n: number) => {
      count(u, n);
      const all = owned.get(u.owner)!;
      if (all > budget * share && all > u.got) {
        u.reading = false;
        release(u);
      }
      while (held > budget && makeRoom());
    };
    return { live, release, keep };
  };
  const together = shared ? memory() : null;
  return (max, tooLarge) => {
    const { live, release, keep } = together ?? memory();
    return async (c, next) => {
      if (!c.req.raw.body) return next();
      const declared = Number(c.req.header("content-length") ?? NaN);
      const stated = Number.isSafeInteger(declared) && declared >= 0;
      if (stated && declared > max) return tooLarge(c);
      const keys = places(c);
      const u: Upload = {
        owner: keys.at(-1)![0],
        got: 0,
        reading: true,
        patient,
        take(n) {
          if (!live.has(u)) {
            if (keys.some(([key, limit]) => (running.get(key) ?? 0) >= limit)) return false;
            live.add(u);
            for (const [key] of keys) add(key, 1);
          }
          keep(u, n);
          return u.reading;
        },
      };
      const read = paced(c, stated ? declared : max, u);
      try {
        const got = await read;
        u.reading = false;
        if (got === "large") return tooLarge(c);
        if (got === "late") {
          hangUp(c);
          return c.json({ code: "timeout", message: "The request took too long to arrive" }, 408);
        }
        if (got === "refused") {
          c.header("Retry-After", "5");
          return c.json({ code: "rate_limited", message: "Too many requests at once. Try again in a moment.", retryAfter: 5 }, 429);
        }
        keepBody(c, got.text);
        await next();
      } finally {
        await readEnded(read);
        if (live.delete(u)) for (const [key] of keys) add(key, -1);
        release(u);
      }
    };
  };
}

/** For account requests, after requireAuth. */
export const accountUploads = (budget = ACCOUNT_BYTES_IN_FLIGHT): Uploads<AuthEnv> =>
  limitedUploads(
    (c) => [
      [`s ${c.get("sessionId")}`, ACCOUNT_UPLOADS_PER_SESSION],
      [`a ${c.get("userId")}`, ACCOUNT_UPLOADS_PER_ACCOUNT],
    ],
    budget,
  );

/** For the vault, team, invite and feedback routes, after requireAuth. */
export const signedInUploads = (budget = UPLOAD_BYTES_IN_FLIGHT): Uploads<AuthEnv> =>
  limitedUploads(
    (c) => [
      [`s ${c.get("sessionId")}`, UPLOADS_PER_SESSION],
      [`a ${c.get("userId")}`, UPLOADS_PER_ACCOUNT],
    ],
    budget,
    { shared: true, patient: true, share: 1 / 4 },
  );

/** For requests nobody is signed in for yet: per network, before any rate limit has seen them. */
export const authUploads = (budget = AUTH_BYTES_IN_FLIGHT): Uploads<Env> =>
  limitedUploads((c) => [[ipNetwork(clientIp(c)), AUTH_UPLOADS_PER_NETWORK]], budget);
