import { createHash } from "node:crypto";
import type { Context } from "hono";
import { auditLog } from "./db/schema.js";
import type { Db } from "./db/client.js";

export type AuditEvent =
  | "login"
  | "login_failed"
  | "password_changed"
  | "2fa_enabled"
  | "2fa_disabled"
  | "export"
  | "session_revoked"
  | "account_deleted";

export type AuditReq = { ip: string | undefined; userAgent: string | undefined; secret: string };

/** Client IP behind the Cloudflare tunnel; undefined when unknown. */
export function clientIp(c: Context): string | undefined {
  const cf = c.req.header("cf-connecting-ip");
  if (cf) return cf.trim();
  const xff = c.req.header("x-forwarded-for");
  if (xff) return xff.split(",")[0]?.trim() || undefined;
  return undefined;
}

export const auditReq = (c: Context, secret: string): AuditReq => ({
  ip: clientIp(c),
  userAgent: c.req.header("user-agent")?.slice(0, 300),
  secret,
});

/** Stores an IP hash (SHA-256 of the IP with the server secret), never the raw IP. */
export async function audit(db: Db, userId: string, event: AuditEvent, req: AuditReq): Promise<void> {
  const ipHash = req.ip ? createHash("sha256").update(`${req.secret}:${req.ip}`).digest("hex") : null;
  await db.orm.insert(auditLog).values({ userId, event, ipHash, userAgent: req.userAgent ?? null });
}
