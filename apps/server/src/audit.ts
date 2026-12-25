import { createHash } from "node:crypto";
import { and, isNotNull, isNull, like, lt, notLike, or, sql } from "drizzle-orm";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { auditLog, teams, users } from "./db/schema.js";
import type { Db } from "./db/client.js";
import type { ProxyTrust } from "./security/proxy-trust.js";

export type AuditEvent =
  | "login"
  | "login_failed"
  /** The right master password, without the right 2FA code. `detail`: see codeMissing. */
  | "login_code_missing"
  | "password_changed"
  | "recovery_key_changed"
  | "recovery_started"
  | "recovery_completed"
  | "sign_key_set"
  | "user_keys_set"
  | "email_confirmed"
  | "2fa_setup_started"
  | "account_key_rotation_started"
  | "account_key_rotated"
  | "sign_key_replaced"
  | "2fa_enabled"
  | "2fa_disabled"
  | "export_plain"
  | "export_encrypted"
  | "session_revoked"
  | "trash_emptied"
  | "team_created"
  | "team_renamed"
  | "team_ip_allowlist_changed"
  | "team_deleted"
  | "team_invited"
  | "team_invite_revoked"
  | "team_invite_declined"
  | "team_invite_dropped"
  | "team_notes_changed"
  | "team_accepted"
  | "team_confirmed"
  | "team_reconfirmed"
  /** A member's account-key change resealed their copy of the team key; the team owes a key change. */
  | "team_member_keys_changed"
  /** An admin's signing-key change appended its two hand-over lists to the team's chain. */
  | "team_handover"
  | "team_role_changed"
  | "team_removed"
  | "team_left"
  | "team_rotated"
  | "team_suspended"
  | "team_restored"
  | "team_trash_emptied"
  | "team_export_plain"
  | "team_export_encrypted"
  | "operator_granted"
  | "operator_revoked";

/** The longest `detail` an event keeps. */
export const AUDIT_DETAIL_MAX = 320;

/**
 * A detail made of lists (`Added a, b; removed c`) that fits AUDIT_DETAIL_MAX: as many items as fit, in order, then
 * "(+N more)", so a cut list never reads as complete.
 */
export function listDetail(parts: readonly { label: string; items: readonly string[] }[]): string {
  const total = parts.reduce((n, p) => n + p.items.length, 0);
  const render = (budget: number): { text: string; shown: number } => {
    let shown = 0;
    const out: string[] = [];
    for (const p of parts) {
      if (p.items.length === 0) {
        if (p.label) out.push(p.label);
        continue;
      }
      const kept: string[] = [];
      for (const item of p.items) {
        if (shown >= budget) break;
        kept.push(item);
        shown++;
      }
      if (kept.length > 0) out.push(`${p.label} ${kept.join(", ")}`);
    }
    return { text: out.join("; "), shown };
  };
  for (let budget = total; budget >= 0; budget--) {
    const { text, shown } = render(budget);
    const full = shown === total ? text : `${text} (+${total - shown} more)`;
    if (full.length <= AUDIT_DETAIL_MAX) return full;
  }
  return `(${total} changes)`;
}

export type AuditReq = { ip: string | undefined; userAgent: string | undefined; secret: string };

declare module "hono" {
  interface ContextVariableMap {
    /** Set for every request by createApp (TRUSTED_PROXIES). */
    proxyTrust?: ProxyTrust;
  }
}

const socketPeer = (c: Context): string | undefined => {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
};

/**
 * Client IP: it keys the rate limits, the lockouts and the team IP allowlists. Only cf-connecting-ip (set by
 * Cloudflare) is used; x-forwarded-for is client-controlled and never used. The header counts only from the peers in
 * TRUSTED_PROXIES (production: the cloudflared container): anything else that reaches the app's port directly is taken
 * at its own socket address, so it can't pick an address. Unset in production, nobody's header is believed, and no peer
 * is taken for the client: it may be a proxy nobody told us of (as below), so every address is unknown. Outside
 * production (dev, tests) an unset list believes it from anyone.
 *
 * An untrusted peer that does send cf-connecting-ip is the client of nobody we know: it is most likely the proxy itself
 * while its host name isn't resolved (yet, or again after a restart gave it a new address). Its own address would then
 * stand for every client behind it, and satisfy a team allowlist that covers the proxy's private range. So the address
 * is unknown: team allowlists refuse it, and the rate limits put it in the "unknown" bucket.
 */
export function clientIp(c: Context): string | undefined {
  const trust = c.get("proxyTrust");
  const cf = c.req.header("cf-connecting-ip")?.trim();
  if (trust?.enforced) {
    const peer = socketPeer(c);
    if (!trust.trusts(peer)) return cf || !trust.configured ? undefined : peer;
  }
  if (cf) return cf;
  if (process.env.NODE_ENV === "production") return undefined;
  return socketPeer(c);
}

