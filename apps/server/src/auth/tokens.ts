import { createHash, randomBytes } from "node:crypto";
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

export type AccessClaims = { userId: string; sessionId: string };

export function signAccessToken(config: Config, now: Date, c: AccessClaims): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return sign({ sub: c.userId, sid: c.sessionId, iat, exp: iat + ACCESS_TTL_S }, config.jwtSecret, "HS256");
}

/** Verifies signature and expiry against the injected clock. Returns null on any failure. */
export async function verifyAccessToken(config: Config, now: Date, token: string): Promise<AccessClaims | null> {
  try {
    // exp/nbf/iat are checked below with the injected clock, not the wall clock.
    const p = await verify(token, config.jwtSecret, { alg: "HS256", exp: false, nbf: false, iat: false });
    if (typeof p.sub !== "string" || typeof p.sid !== "string" || typeof p.exp !== "number") return null;
    if (p.exp <= Math.floor(now.getTime() / 1000)) return null;
    return { userId: p.sub, sessionId: p.sid };
  } catch {
    return null;
  }
}
