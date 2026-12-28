import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sign, verify } from "hono/jwt";
import type { Config } from "../config.js";

export const ACCESS_TTL_S = 15 * 60;
export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
export const EMAIL_TOKEN_TTL_MS = 24 * 3600 * 1000;

/** 32 random bytes as base64url. */
export const newToken = (): string => randomBytes(32).toString("base64url");

/** SHA-256 (hex) of the token's raw bytes. Only this is ever stored. */
export const hashToken = (token: string): string =>
  createHash("sha256").update(Buffer.from(token, "base64url")).digest("hex");

export const REFRESH_GRACE_MS = 10_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
/** base64url length of a tagged secret: a nonce and its tag. */
const TAGGED_CHARS = Math.ceil(((NONCE_BYTES + TAG_BYTES) * 4) / 3);

/** The tag over a refresh token's nonce, bound to its session, under a key derived from JWT_SECRET. */
const refreshTag = (jwtSecret: string, sessionId: string, nonce: Buffer): Buffer => {
  const key = createHmac("sha256", jwtSecret).update("vault refresh-token tag v1").digest();
  return createHmac("sha256", key).update(sessionId.toLowerCase()).update(nonce).digest().subarray(0, TAG_BYTES);
};

/**
 * Refresh tokens are `<sessionId>.<secret>`; the session id lets us tell reuse from garbage. The secret is a nonce and
 * a tag only the server can make, so it can also tell a token it issued for this session, however old, from a guess:
 * a thief who rotates a stolen token twice is still caught when the real device presents its own (security review
 * 2026-12-21, finding 8), and a guessed secret still signs nobody out.
 */
export const makeRefreshToken = (jwtSecret: string, sessionId: string): { token: string; hash: string } => {
  const nonce = randomBytes(NONCE_BYTES);
  const secret = Buffer.concat([nonce, refreshTag(jwtSecret, sessionId, nonce)]).toString("base64url");
  return { token: `${sessionId}.${secret}`, hash: hashToken(secret) };
};
/**
 * A session id as this server writes it. The database compares ids without looking at letter case, but the limits per session
 * (wrong passwords, requests, uploads) count by text: spelled another way, one session had them again, time after time
 * (security audit 2026-12-28, thirteenth round). So no other spelling comes out of a token.
 */
const ownSpelling = (sessionId: string): string => sessionId.toLowerCase();

/** `issued`: the secret carries this server's tag for this session (any token it made; older ones have none). */
export function parseRefreshToken(jwtSecret: string, token: string): { sessionId: string; hash: string; issued: boolean } | null {
  const i = token.indexOf(".");
  if (i < 0) return null;
  const sessionId = ownSpelling(token.slice(0, i));
  const secret = token.slice(i + 1);
  if (!UUID.test(sessionId) || !/^[A-Za-z0-9_-]{1,100}$/.test(secret)) return null;
  let issued = false;
  if (secret.length === TAGGED_CHARS) {
    const raw = Buffer.from(secret, "base64url");
    const tag = raw.subarray(NONCE_BYTES);
    issued = tag.length === TAG_BYTES && timingSafeEqual(tag, refreshTag(jwtSecret, sessionId, raw.subarray(0, NONCE_BYTES)));
  }
  return { sessionId, hash: hashToken(secret), issued };
}

/**
 * A token that ends its session and does nothing else (`POST /api/auth/end-session`): the session id and a tag only this
 * server can make. An app can keep it in the clear, so a sign-out from its lock screen, where the refresh token is
 * sealed, still ends the session here (security review 2026-12-24, fifth round). The same one for the session's whole life.
 */
export const makeSignOutToken = (jwtSecret: string, sessionId: string): string => `${sessionId}.${signOutTag(jwtSecret, sessionId).toString("base64url")}`;

const signOutTag = (jwtSecret: string, sessionId: string): Buffer => {
  const key = createHmac("sha256", jwtSecret).update("vault sign-out token v1").digest();
  return createHmac("sha256", key).update(sessionId.toLowerCase()).digest();
};

/** The session a sign-out token is for; null for one this server didn't make. */
export function parseSignOutToken(jwtSecret: string, token: string): string | null {
  const [sessionId = "", tag = "", ...rest] = token.split(".");
  if (rest.length > 0 || !UUID.test(sessionId)) return null;
  const given = Buffer.from(tag, "base64url");
  const want = signOutTag(jwtSecret, sessionId);
  return given.length === want.length && timingSafeEqual(given, want) ? ownSpelling(sessionId) : null;
}

/** `gen`: the session's token generation (sessions.tokenGen); tokens from before it existed have none, which is 0. */
export type AccessClaims = { userId: string; sessionId: string; gen: number };

export function signAccessToken(config: Config, now: Date, c: AccessClaims): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return sign({ sub: c.userId, sid: c.sessionId, gen: c.gen, iat, exp: iat + ACCESS_TTL_S }, config.jwtSecret, "HS256");
}

/** Verifies signature and expiry against the injected clock. Returns null on any failure. */
export async function verifyAccessToken(config: Config, now: Date, token: string): Promise<AccessClaims | null> {
  try {
    // exp/nbf/iat are checked below with the injected clock, not the wall clock.
    const p = await verify(token, config.jwtSecret, { alg: "HS256", exp: false, nbf: false, iat: false });
    if (typeof p.sub !== "string" || typeof p.sid !== "string" || typeof p.exp !== "number") return null;
    if (p.exp <= Math.floor(now.getTime() / 1000)) return null;
    const gen = p.gen ?? 0;
    if (typeof gen !== "number") return null;
    return { userId: p.sub, sessionId: ownSpelling(p.sid), gen };
  } catch {
    return null;
  }
}
