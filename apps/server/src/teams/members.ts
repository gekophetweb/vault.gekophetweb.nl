import { and, count, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import type { Context } from "hono";
import * as S from "@vault/api-client";
import type { AppDeps } from "../app.js";
import { auditIn, auditReq, clientIp, type AuditReq } from "../audit.js";
import { requireAuth, stillSignedIn, type AuthEnv } from "../auth/middleware.js";
import { auditLog, teamInviteMails, teamInvites, teamRosters, teamMembers, teams, userKeys, users } from "../db/schema.js";
import { isUniqueViolation } from "../db/errors.js";
import { lockOn } from "../db/locks.js";
import { BadBody, fail, ipRestrictedResponse, parseBody } from "../http.js";
import { confirmedMail, inviteMail, removedMail, type TeamMail } from "../mail/team-mails.js";
import { emailHash } from "../security/lockout.js";
import { DEFAULT_RATE_LIMITS, ipRateLimit, sessionRateLimit } from "../security/rate-limit.js";
import { inWriteTurn, syncBusy } from "../security/sync-gate.js";
import { nextTeamRevision, type Tx } from "../vault/revision.js";
import { freeRoomOf } from "../vault/size.js";
import { IpRestricted, activeMember, blockedByIp, teamAccess } from "./access.js";
import { endHold, requireNotHeld } from "./hold.js";
import { appendRoster, requireCurrentKey, requireSigned } from "./rosters.js";
import { teamSignature } from "./signed-change.js";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 64 * 1024;
const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;
/** A team mails the same address again only once this long has passed since its last mail. */
const INVITE_REMAIL_MS = 12 * 3600 * 1000;
/** Invite mails one address gets in a day: from all teams together, and from one sender whatever the team. */
const INVITE_MAILS_PER_DAY = 5;
const INVITE_MAILS_PER_SENDER = 2;
/**
 * Past INVITE_MAILS_PER_DAY a team that mailed this address nothing today still gets one, up to this many: a few
 * accounts working together can't use up an address's day and keep a real team's invite from being mailed.
 */
const INVITE_MAILS_HARD_CAP = 20;
const INVITE_MAIL_WINDOW_MS = 24 * 3600 * 1000;
/** Invite mails one account sends in a day, to every address together: the service can't be used to send spam. */
export const INVITE_MAILS_PER_ACCOUNT = 50;
/** Events per page of the team log. */
const AUDIT_PAGE = 500;
/** Signed member lists per page: each is up to 64 KiB, and the chain only grows. */
export const ROSTER_PAGE = 50;
/** Bytes of lists in one page (always one list at least). */
export const ROSTER_PAGE_BYTES = 512 * 1024;
const normEmail = (e: string): string => e.trim().toLowerCase();

/** Thrown inside a transaction to roll it back and answer with `res`. */
export class Stop {
  constructor(readonly res: Response) {}
}

export type Removal = { outcome: "ok"; wasConfirmed: boolean } | { outcome: "last_admin" } | { outcome: "gone" };

/**
 * Open invites someone sent for a team go when they stop being its admin (removed, left, suspended or made a member).
 * Each is logged in the team (team_invite_dropped), so its admins can tell it from a revoke: as `actor`, whoever made
 * the change (the admin who demoted, removed or suspended the sender, or the sender leaving), about the sender. So does
 * their hold on the team's writes, which nobody could end otherwise.
 */
export async function dropInvitesBy(tx: Tx, teamId: string, sender: string, now: Date, actor: Actor): Promise<void> {
  await endHold(tx, teamId, sender, now);
  const gone = await tx
    .delete(teamInvites)
    .where(and(eq(teamInvites.teamId, teamId), eq(teamInvites.invitedBy, sender)))
    .returning({ email: teamInvites.email });
  for (const g of gone) {
    await auditIn(tx, actor.userId, "team_invite_dropped", actor.req, teamId, { targetUserId: sender, detail: `${g.email} (sender no longer an admin)` });
  }
}

/** Who made a membership change, and their request (for the team log). */
export type Actor = { userId: string; req: AuditReq };

/** True when the team has an admin with access besides `userId`. */
export async function hasOtherAdmin(tx: Tx, teamId: string, userId: string): Promise<boolean> {
  const [others] = await tx
    .select({ n: count() })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.role, "admin"), activeMember, ne(teamMembers.userId, userId)));
  return (others?.n ?? 0) > 0;
}

/**
 * Removes one membership. The caller must hold the team row lock (nextTeamRevision) so the admin
 * count cannot race. Removing a confirmed member means the team key must rotate: that is recorded
 * on the team (rotation_pending, pending_removals) until an admin rotates.
 */
export async function removeMemberIn(tx: Tx, teamId: string, userId: string, email: string, now: Date, actor: Actor): Promise<Removal> {
  const [m] = await tx
    .select({ role: teamMembers.role, status: teamMembers.status })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
  if (!m) return { outcome: "gone" };
  const wasConfirmed = m.status === "confirmed";
  if (m.role === "admin" && wasConfirmed && !(await hasOtherAdmin(tx, teamId, userId))) return { outcome: "last_admin" };
  await tx.delete(teamMembers).where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
  await dropInvitesBy(tx, teamId, userId, now, actor);
  if (wasConfirmed) {
    const [t] = await tx.select({ p: teams.pendingRemovals }).from(teams).where(eq(teams.id, teamId));
    const list = Array.isArray(t?.p) ? (t.p as unknown[]) : [];
    await tx
      .update(teams)
      // The user id goes with it: an admin's device matches each trusted member who is missing to one of these.
      .set({ rotationPending: true, pendingRemovals: [...list, { email, userId, at: now.toISOString() }] })
      .where(eq(teams.id, teamId));
  }
  return { outcome: "ok", wasConfirmed };
}

/**
 * Drops every membership of a user that is about to be deleted. Teams where they are the only
 * member are deleted; elsewhere the membership goes as a removal. Returns false (the caller rolls
 * back) when they are the only admin of a team that has other members.
 */
/**
 * The memberships that count towards MAX_TEAMS_PER_USER: not ones someone is being removed from, which their apps
 * no longer show (so they couldn't leave them to make room).
 */
/**
 * Open invites one address may hold, from all teams together. A full address makes room by dropping the oldest
 * invite of whoever holds the most there, so a few accounts that fill it only push out their own invites.
 */