export const auditReq = (c: Context, secret: string): AuditReq => ({
  ip: clientIp(c),
  userAgent: c.req.header("user-agent")?.slice(0, 300),
  secret,
});

/** Stores an IP hash (SHA-256 of the IP with the server secret), never the raw IP. */
type Insertable = Pick<Db["orm"], "insert">;

/** Stores an IP hash (SHA-256 of the IP with the server secret), never the raw IP. */
export async function audit(
  db: Db,
  userId: string,
  event: AuditEvent,
  req: AuditReq | null,
  teamId?: string,
  about?: AuditAbout,
): Promise<void> {
  await auditIn(db.orm, userId, event, req, teamId, about);
}

/**
 * `audit`, not waited for: a failed sign-in for an account that exists must not take longer than one for an address
 * that doesn't (the wait for the row would tell them apart). A lost row is only logged.
 */
export function auditUnawaited(db: Db, userId: string, event: AuditEvent, req: AuditReq | null): void {
  void audit(db, userId, event, req).catch((e: unknown) => console.error("audit write failed:", e instanceof Error ? e.name : "unknown"));
}

/** Who or what a team event is about (shown in the team's activity log). */
export type AuditAbout = { targetUserId?: string; detail?: string };

/** How long an account's own events are kept. A team's log, and who was made operator, stay. */
const PERSONAL_AUDIT_DAYS = 365;
/**
 * How long a team's log still names a deleted account by email (ninth review): long enough for its admins to see who
 * did what before an account went, not for good. Events older than this lose the email once the account is gone, and
 * the log of a team that no longer exists keeps none.
 */
export const DELETED_EMAIL_DAYS = 90;

export async function purgeAudit(db: Db, now: Date): Promise<void> {
  await db.orm
    .delete(auditLog)
    .where(
      and(
        isNull(auditLog.teamId),
        notLike(auditLog.event, "operator_%"),
        lt(auditLog.createdAt, new Date(now.getTime() - PERSONAL_AUDIT_DAYS * 86_400_000)),
      ),
    );
  const old = new Date(now.getTime() - DELETED_EMAIL_DAYS * 86_400_000).toISOString();
  const gone = sql`not exists (select 1 from ${teams} where ${teams.id} = ${auditLog.teamId})`;
  await db.orm
    .update(auditLog)
    .set({ actorEmail: null })
    .where(and(isNotNull(auditLog.actorEmail), or(and(isNull(auditLog.userId), sql`${auditLog.createdAt} < ${old}::timestamptz`), gone)));
  await db.orm
    .update(auditLog)
    .set({ targetEmail: null })
    .where(and(isNotNull(auditLog.targetEmail), or(and(isNull(auditLog.targetUserId), sql`${auditLog.createdAt} < ${old}::timestamptz`), gone)));
  // Tenth review: an invite's detail is the invitee's address (someone who may never have had an account), and every
  // team row keeps the network and browser it came from. Both go after the same time, and at once for a team that's gone.
  const oldOrGone = or(sql`${auditLog.createdAt} < ${old}::timestamptz`, gone);
  await db.orm
    .update(auditLog)
    .set({ detail: null })
    .where(and(isNotNull(auditLog.teamId), isNotNull(auditLog.detail), like(auditLog.event, "team\\_invite%"), oldOrGone));
  await db.orm
    .update(auditLog)
    .set({ ipHash: null, userAgent: null })
    .where(and(isNotNull(auditLog.teamId), or(isNotNull(auditLog.ipHash), isNotNull(auditLog.userAgent)), oldOrGone));
}

/** Same as audit, on any executor (e.g. inside a transaction). */
export async function auditIn(
  x: Insertable,
  /** Null for an event the server did on its own (an invite dropped to make room for another). */
  userId: string | null,
  event: AuditEvent,
  req: AuditReq | null,
  teamId?: string,
  about?: AuditAbout,
): Promise<void> {
  const ipHash = req?.ip ? createHash("sha256").update(`${req.secret}:${req.ip}`).digest("hex") : null;
  await x.insert(auditLog).values({
    userId,
    teamId: teamId ?? null,
    event,
    targetUserId: about?.targetUserId ?? null,
    detail: about?.detail?.slice(0, AUDIT_DETAIL_MAX) ?? null,
    // A team row keeps who it was about by email too: the ids go null when an account is deleted.
    actorEmail: teamId && userId ? sql`(select ${users.email} from ${users} where ${users.id} = ${userId})` : null,
    targetEmail: teamId && about?.targetUserId ? sql`(select ${users.email} from ${users} where ${users.id} = ${about.targetUserId})` : null,
    ipHash,
    userAgent: req?.userAgent ?? null,
  });
}