export const MAX_INVITES_PER_ADDRESS = 50;
/** Open invites one inviting account may hold to one address, over all its teams. */
export const MAX_INVITES_PER_SENDER_TO_ADDRESS = 5;

export const activeMemberships = (userId: string) => and(eq(teamMembers.userId, userId), isNull(teamMembers.suspendedAt));

export async function dropMembershipsIn(tx: Tx, userId: string, email: string, now: Date, req: AuditReq): Promise<boolean> {
  // Same lock order as accept (user row, then team rows), teams in id order.
  const mine = await tx
    .select({ teamId: teamMembers.teamId })
    .from(teamMembers)
    .where(eq(teamMembers.userId, userId))
    .orderBy(teamMembers.teamId);
  for (const { teamId } of mine) {
    if ((await nextTeamRevision(tx, teamId)) === null) continue;
    const [n] = await tx.select({ n: count() }).from(teamMembers).where(eq(teamMembers.teamId, teamId));
    if ((n?.n ?? 0) <= 1) {
      await auditIn(tx, userId, "team_deleted", req, teamId);
      await tx.delete(teams).where(eq(teams.id, teamId));
      continue;
    }
    const [m] = await tx
      .select({ suspendedAt: teamMembers.suspendedAt })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
    if ((await removeMemberIn(tx, teamId, userId, email, now, { userId, req })).outcome === "last_admin") return false;
    await freeRoomOf(tx, teamId, userId);
    // Someone an admin was removing (suspended) doesn't get to have left instead: it stays a removal, of them.
    if (m?.suspendedAt) await auditIn(tx, userId, "team_removed", req, teamId, { targetUserId: userId, detail: "account deleted while being removed" });
    else await auditIn(tx, userId, "team_left", req, teamId);
  }
  return true;
}

export async function sendMail(deps: AppDeps, m: TeamMail): Promise<void> {
  try {
    await deps.mailer.send(m.to, m.subject, m.text);
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}

/**
 * Runs `fn` in a transaction, in the account's turn for writes: most of them wait for a team's row lock. A thrown Stop, or
 * a session signed out meanwhile, rolls back and becomes the response.
 */
export const inTx = <T>(deps: AppDeps, c: Context<AuthEnv>, fn: (tx: Tx) => Promise<T>): Promise<T | Response> =>
  inWriteTurn(deps.syncGate!, c, async () => {
    try {
      return await deps.db.orm.transaction(async (tx) => {
        const out = await fn(tx);
        if (!(await stillSignedIn(tx, c))) throw new Stop(fail(c, 401, "unauthorized", "Authentication required"));
        return out;
      });
    } catch (e) {
      if (e instanceof Stop) return e.res;
      throw e;
    }
  });

/** Whose request it is, for a hold on the team's writes (hold.ts). */
export const holder = (c: Context<AuthEnv>) => ({ userId: c.get("userId"), sessionId: c.get("sessionId") });

const uuidParam = (c: Context, name: string): string | null => {
  const v = c.req.param(name) ?? "";
  return UUID.test(v) ? v.toLowerCase() : null;
};

function middleware(deps: AppDeps, app: Hono<AuthEnv>, tag: string): void {
  app.use(
    "*",
    requireAuth(deps),
    deps.uploads!(MAX_BODY_BYTES, (c) => c.json({ code: "validation", message: "Request body too large" }, 413)),
  );
  app.onError((e, c) => {
    if (e instanceof BadBody) return fail(c, 400, "validation", e.message);
    if (e instanceof IpRestricted) return ipRestrictedResponse(c);
    console.error(`${tag} route error:`, e instanceof Error ? e.name : "unknown");
    return c.json({ code: "internal", message: "Internal error" }, 500);
  });
}

/** Member, invite and audit routes under /api/teams/:id. */
export function mountMemberRoutes(app: Hono<AuthEnv>, deps: AppDeps): void {
  const { db } = deps;
  const nf = (c: Context) => fail(c, 404, "not_found", "Not found");

  /** Admin-only gate without a lock: for before the first lock. What is written needs `lockAsAdmin` as well. */
  const requireAdmin = async (c: Context, t: Tx, userId: string, teamId: string): Promise<void> => {
    if ((await teamAccess(t, userId, teamId, clientIp(c)))?.role !== "admin") throw new Stop(nf(c));
  };

  /**
   * For before the lock on `target`'s user row: an admin here, and `target` a member with `status`. Anyone can make a team
   * of their own, and could otherwise hold up the account changes of someone who isn't in it.
   */
  const requireAdminOver = async (c: Context, t: Tx, userId: string, teamId: string, target: string, status: "accepted" | "confirmed"): Promise<void> => {
    await requireAdmin(c, t, userId, teamId);
    const [m] = await t
      .select({ status: teamMembers.status })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target)));
    if (m?.status !== status) throw new Stop(nf(c));
  };

  /**
   * Admin-only gate that also takes the team row lock (and bumps the revision). A member, an
   * outsider and a missing team all answer 404. The cheap unlocked check comes first so outsiders
   * cannot contend for the lock; the locked re-check closes the race with a concurrent demotion.
   */
  const lockAsAdmin = async (c: Context, t: Tx, userId: string, teamId: string): Promise<void> => {
    await requireAdmin(c, t, userId, teamId);
    if ((await nextTeamRevision(t, teamId)) === null) throw new Stop(nf(c));
    await requireAdmin(c, t, userId, teamId);
  };

  const inviteLimit = ipRateLimit("invite", { ...DEFAULT_RATE_LIMITS.invite, ...deps.rateLimits?.invite }, deps.clock);

  app.post("/:id/invites", inviteLimit, async (c) => {
    const teamId = uuidParam(c, "id");
    if (!teamId) return nf(c);
    const b = await parseBody(c, S.InviteMemberRequest);
    const email = normEmail(b.email);
    const userId = c.get("userId");
    const now = deps.clock();
    const out = await inTx(deps, c, async (t) => {
      if ((await teamAccess(t, userId, teamId, clientIp(c)))?.role !== "admin") throw new Stop(nf(c));
      // Locks the team (serializing the limit checks) without bumping its revision: invites are not synced.
      const locked = await t.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for("update");
      if (locked.length === 0 || (await teamAccess(t, userId, teamId, clientIp(c)))?.role !== "admin") throw new Stop(nf(c));
      const [me] = await t.select({ email: users.email }).from(users).where(eq(users.id, userId));
      if (!me) throw new Stop(nf(c));
      await t.delete(teamInvites).where(and(eq(teamInvites.teamId, teamId), lte(teamInvites.expiresAt, now)));
      const [existing] = await t
        .select({ id: teamMembers.userId })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .where(and(eq(teamMembers.teamId, teamId), sql`lower(${users.email}) = ${email}`));
      // Already a member: nothing to invite. The answer stays the same.
      if (existing) return null;
      const [members] = await t.select({ n: count() }).from(teamMembers).where(eq(teamMembers.teamId, teamId));
      if ((members?.n ?? 0) >= S.MAX_TEAM_MEMBERS) throw new Stop(fail(c, 400, "limit", "Team is full"));
      const [open] = await t
        .select({ n: count() })
        .from(teamInvites)
        .where(and(eq(teamInvites.teamId, teamId), ne(teamInvites.email, email)));
      if ((open?.n ?? 0) >= S.MAX_OPEN_INVITES) throw new Stop(fail(c, 400, "limit", "Too many open invites"));
      const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
      // Re-inviting refreshes the invite but mails at most once per INVITE_REMAIL_MS and team, and at most
      // INVITE_MAILS_PER_DAY times a day in all, so the route cannot be used to flood an address: counted apart
      // from the invite, which can be revoked. One sender gets INVITE_MAILS_PER_SENDER of those, so they can't use
      // them all up to keep anyone else's invite from being mailed. The answer is the same either way.
      const recipientHash = emailHash(deps.config.preloginSecret, `invite\n${email}`);
      // Other teams' invites to this address wait: the team lock doesn't cover the counts below.
      await lockOn(t, recipientHash);
      // One address holds a bounded number of open invites (from every team), each sender only a few of them; a full
      // address drops the oldest invite of the sender with the most there, so filling it blocks nobody else.
      const others = await t
        .select({ id: teamInvites.id, invitedBy: teamInvites.invitedBy, createdAt: teamInvites.createdAt })
        .from(teamInvites)
        .where(and(eq(teamInvites.email, email), ne(teamInvites.teamId, teamId), gt(teamInvites.expiresAt, now)))
        .orderBy(teamInvites.createdAt);
      if (others.filter((o) => o.invitedBy === userId).length >= MAX_INVITES_PER_SENDER_TO_ADDRESS) {
        throw new Stop(fail(c, 400, "limit", "You have too many open invites to this address"));
      }
      // A refresh of this team's invite adds none: nothing to make room for. Else the new one counts as this sender's
      // when finding who holds the most (their invite from this team included).
      const [own] = await t
        .select({ id: teamInvites.id })
        .from(teamInvites)
        .where(and(eq(teamInvites.email, email), eq(teamInvites.teamId, teamId), gt(teamInvites.expiresAt, now)));
      if (!own && others.length >= MAX_INVITES_PER_ADDRESS) {
        const held = new Map<string, number>([[userId, 1]]);
        for (const o of others) held.set(o.invitedBy ?? "", (held.get(o.invitedBy ?? "") ?? 0) + 1);
        const most = Math.max(...held.values());
        // On a tie with the sender (eighth review), the sender's own oldest goes. With none of their own to drop (everyone
        // holds one), the invite of a sender whose account is gone or newer than this sender's goes, the newest first
        // (ninth review): so filling an address with fresh sign-ups blocks no older account. Else it is refused.
        let drop = others.find((o) => held.get(o.invitedBy ?? "") === most)!;
        if (held.get(userId) === most) {
          const mine = others.find((o) => o.invitedBy === userId);
          if (mine) drop = mine;
          else {
            const ids = [...new Set(others.map((o) => o.invitedBy).filter((x): x is string => x !== null))];
            const ages = new Map(
              (await t.select({ id: users.id, createdAt: users.createdAt }).from(users).where(inArray(users.id, [...ids, userId]))).map(
                (u) => [u.id, u.createdAt.getTime()],
              ),
            );
            const mineAt = ages.get(userId) ?? Number.POSITIVE_INFINITY;
            const age = (o: (typeof others)[number]) => (o.invitedBy === null ? Number.POSITIVE_INFINITY : (ages.get(o.invitedBy) ?? Number.POSITIVE_INFINITY));
            const newer = others.filter((o) => age(o) > mineAt).sort((a, b) => age(b) - age(a));
            if (!newer[0]) throw new Stop(fail(c, 400, "limit", "This address has too many open invites"));
            drop = newer[0];
          }
        }
        const [gone] = await t.delete(teamInvites).where(eq(teamInvites.id, drop.id)).returning({ teamId: teamInvites.teamId });
        if (gone) {
          // Done by the server, not by anyone in that team (tenth review): logged with no actor. The account whose
          // invite made room isn't named either: they aren't in that team.
          await auditIn(t, null, "team_invite_dropped", null, gone.teamId, { detail: `${email} (dropped automatically: too many open invites to this address)` });
        }
      }
      await t.delete(teamInviteMails).where(lt(teamInviteMails.sentAt, new Date(now.getTime() - INVITE_MAIL_WINDOW_MS)));
      const sent = await t
        .select({ teamId: teamInviteMails.teamId, sentBy: teamInviteMails.sentBy, sentAt: teamInviteMails.sentAt })
        .from(teamInviteMails)
        .where(eq(teamInviteMails.recipientHash, recipientHash));
      const teamHasOne = sent.some((m) => m.teamId === teamId);
      const [byMe] = await t
        .select({ n: count() })
        .from(teamInviteMails)
        .where(and(eq(teamInviteMails.sentBy, userId), gt(teamInviteMails.sentAt, new Date(now.getTime() - INVITE_MAIL_WINDOW_MS))));
      const mail =
        (byMe?.n ?? 0) < INVITE_MAILS_PER_ACCOUNT &&
        (sent.length < INVITE_MAILS_PER_DAY || (!teamHasOne && sent.length < INVITE_MAILS_HARD_CAP)) &&
        sent.filter((m) => m.sentBy === userId).length < INVITE_MAILS_PER_SENDER &&
        !sent.some((m) => m.teamId === teamId && now.getTime() - m.sentAt.getTime() < INVITE_REMAIL_MS);
      if (mail) await t.insert(teamInviteMails).values({ recipientHash, teamId, sentBy: userId, sentAt: now });
      await t
        .insert(teamInvites)
        .values({ teamId, email, invitedBy: userId, expiresAt })
        .onConflictDoUpdate({ target: [teamInvites.teamId, teamInvites.email], set: { expiresAt, invitedBy: userId } });
      await auditIn(t, userId, "team_invited", auditReq(c, deps.config.preloginSecret), teamId, { detail: email });
      return mail ? me.email : null;
    });
    if (out instanceof Response) return out;
    // The mail goes to the invited address whether or not an account exists, and names no team.
    if (out) await sendMail(deps, inviteMail(email, out, deps.config.appOrigin));
    return c.body(null, 204);
  });

  app.get("/:id/members", async (c) => {
    const teamId = uuidParam(c, "id");
    if (!teamId) return nf(c);
    const userId = c.get("userId");
    const access = await db.orm.transaction((t) => teamAccess(t, userId, teamId, clientIp(c)));
    if (!access) return nf(c);
    const rows = await db.orm
      .select({
        userId: teamMembers.userId,
        email: users.email,
        role: teamMembers.role,
        status: teamMembers.status,
        suspendedAt: teamMembers.suspendedAt,
        publicKey: userKeys.publicKey,
        signPublicKey: userKeys.signPublicKey,
        keySig: userKeys.keySig,
      })
      .from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .leftJoin(userKeys, eq(userKeys.userId, teamMembers.userId))
      .where(eq(teamMembers.teamId, teamId))
      .orderBy(teamMembers.createdAt, teamMembers.userId);
    const role = (r: string): S.TeamRole => (r === "admin" ? "admin" : "member");
    if (access.role !== "admin") {
      // Plain members see who is on the team, nothing more (no ids, no pending people).
      return c.json({
        members: rows.filter((r) => r.status === "confirmed" && r.suspendedAt === null).map((r) => ({ email: r.email, role: role(r.role) })),
      });
    }
    const invites = await db.orm
      .select({ id: teamInvites.id, email: teamInvites.email, expiresAt: teamInvites.expiresAt })
      .from(teamInvites)
      .where(and(eq(teamInvites.teamId, teamId), gt(teamInvites.expiresAt, deps.clock())))
      .orderBy(teamInvites.createdAt);
    const [team] = await db.orm.select({ p: teams.pendingRemovals }).from(teams).where(eq(teams.id, teamId));
    return c.json({
      members: rows.map((r) => ({
        userId: r.userId,
        email: r.email,
        role: role(r.role),
        status: r.status === "confirmed" ? "confirmed" : "accepted",
        ...(r.suspendedAt !== null ? { suspended: true } : {}),
        // What a rotation seals the new team key to. An accepted member's key is fetched (and its
        // fingerprint checked) through the confirm flow's public-key endpoint instead.
        publicKey: r.status === "confirmed" ? (r.publicKey ?? null) : null,
        ...(r.status === "confirmed" && r.signPublicKey && r.keySig ? { signPublicKey: r.signPublicKey, keySig: r.keySig } : {}),
      })),
      invites: invites.map((i) => ({ id: i.id, email: i.email, expiresAt: i.expiresAt.toISOString() })),
      pendingRemovals: Array.isArray(team?.p) ? team.p : [],
    });
  });

  app.delete("/:id/invites/:inviteId", async (c) => {
    const teamId = uuidParam(c, "id");
    const inviteId = uuidParam(c, "inviteId");
    if (!teamId || !inviteId) return nf(c);
    const userId = c.get("userId");
    const out = await inTx(deps, c, async (t) => {
      if ((await teamAccess(t, userId, teamId, clientIp(c)))?.role !== "admin") throw new Stop(nf(c));
      // Nothing to revoke: no lock for it.
      const [open] = await t.select({ id: teamInvites.id }).from(teamInvites).where(and(eq(teamInvites.id, inviteId), eq(teamInvites.teamId, teamId)));
      if (!open) throw new Stop(nf(c));
      // Again under the team row lock: a demotion that committed while this waited wins.
      await t.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for("update");
      if ((await teamAccess(t, userId, teamId, clientIp(c)))?.role !== "admin") throw new Stop(nf(c));
      const rows = await t
        .delete(teamInvites)
        .where(and(eq(teamInvites.id, inviteId), eq(teamInvites.teamId, teamId)))
        .returning({ id: teamInvites.id, email: teamInvites.email });
      if (rows.length === 0) throw new Stop(nf(c));
      await auditIn(t, userId, "team_invite_revoked", auditReq(c, deps.config.preloginSecret), teamId, { detail: rows[0]!.email });
      return true;
    });
    if (out instanceof Response) return out;
    return c.body(null, 204);
  });

  app.get("/:id/members/:userId/public-key", async (c) => {
    const teamId = uuidParam(c, "id");
    const target = uuidParam(c, "userId");
    if (!teamId || !target) return nf(c);
    const named = c.req.query("listSeq");
    const seq = named === undefined ? null : S.ListSeqQuery.safeParse(named);
    if (seq && !seq.success) return fail(c, 400, "validation", "listSeq must be a list number");
    const listSeq = seq?.data ?? null;
    const userId = c.get("userId");
    const access = await db.orm.transaction((t) => teamAccess(t, userId, teamId, clientIp(c)));
    if (access?.role !== "admin") return nf(c);
    const [row] = await db.orm
      .select({
        publicKey: userKeys.publicKey,
        signPublicKey: userKeys.signPublicKey,
        keySig: userKeys.keySig,
        adminId: teamMembers.confirmingAdminId,
        adminSeq: teamMembers.confirmingListSeq,
      })
      .from(teamMembers)
      .innerJoin(userKeys, eq(userKeys.userId, teamMembers.userId))
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target), eq(teamMembers.status, "accepted")));
    if (!row) return nf(c);
    // Remember who looked at this key to confirm the member: the member asks for that admin's
    // signing key to check the safety number (GET /confirming-admin), and for the list that admin's code is tied to.
    // In a turn, and only when it changes something: it waits for the admin's own row, which emptying their trash holds
    // (security review 2026-12-26, tenth round).
    if (row.adminId !== userId || row.adminSeq !== listSeq) {
      const kept = await inWriteTurn(deps.syncGate!, c, async () => {
        await db.orm
          .update(teamMembers)
          .set({ confirmingAdminId: userId, confirmingListSeq: listSeq })
          .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target), eq(teamMembers.status, "accepted")));
      });
      if (kept instanceof Response) return kept;
    }
    return c.json({
      publicKey: row.publicKey,
      ...(row.signPublicKey && row.keySig ? { signPublicKey: row.signPublicKey, keySig: row.keySig } : {}),
      ...(listSeq === null ? {} : { listSeq }),
    });
  });

  // Each signed confirm adds a list to the team's chain for good: limited per account like role changes (tenth review).
  const confirmLimit = sessionRateLimit("team-confirm", {
    ...DEFAULT_RATE_LIMITS.teamChange,
    ...deps.rateLimits?.teamChange,
    now: deps.clock,
    refund: blockedByIp,
  });
  app.post("/:id/members/:userId/confirm", confirmLimit, async (c) => {
    const teamId = uuidParam(c, "id");
    const target = uuidParam(c, "userId");
    if (!teamId || !target) return nf(c);
    const b = await parseBody(c, S.ConfirmMemberRequest);
    const signed = await teamSignature(deps, c);
    if (signed instanceof Response) return signed;
    const userId = c.get("userId");
    const now = deps.clock();
    const out = await inTx(deps, c, async (t) => {
      // Before any lock: only an admin the member waits for can hold up that member's account changes.
      await requireAdminOver(c, t, userId, teamId, target, "accepted");
      // The member's user row first, like every path that takes a user and a team: an account-key change of theirs
      // (which locks it) then lands wholly before or after this, never between the key check below and the write.
      // The key is read by a statement of its own, after the lock: joined to it, a confirm that waited for such a change
      // would still see the key from before (only the locked row is read again after the wait).
      await t.select({ id: users.id }).from(users).where(eq(users.id, target)).for("no key update");
      const [k] = await t.select({ publicKey: userKeys.publicKey }).from(userKeys).where(eq(userKeys.userId, target));
      await lockAsAdmin(c, t, userId, teamId);
      await requireNotHeld(t, teamId, holder(c), now);
      const [m] = await t
        .select({
          email: users.email,
          status: teamMembers.status,
          keyVersion: teams.keyVersion,
          rosterEnc: teams.rosterEnc,
          rosterSeq: teams.rosterSeq,
        })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .innerJoin(teams, eq(teams.id, teamMembers.teamId))
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target)));
      if (!m || m.status !== "accepted") throw new Stop(nf(c));
      if (b.publicKey !== undefined && b.publicKey !== k?.publicKey) {
        throw new Stop(fail(c, 409, "member_key_changed", "Their keys changed after you opened the confirmation. Check the safety number with them again."));
      }
      // Whatever REQUIRE_SIGNED_ROSTERS says: on a team with a signed list, a confirm without one would give someone the
      // key without listing them, and the admins' apps could then neither remove them nor change the key.
      requireSigned(true, m, b.rosterSeq);
      requireCurrentKey(m, b.keyVersion);
      if (b.rosterSeq !== undefined) {
        // A signed list: the seq compare-and-swap (under the team row lock taken by lockAsAdmin)
        // replaces the baseRosterEnc check, so two confirms cannot both claim the same seq.
        await appendRoster(t, teamId, b.rosterSeq, b.keyVersion, b.rosterEnc, userId);
      } else {
        // The roster is replaced only by one built on the current one, so two confirms cannot drop
        // each other's member. Only on a team with no signed list yet (see requireSigned above).
        if (b.baseRosterEnc !== m.rosterEnc) throw new Stop(fail(c, 409, "conflict", "The team's members changed"));
        await t.update(teams).set({ rosterEnc: b.rosterEnc }).where(eq(teams.id, teamId));
      }
      await t
        .update(teamMembers)
        .set({ status: "confirmed", wrappedTeamKey: b.wrappedTeamKey, keyVersion: b.keyVersion, confirmedAt: now })
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target)));
      await auditIn(t, userId, "team_confirmed", auditReq(c, deps.config.preloginSecret), teamId, { targetUserId: target });
      return m.email;
    });
    if (out instanceof Response) return out;
    await sendMail(deps, confirmedMail(out));
    return c.body(null, 204);
  });

  // After a member changed their account keys, an admin who checked the new signing key signs a list that carries it.
  // Shares the confirm budget: it adds a list to the chain for good just the same.
  app.post("/:id/members/:userId/reconfirm", confirmLimit, async (c) => {
    const teamId = uuidParam(c, "id");
    const target = uuidParam(c, "userId");
    if (!teamId || !target) return nf(c);
    const b = await parseBody(c, S.ReconfirmMemberRequest);
    const signed = await teamSignature(deps, c);
    if (signed instanceof Response) return signed;
    const userId = c.get("userId");
    const out = await inTx(deps, c, async (t) => {
      await lockAsAdmin(c, t, userId, teamId);
      await requireNotHeld(t, teamId, holder(c), deps.clock());
      // Nobody re-confirms themselves: the check is another admin's.
      if (target === userId) throw new Stop(fail(c, 400, "validation", "Invalid request: you cannot re-confirm yourself"));
      const [m] = await t
        .select({ status: teamMembers.status, suspendedAt: teamMembers.suspendedAt, keyVersion: teams.keyVersion })
        .from(teamMembers)
        .innerJoin(teams, eq(teams.id, teamMembers.teamId))
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target)));
      if (!m || m.status !== "confirmed" || m.suspendedAt !== null) throw new Stop(nf(c));
      requireCurrentKey(m, b.keyVersion);
      await appendRoster(t, teamId, b.rosterSeq, b.keyVersion, b.rosterEnc, userId);
      await auditIn(t, userId, "team_reconfirmed", auditReq(c, deps.config.preloginSecret), teamId, { targetUserId: target });
      return true;
    });
    if (out instanceof Response) return out;
    return c.body(null, 204);
  });

  // Each signed role change adds a list to the team's chain for good (and setting a role again is a legitimate one:
  // a server-side admin can still be a member in the signed list), so they are limited per account.
  const roleLimit = sessionRateLimit("team-role", {
    ...DEFAULT_RATE_LIMITS.roleChange,
    ...deps.rateLimits?.roleChange,
    now: deps.clock,
    refund: blockedByIp,
  });
  app.patch("/:id/members/:userId", roleLimit, async (c) => {
    const teamId = uuidParam(c, "id");
    const target = uuidParam(c, "userId");
    if (!teamId || !target) return nf(c);
    const b = await parseBody(c, S.SetMemberRoleRequest);
    const signed = await teamSignature(deps, c);
    if (signed instanceof Response) return signed;
    const userId = c.get("userId");
    const out = await inTx(deps, c, async (t) => {
      await lockAsAdmin(c, t, userId, teamId);
      await requireNotHeld(t, teamId, holder(c), deps.clock());
      const [team] = await t
        .select({ keyVersion: teams.keyVersion, rosterSeq: teams.rosterSeq })
        .from(teams)
        .where(eq(teams.id, teamId));
      if (!team) throw new Stop(nf(c));
      requireSigned(deps.config.requireSignedRosters, team, b.rosterSeq);
      // A signed change names the key version its list is under (the schema takes all three or none).
      if (b.keyVersion !== undefined) requireCurrentKey(team, b.keyVersion);
      const [m] = await t
        .select({ role: teamMembers.role, status: teamMembers.status, suspendedAt: teamMembers.suspendedAt })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target)));
      // Only confirmed members can hold a role that carries access, and nobody who is being removed.
      if (!m || m.status !== "confirmed" || m.suspendedAt !== null) throw new Stop(nf(c));
      if (m.role === "admin" && b.role === "member") {
        if (!(await hasOtherAdmin(t, teamId, target))) throw new Stop(fail(c, 409, "last_admin", "A team needs at least one admin"));
      }
      await t
        .update(teamMembers)
        .set({ role: b.role })
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target)));
      if (b.role === "member") await dropInvitesBy(t, teamId, target, deps.clock(), { userId, req: auditReq(c, deps.config.preloginSecret) });
      // A stale seq or key version throws and rolls the role change back with it. (An unsigned change to a
      // signed team leaves the chain alone: release-A compatibility while the flag is off.)
      if (b.rosterSeq !== undefined && b.rosterEnc !== undefined && b.keyVersion !== undefined) {
        await appendRoster(t, teamId, b.rosterSeq, b.keyVersion, b.rosterEnc, userId);
      }
      await auditIn(t, userId, "team_role_changed", auditReq(c, deps.config.preloginSecret), teamId, { targetUserId: target, detail: b.role });
      return true;
    });
    if (out instanceof Response) return out;
    return c.body(null, 204);
  });

  app.delete("/:id/members/:userId", async (c) => {
    const teamId = uuidParam(c, "id");
    const target = uuidParam(c, "userId");
    if (!teamId || !target) return nf(c);
    const userId = c.get("userId");
    const self = target === userId;
    // Leaving too: only an invite and a new check bring an admin back (security review 2026-12-25, ninth round).
    const signed = await teamSignature(deps, c);
    if (signed instanceof Response) return signed;
    const now = deps.clock();
    const out = await inTx(deps, c, async (t) => {
      if (self) {
        // Leaving needs a membership of any status, but not one an admin is removing: that removal finishes as a
        // removal (audit, mail, the key change it owes), and a leaving admin can't leave a list behind that nobody
        // could replace any more.
        const [m] = await t
          .select({ u: teamMembers.userId, suspendedAt: teamMembers.suspendedAt })
          .from(teamMembers)
          .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
        if (!m || m.suspendedAt !== null) throw new Stop(nf(c));
        if ((await nextTeamRevision(t, teamId)) === null) throw new Stop(nf(c));
        // Again under the team lock: an admin's suspend may have committed while this waited for it (security review
        // 2026-12-21, finding 11).
        const [again] = await t
          .select({ suspendedAt: teamMembers.suspendedAt })
          .from(teamMembers)
          .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
        if (!again || again.suspendedAt !== null) throw new Stop(nf(c));
        // An admin is changing the team's key: this would make them start over (security review 2026-12-26, tenth round).
        await requireNotHeld(t, teamId, holder(c), now);
      } else {
        await requireAdmin(c, t, userId, teamId);
        // Nobody to remove: no lock for it, and no new revision.
        const [there] = await t.select({ u: teamMembers.userId }).from(teamMembers).where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target)));
        if (!there) throw new Stop(nf(c));
        await lockAsAdmin(c, t, userId, teamId);
        // Removing a confirmed member is a list change (only confirmed members are in signed lists);
        // with signing required it goes through rotate. Invited and accepted members stay plain removals.
        const [team] = await t.select({ rosterSeq: teams.rosterSeq }).from(teams).where(eq(teams.id, teamId));
        if (!team) throw new Stop(nf(c));
        const [m] = await t
          .select({ status: teamMembers.status })
          .from(teamMembers)
          .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target)));
        if (m?.status === "confirmed") requireSigned(deps.config.requireSignedRosters, team, undefined);
      }
      const [u] = await t.select({ email: users.email }).from(users).where(eq(users.id, target));
      const req = auditReq(c, deps.config.preloginSecret);
      const r = await removeMemberIn(t, teamId, target, u?.email ?? "", now, { userId, req });
      if (r.outcome === "gone") throw new Stop(nf(c));
      if (r.outcome === "last_admin") throw new Stop(fail(c, 409, "last_admin", "A team needs at least one admin"));
      await freeRoomOf(t, teamId, target);
      await auditIn(t, userId, self ? "team_left" : "team_removed", req, teamId, self ? undefined : { targetUserId: target });
      return { email: u?.email ?? null };
    });
    if (out instanceof Response) return out;
    if (!self && out.email) await sendMail(deps, removedMail(out.email));
    return c.body(null, 204);
  });

  /**
   * The first step of removing a confirmed member: their access stops now, under the team lock, before the key
   * change that takes them out of the team. That change is refused when the team changes while it is made, so
   * without this they could hold on to their access for as long as they kept writing. They stay in the (signed)
   * member list until then. DELETE gives the access back, for a removal that is called off.
   */
  const suspend = (on: boolean) => async (c: Context<AuthEnv>) => {
    const teamId = uuidParam(c, "id");
    const target = uuidParam(c, "userId");
    if (!teamId || !target) return nf(c);
    const userId = c.get("userId");
    if (target === userId) return fail(c, 400, "validation", "Use leave to remove yourself");
    const signed = await teamSignature(deps, c);
    if (signed instanceof Response) return signed;
    const out = await inTx(deps, c, async (t) => {
      // Nothing to change: no lock, and no new revision, which would stop the key change of an admin who holds the team's
      // writes (security review 2026-12-25, ninth round).
      await requireAdmin(c, t, userId, teamId);
      const [as] = await t
        .select({ status: teamMembers.status, suspendedAt: teamMembers.suspendedAt })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target)));
      if (as?.status !== "confirmed") throw new Stop(nf(c));
      if ((as.suspendedAt !== null) === on) return true;
      // Giving access back counts their teams: under their user row lock, taken first like accept and create do
      // (user row, then team row), so an accept racing this can't take them past the limit.
      if (!on) {
        // An admin of their team only, before any lock (as in confirm).
        await requireAdminOver(c, t, userId, teamId, target, "confirmed");
        await t.select({ id: users.id }).from(users).where(eq(users.id, target)).for("no key update");
      }
      await lockAsAdmin(c, t, userId, teamId);
      const [m] = await t
        .select({ role: teamMembers.role, status: teamMembers.status, suspendedAt: teamMembers.suspendedAt })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target)));
      if (!m || m.status !== "confirmed") throw new Stop(nf(c));
      if ((m.suspendedAt !== null) === on) return true;
      if (!on) {
        // A suspended membership doesn't count towards the limit (they can't see it to leave it), so it may be full.
        const [n] = await t.select({ n: count() }).from(teamMembers).where(activeMemberships(target));
        if ((n?.n ?? 0) >= S.MAX_TEAMS_PER_USER) throw new Stop(fail(c, 400, "limit", "They are in too many teams already"));
      }
      // The caller is an admin with access, so the team always keeps one.
      await t
        .update(teamMembers)
        .set({ suspendedAt: on ? deps.clock() : null })
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, target), on ? isNull(teamMembers.suspendedAt) : isNotNull(teamMembers.suspendedAt)));
      if (on) await dropInvitesBy(t, teamId, target, deps.clock(), { userId, req: auditReq(c, deps.config.preloginSecret) });
      await auditIn(t, userId, on ? "team_suspended" : "team_restored", auditReq(c, deps.config.preloginSecret), teamId, { targetUserId: target });
      return true;
    });
    if (out instanceof Response) return out;
    return c.body(null, 204);
  };
  app.post("/:id/members/:userId/suspend", roleLimit, suspend(true));
  app.delete("/:id/members/:userId/suspend", roleLimit, suspend(false));

  /** The signed member lists above `since`, oldest first, a page at a time (confirmed members). */
  app.get("/:id/rosters", async (c) => {
    const teamId = uuidParam(c, "id");
    if (!teamId) return nf(c);
    const raw = c.req.query("since");
    const since = raw !== undefined && /^\d{1,9}$/.test(raw) ? Number(raw) : null;
    const userId = c.get("userId");
    // The lists can be big: they take a turn and count like a sync, with a share of their own (security review 2026-12-23).
    const done = await deps.syncGate!.enter(userId);
    if (!done) return syncBusy(c);
    try {
      const out = await db.orm.transaction(
        async (t) => {
          if (!(await teamAccess(t, userId, teamId, clientIp(c)))) return null;
          if (since === null) return "invalid" as const;
          const above = and(eq(teamRosters.teamId, teamId), gt(teamRosters.seq, since));
          const sizes = await t
            .select({ seq: teamRosters.seq, bytes: sql<number>`octet_length(${teamRosters.rosterEnc})::int` })
            .from(teamRosters)
            .where(above)
            .orderBy(teamRosters.seq)
            .limit(ROSTER_PAGE + 1);
          let n = 0;
          let bytes = 0;
          // One at least, whatever its size.
          while (n < Math.min(sizes.length, ROSTER_PAGE) && (n === 0 || bytes + sizes[n]!.bytes <= ROSTER_PAGE_BYTES)) bytes += sizes[n++]!.bytes;
          if (n === 0) return { rosters: [], more: false };
          if (!deps.syncGate!.spend(userId, c.get("sessionId"), `${teamId}:rosters`, bytes)) return "busy" as const;
          const rosters = await t
            .select({ seq: teamRosters.seq, keyVersion: teamRosters.keyVersion, rosterEnc: teamRosters.rosterEnc, by: teamRosters.appendedBy })
            .from(teamRosters)
            .where(and(above, lte(teamRosters.seq, sizes[n - 1]!.seq)))
            .orderBy(teamRosters.seq);
          // Only their own are marked: the app may then have them replaced (RotateTeamRequest.replaceOwnRosters).
          return { rosters: rosters.map(({ by, ...r }) => (by === userId ? { ...r, mine: true } : r)), more: sizes.length > n };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
      if (!out) return nf(c);
      if (out === "invalid") return fail(c, 400, "validation", "Invalid request: since");
      if (out === "busy") return syncBusy(c);
      return c.json(out);
    } finally {
      done();
    }
  });

  /**
   * For an `accepted` member: the admin who fetched their public key to confirm them, with that
   * admin's signing key, so the member can check the safety number against the right person. 404
   * for anyone else, before an admin opened the confirmation, and when that admin is gone or no longer
   * an admin; 409 `no_keys` (to that member only) when that admin has no signing key yet; 426 to an app that doesn't
   * say it can use the list number the admin's code is tied to (`?list=1`): its digits would never match.
   */
  app.get("/:id/confirming-admin", async (c) => {
    const teamId = uuidParam(c, "id");
    if (!teamId) return nf(c);
    const userId = c.get("userId");
    const [me] = await db.orm
      .select({ admin: teamMembers.confirmingAdminId, listSeq: teamMembers.confirmingListSeq })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId), eq(teamMembers.status, "accepted")));
    if (!me?.admin) return nf(c);
    const [a] = await db.orm
      .select({ userId: users.id, email: users.email, signPublicKey: userKeys.signPublicKey })
      .from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .innerJoin(userKeys, eq(userKeys.userId, teamMembers.userId))
      .where(
        and(
          eq(teamMembers.teamId, teamId),
          eq(teamMembers.userId, me.admin),
          eq(teamMembers.role, "admin"),
          activeMember,
        ),
      );
    if (!a) return nf(c);
    if (!a.signPublicKey) return fail(c, 409, "no_keys", "The confirming admin has no signing key yet");
    if (me.listSeq !== null && c.req.query("list") !== "1") return fail(c, 426, "upgrade_required", "This team needs an updated app");
    return c.json({ userId: a.userId, email: a.email, signPublicKey: a.signPublicKey, ...(me.listSeq === null ? {} : { listSeq: me.listSeq }) });
  });

  /**
   * The team's confirmed admins (user id and email), for its confirmed members (404 for anyone else): a member
   * waiting for a check names the admin to check with by email. Only a list: which admin's signing key a device
   * trusts is decided on the device (design §5.4).
   */
  app.get("/:id/admins", async (c) => {
    const teamId = uuidParam(c, "id");
    if (!teamId) return nf(c);
    const userId = c.get("userId");
    const out = await db.orm.transaction(
      async (t) => {
        if (!(await teamAccess(t, userId, teamId, clientIp(c)))) return null;
        return t
          .select({ userId: teamMembers.userId, email: users.email })
          .from(teamMembers)
          .innerJoin(users, eq(users.id, teamMembers.userId))
          .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.role, "admin"), activeMember))
          .orderBy(teamMembers.createdAt, teamMembers.userId);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    if (!out) return nf(c);
    return c.json({ admins: out });
  });

  app.get("/:id/audit", async (c) => {
    const teamId = uuidParam(c, "id");
    if (!teamId) return nf(c);
    const userId = c.get("userId");
    const access = await db.orm.transaction((t) => teamAccess(t, userId, teamId, clientIp(c)));
    if (access?.role !== "admin") return nf(c);
    const before = c.req.query("before");
    if (before !== undefined && !UUID.test(before)) return fail(c, 400, "validation", "Invalid request: before");
    const target = alias(users, "target");
    const rows = await db.orm
      .select({
        id: auditLog.id,
        event: auditLog.event,
        actorEmail: sql<string | null>`coalesce(${users.email}, ${auditLog.actorEmail})`,
        targetEmail: sql<string | null>`coalesce(${target.email}, ${auditLog.targetEmail})`,
        detail: auditLog.detail,
        createdAt: auditLog.createdAt,
      })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.userId))
      .leftJoin(target, eq(target.id, auditLog.targetUserId))
      // Only this team's own events: team create refuses an id a deleted team's log still has.
      .where(
        and(
          eq(auditLog.teamId, teamId),
          // Compared in SQL: created_at is finer than a JS Date. An id of another team's log matches nothing.
          before
            ? sql`(${auditLog.createdAt}, ${auditLog.id}) < (select a.created_at, a.id from ${auditLog} a where a.id = ${before} and a.team_id = ${teamId})`
            : undefined,
        ),
      )
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(AUDIT_PAGE + 1);
    return c.json({
      more: rows.length > AUDIT_PAGE,
      events: rows.slice(0, AUDIT_PAGE).map((r) => ({
        id: r.id,
        event: r.event,
        actorEmail: r.actorEmail,
        targetEmail: r.targetEmail,
        detail: r.detail,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  });
}

/** Invitee-side routes under /api/team-invites: accept or decline an invite addressed to me. */
export function teamInviteRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db } = deps;
  const app = new Hono<AuthEnv>();
  middleware(deps, app, "team invite");
  const nf = (c: Context) => fail(c, 404, "not_found", "Not found");

  app.post("/:id/accept", async (c) => {
    const inviteId = uuidParam(c, "id");
    if (!inviteId) return nf(c);
    const userId = c.get("userId");
    const now = deps.clock();
    try {
      const out = await inTx(deps, c, async (t) => {
        // The user row lock serializes this user's joins and creations, so the per-user limit cannot be raced.
        const [me] = await t
          .select({ email: users.email, verified: users.emailVerifiedAt, deleted: users.deletedAt })
          .from(users)
          .where(eq(users.id, userId))
          .for("no key update");
        if (!me || me.deleted || !me.verified) throw new Stop(nf(c));
        const [inv] = await t
          .select({ teamId: teamInvites.teamId })
          .from(teamInvites)
          .where(
            and(eq(teamInvites.id, inviteId), eq(teamInvites.email, normEmail(me.email)), gt(teamInvites.expiresAt, now)),
          );
        if (!inv) throw new Stop(nf(c));
        // Locks the team: member-count checks and admin changes are serialized behind this.
        if ((await nextTeamRevision(t, inv.teamId)) === null) throw new Stop(nf(c));
        // As in leaving: joining waits until the key change is done.
        await requireNotHeld(t, inv.teamId, holder(c), now);
        const gone = await t
          .delete(teamInvites)
          .where(eq(teamInvites.id, inviteId))
          .returning({ id: teamInvites.id });
        if (gone.length === 0) throw new Stop(nf(c));
        const [keys] = await t.select({ id: userKeys.userId }).from(userKeys).where(eq(userKeys.userId, userId));
        if (!keys) throw new Stop(fail(c, 409, "no_keys", "Account has no keypair yet"));
        const [mine] = await t.select({ n: count() }).from(teamMembers).where(activeMemberships(userId));
        if ((mine?.n ?? 0) >= S.MAX_TEAMS_PER_USER) throw new Stop(fail(c, 400, "limit", "Team limit reached"));
        const [members] = await t.select({ n: count() }).from(teamMembers).where(eq(teamMembers.teamId, inv.teamId));
        if ((members?.n ?? 0) >= S.MAX_TEAM_MEMBERS) throw new Stop(fail(c, 400, "limit", "Team is full"));
        await t.insert(teamMembers).values({ teamId: inv.teamId, userId, role: "member", status: "accepted" });
        await auditIn(t, userId, "team_accepted", auditReq(c, deps.config.preloginSecret), inv.teamId);
        return inv.teamId;
      });
      if (out instanceof Response) return out;
    } catch (e) {
      // Already a member of that team: the invite is just stale.
      if (isUniqueViolation(e)) return nf(c);
      throw e;
    }
    return c.body(null, 204);
  });

  app.delete("/:id", async (c) => {
    const inviteId = uuidParam(c, "id");
    if (!inviteId) return nf(c);
    const [me] = await db.orm.select({ email: users.email }).from(users).where(eq(users.id, c.get("userId")));
    if (!me) return nf(c);
    const out = await inTx(deps, c, async (tx) => {
      const [gone] = await tx
        .delete(teamInvites)
        .where(and(eq(teamInvites.id, inviteId), eq(teamInvites.email, normEmail(me.email))))
        .returning({ teamId: teamInvites.teamId });
      if (!gone) throw new Stop(nf(c));
      await auditIn(tx, c.get("userId"), "team_invite_declined", auditReq(c, deps.config.preloginSecret), gone.teamId);
    });
    return out instanceof Response ? out : c.body(null, 204);
  });

  return app;
}

