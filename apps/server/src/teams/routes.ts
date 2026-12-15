import { syncBusy } from "../security/sync-gate.js";
import { and, asc, count, eq, gt, isNull, sql } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import * as S from "@vault/api-client";
import { totpGate } from "../account/routes.js";
import type { AppDeps } from "../app.js";
import { auditIn, auditReq } from "../audit.js";
import { verifySecret } from "../auth/password.js";
import { requireAuth, type AuthEnv } from "../auth/middleware.js";
import { auditLog, teamInvites, teamKeyLinks, teamMembers, teams, userKeys, users } from "../db/schema.js";
import { isUniqueViolation } from "../db/errors.js";
import { BadBody, fail, parseBody } from "../http.js";
import { guardedByEmail } from "../security/guard.js";
import { nextTeamRevision, type Tx } from "../vault/revision.js";
import { folderDto, itemDto } from "../vault/dto.js";
import { syncQuery, syncSpace } from "../vault/space.js";
import { removedMail } from "../mail/team-mails.js";
import { teamAccess } from "./access.js";
import { DEFAULT_RATE_LIMITS, rateLimit } from "../security/rate-limit.js";
import { purgeTeamTrash } from "../vault/purge.js";
import { Stop, UUID, activeMemberships, mountMemberRoutes, sendMail } from "./members.js";
import { appendRoster } from "./rosters.js";
import { rotateTeamIn, teamRotateBodyLimit } from "./rotate.js";

const MAX_BODY_BYTES = 64 * 1024;
/** `PUT /:id/notes`: room for a notesEnc at its schema maximum. */
const NOTES_BODY_BYTES = S.MAX_NOTES_CHARS + 64 * 1024;
/**
 * Bytes of key change bodies the server may be reading at once, all accounts together (eighth review): each reserves its
 * team's body limit before a byte is read, so neither a few big teams nor many small ones can make it buffer more.
 */
export const ROTATE_BYTES_IN_FLIGHT = 256 * 1024 * 1024;
/** How long a key change body may take to arrive in full (408 after). */
export const ROTATE_READ_MS = 60_000;

type DtoRow = {
  id: string;
  nameEnc: string | null;
  keyVersion: number;
  rotationPending: boolean;
  role: string;
  status: string;
  wrappedTeamKey: string | null;
  notesEnc: string | null;
  rosterEnc: string | null;
  rosterSeq: number | null;
  memberCount: number;
};

/** Columns of one membership row joined with its team; accepted and confirmed members both count. */
const dtoColumns = {
  id: teams.id,
  nameEnc: teams.nameEnc,
  keyVersion: teams.keyVersion,
  rotationPending: teams.rotationPending,
  role: teamMembers.role,
  status: teamMembers.status,
  wrappedTeamKey: teamMembers.wrappedTeamKey,
  notesEnc: teams.notesEnc,
  rosterEnc: teams.rosterEnc,
  rosterSeq: teams.rosterSeq,
  memberCount: sql<number>`(select count(*)::int from ${teamMembers} m where m.team_id = ${teams.id})`,
};

function toDto(r: DtoRow): S.TeamDto {
  const confirmed = r.status === "confirmed";
  const admin = confirmed && r.role === "admin";
  return {
    id: r.id,
    nameEnc: confirmed ? r.nameEnc : null,
    role: r.role === "admin" ? "admin" : "member",
    status: confirmed ? "confirmed" : "accepted",
    // An accepted member learns nothing about the team beyond its id and their own role.
    keyVersion: confirmed ? r.keyVersion : null,
    wrappedTeamKey: confirmed ? r.wrappedTeamKey : null,
    rotationPending: confirmed ? r.rotationPending : null,
    memberCount: confirmed ? r.memberCount : null,
    // The "passwords to change" list is for admins only.
    notesEnc: admin ? r.notesEnc : null,
    rosterEnc: confirmed ? r.rosterEnc : null,
    // Left out for a team with no signed list (the client reads absent as null, and the unsigned
    // shape stays byte-identical for release A) and for an accepted member, like the other team fields.
    ...(confirmed && r.rosterSeq !== null ? { rosterSeq: r.rosterSeq } : {}),
  };
}

/** My teams (memberships of any status), oldest first: `GET /api/teams` and the personal sync. */
export async function myTeams(q: Pick<Tx, "select">, userId: string): Promise<S.TeamDto[]> {
  const rows = await q
    .select(dtoColumns)
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    // Not one they are being removed from: their devices drop it now, not only once the key changed.
    .where(and(eq(teamMembers.userId, userId), isNull(teamMembers.suspendedAt)))
    .orderBy(teams.createdAt);
  return rows.map(toDto);
}

/** The caller's view of one team they belong to (any status); null if they do not. */
async function teamDto(tx: Tx, userId: string, teamId: string): Promise<S.TeamDto | null> {
  const [r] = await tx
    .select(dtoColumns)
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
    .limit(1);
  return r ? toDto(r) : null;
}

export function teamRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db } = deps;
  const app = new Hono<AuthEnv>();
  app.use("*", requireAuth(deps));
  app.onError((e, c) => {
    if (e instanceof BadBody) return fail(c, 400, "validation", e.message);
    console.error("team route error:", e instanceof Error ? e.name : "unknown");
    return c.json({ code: "internal", message: "Internal error" }, 500);
  });

  const notFound = (c: Context) => fail(c, 404, "not_found", "Not found");
  const idParam = (c: Context): string | null => {
    const id = c.req.param("id") ?? "";
    return UUID.test(id) ? id.toLowerCase() : null;
  };

  /** Runs `fn` in a transaction; a thrown Stop rolls back and becomes the response. */
  const inTx = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T | Response> => {
    try {
      return await db.orm.transaction(fn);
    } catch (e) {
      if (e instanceof Stop) return e.res;
      throw e;
    }
  };

  // ---- routes with their own body limit ----
  //
  // These come before the "*" small limit below: Hono runs the matched handlers in registration
  // order and a route's handler ends the chain, so the small limit never sees their bodies. Each
  // first checks (unlocked) that the caller is an admin of the team, before a byte of the body is
  // read: anyone else gets the unknown-team 404 and cannot make the server buffer a large body.
  // The handlers re-check under the team lock.
  const tooLarge = (c: Context) => c.json({ code: "validation", message: "Request body too large" }, 413);
  const adminFirst: MiddlewareHandler<AuthEnv> = async (c, next) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const access = await db.orm.transaction((t) => teamAccess(t, c.get("userId"), teamId));
    if (access?.role !== "admin") return notFound(c);
    await next();
  };
  // A rotation carries the whole team, so its limit follows from what that team stores (teamRotateBodyLimit). Each one
  // reserves that limit from ROTATE_BYTES_IN_FLIGHT before its body is read, so the server never buffers more than that
  // for key changes at once; each account has one at a time and is charged for it first (oneAtATime, rotations run
  // before this), so one account can't take the whole budget nor make slow uploads for free. Each body must arrive
  // within ROTATE_READ_MS; a late one is cut off, and its bytes count until the read has really stopped.
  let bytesNow = 0;
  const rotateLimit: MiddlewareHandler<AuthEnv> = async (c, next) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const maxSize = await db.orm.transaction((t) => teamRotateBodyLimit(t, teamId));
    if (bytesNow + maxSize > ROTATE_BYTES_IN_FLIGHT) {
      c.header("Retry-After", "5");
      return c.json({ code: "rate_limited", message: "The server is busy with other key changes", retryAfter: 5 }, 429);
    }
    bytesNow += maxSize;
    let reading: Promise<unknown> | null = null;
    try {
      return await bodyLimit({ maxSize, onError: tooLarge })(c, async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<"late">((resolve) => {
          timer = setTimeout(() => resolve("late"), ROTATE_READ_MS);
        });
        try {
          // Read here (Hono keeps it for the handler), so a slow sender gives the reservation back.
          reading = c.req.text();
          if ((await Promise.race([reading, late])) === "late") {
            // Stop reading: the connection goes, and with it what it would still have buffered.
            (c.env as { incoming?: { destroy(): void } } | undefined)?.incoming?.destroy();
            c.res = c.json({ code: "timeout", message: "The key change took too long to arrive" }, 408);
            return;
          }
        } finally {
          clearTimeout(timer);
        }
        await next();
      });
    } finally {
      // Given back once the read has ended (or a second after it was cut off, whatever happens to it).
      const read = reading as Promise<unknown> | null;
      if (read) await Promise.race([read.catch(() => undefined), new Promise((r) => setTimeout(r, 1_000))]);
      bytesNow -= maxSize;
    }
  };
  // Notes up to their schema maximum must fit. Limited per account before anything is looked up or read (eighth
  // review): any team creator is its admin, so the admin check alone stops no one.
  const notesLimit = bodyLimit({ maxSize: NOTES_BODY_BYTES, onError: tooLarge });
  const notesChanges = rateLimit({
    key: (c) => (c as Context<AuthEnv>).get("userId"),
    ...DEFAULT_RATE_LIMITS.teamNotes,
    ...deps.rateLimits?.teamNotes,
    now: deps.clock,
  });

  app.put("/:id/notes", notesChanges, adminFirst, notesLimit, async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const b = await parseBody(c, S.PutTeamNotesRequest);
    const userId = c.get("userId");
    const out = await inTx(async (t) => {
      if ((await teamAccess(t, userId, teamId))?.role !== "admin") throw new Stop(notFound(c));
      // The bump serializes with a rotation, which carries the notes too: one of the two gets a 409.
      if ((await nextTeamRevision(t, teamId)) === null) throw new Stop(notFound(c));
      const access = await teamAccess(t, userId, teamId);
      if (access?.role !== "admin") throw new Stop(notFound(c));
      if (b.keyVersion !== access.keyVersion) throw new Stop(fail(c, 409, "conflict", "The team key has changed"));
      await t.update(teams).set({ notesEnc: b.notesEnc }).where(eq(teams.id, teamId));
      await auditIn(t, userId, "team_notes_changed", auditReq(c, deps.config.preloginSecret), teamId);
      return true;
    });
    if (out instanceof Response) return out;
    return c.body(null, 204);
  });

  // A rotation is up to a whole team in memory, and each signed one adds a member list that is kept: limited per
  // account, and one body at a time per account, both before anything is read or looked up (eighth review).
  const rotations = rateLimit({
    key: (c) => (c as Context<AuthEnv>).get("userId"),
    ...DEFAULT_RATE_LIMITS.rotate,
    ...deps.rateLimits?.rotate,
    now: deps.clock,
  });
  const rotatingNow = new Set<string>();
  const oneAtATime: MiddlewareHandler<AuthEnv> = async (c, next) => {
    const userId = c.get("userId");
    if (rotatingNow.has(userId)) {
      c.header("Retry-After", "5");
      return c.json({ code: "rate_limited", message: "Another key change is still running", retryAfter: 5 }, 429);
    }
    rotatingNow.add(userId);
    try {
      await next();
    } finally {
      rotatingNow.delete(userId);
    }
  };

  app.post("/:id/rotate", oneAtATime, rotations, adminFirst, rotateLimit, async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const b = await parseBody(c, S.RotateTeamRequest);
    const userId = c.get("userId");
    // Removing yourself is leaving, which has its own route; refuse before anything changes.
    if ((b.removeUserIds ?? []).some((x) => x.toLowerCase() === userId)) {
      return fail(c, 400, "validation", "Use leave to remove yourself");
    }
    const removed: { email: string; userId: string }[] = [];
    const out = await inTx(async (t) => {
      removed.length = 0;
      const r = await rotateTeamIn(t, userId, teamId, b, deps.clock(), deps.config.requireSignedRosters, removed);
      if (r === "not_found") throw new Stop(notFound(c));
      if (r === "conflict") throw new Stop(fail(c, 409, "conflict", "The team changed; sync and rotate again"));
      if (r === "last_admin") throw new Stop(fail(c, 409, "last_admin", "A team needs at least one admin"));
      if (r === "upgrade_required") throw new Stop(fail(c, 426, "upgrade_required", "This team needs an updated app"));
      if (r === "quota") throw new Stop(fail(c, 400, "validation", "Invalid request: quota exceeded"));
      for (const r of removed) {
        await auditIn(t, userId, "team_removed", auditReq(c, deps.config.preloginSecret), teamId, { targetUserId: r.userId });
      }
      await auditIn(t, userId, "team_rotated", auditReq(c, deps.config.preloginSecret), teamId);
      return teamDto(t, userId, teamId);
    });
    if (out instanceof Response) return out;
    if (!out) return notFound(c);
    for (const r of removed) await sendMail(deps, removedMail(r.email));
    return c.json(out);
  });

  app.use("*", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge }));

  app.post("/", async (c) => {
    const b = await parseBody(c, S.CreateTeamRequest);
    const userId = c.get("userId");
    let out: S.TeamDto | null | Response;
    try {
      out = await inTx(async (t) => {
        // Locking the user row serializes their team creations, so the membership limit cannot be raced.
        const locked = await t.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("no key update");
        if (locked.length === 0) throw new Stop(fail(c, 401, "unauthorized", "Authentication required"));
        const [keys] = await t.select({ id: userKeys.userId }).from(userKeys).where(eq(userKeys.userId, userId));
        if (!keys) throw new Stop(fail(c, 409, "no_keys", "Account has no keypair yet"));
        const [n] = await t.select({ n: count() }).from(teamMembers).where(activeMemberships(userId));
        if ((n?.n ?? 0) >= S.MAX_TEAMS_PER_USER) throw new Stop(fail(c, 400, "limit", "Team limit reached"));
        // A deleted team's audit rows outlive it (no foreign key): an id they still name is taken, or its new admin
        // would read the old team's log.
        const [used] = await t.select({ id: auditLog.id }).from(auditLog).where(eq(auditLog.teamId, b.id)).limit(1);
        if (used) throw new Stop(fail(c, 409, "conflict", "Team id already exists"));
        // Never refused for being unsigned, even with signing required (R40a): a team made without a list has no
        // signed list yet, like any team before an admin signs one, so there is nothing to downgrade.
        await t.insert(teams).values({ id: b.id, nameEnc: b.nameEnc, rosterEnc: b.rosterEnc });
        if (b.rosterSeq !== undefined) await appendRoster(t, b.id, b.rosterSeq, 1, b.rosterEnc, userId);
        await t.insert(teamMembers).values({
          teamId: b.id,
          userId,
          role: "admin",
          status: "confirmed",
          wrappedTeamKey: b.wrappedTeamKey,
          keyVersion: 1,
          confirmedAt: deps.clock(),
        });
        // In the same transaction: the team's log never misses how it began.
        await auditIn(t, userId, "team_created", auditReq(c, deps.config.preloginSecret), b.id);
        return teamDto(t, userId, b.id);
      });
    } catch (e) {
      if (isUniqueViolation(e)) return fail(c, 409, "conflict", "Team id already exists");
      throw e;
    }
    if (out instanceof Response) return out;
    return c.json(out, 201);
  });

  app.get("/", async (c) => {
    const userId = c.get("userId");
    const mine = await myTeams(db.orm, userId);
    const [me] = await db.orm.select({ email: users.email }).from(users).where(eq(users.id, userId));
    const invites = me
      ? await db.orm
          .select({
            id: teamInvites.id,
            teamId: teamInvites.teamId,
            inviterEmail: users.email,
            expiresAt: teamInvites.expiresAt,
          })
          .from(teamInvites)
          .leftJoin(users, eq(users.id, teamInvites.invitedBy))
          .where(and(eq(teamInvites.email, me.email.trim().toLowerCase()), gt(teamInvites.expiresAt, deps.clock())))
      : [];
    return c.json({
      teams: mine,
      invites: invites.map((i) => ({ ...i, expiresAt: i.expiresAt.toISOString() })),
    });
  });

  /**
   * Deletes the team's trashed items and folders for good (admin). They count towards the team's limits, so without
   * this a member who fills the trash keeps anyone from adding anything until the purge, 30 days later.
   */
  app.post("/:id/empty-trash", async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const userId = c.get("userId");
    const out = await inTx(async (t) => {
      if ((await teamAccess(t, userId, teamId))?.role !== "admin") throw new Stop(notFound(c));
      const revision = await nextTeamRevision(t, teamId);
      if (revision === null) throw new Stop(notFound(c));
      if ((await teamAccess(t, userId, teamId))?.role !== "admin") throw new Stop(notFound(c));
      const removed = await purgeTeamTrash(t, teamId);
      // Every member's next sync is a full one, so the trash goes from their devices too.
      if (removed > 0) await t.update(teams).set({ purgedRevision: revision }).where(eq(teams.id, teamId));
      await auditIn(t, userId, "team_trash_emptied", auditReq(c, deps.config.preloginSecret), teamId, { detail: String(removed) });
      return removed;
    });
    if (out instanceof Response) return out;
    return c.json({ removed: out });
  });

  /** One team's rows, with the personal sync's delta and reset rules on the team's own cursor. */
  app.get("/:id/sync", async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const q = syncQuery((n) => c.req.query(n));
    if (typeof q === "string") return fail(c, 400, "validation", `Invalid request: ${q}`);
    const userId = c.get("userId");
    const full = !q.since;
    const done = await deps.syncGate!.enter(userId, full);
    if (!done) return syncBusy(c);
    try {
      const out = await db.orm.transaction(
        async (tx) => {
          const access = await teamAccess(tx, userId, teamId);
          if (!access) return null;
          const [t] = await tx
            .select({ revision: teams.revision, purged: teams.purgedRevision, epoch: teams.syncEpoch })
            .from(teams)
            .where(eq(teams.id, teamId));
          if (!t) return null;
          const d = await syncSpace(tx, { kind: "team", teamId, keyVersion: access.keyVersion }, t, q.since, q.epoch);
          return { revision: t.revision, epoch: t.epoch, reset: d.reset, folders: d.folders.map(folderDto), items: d.items.map(itemDto) };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
      if (!out) return notFound(c);
      if ((full || out.reset) && !deps.syncGate!.countFull(userId)) return syncBusy(c);
      return c.json(out);
    } finally {
      done();
    }
  });

  /** The key chain above `since` (default 0: all of it), for a member checking a newly sealed key. */
  app.get("/:id/key-links", async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const raw = c.req.query("since");
    const since = raw === undefined ? 0 : /^\d{1,9}$/.test(raw) ? Number(raw) : null;
    const userId = c.get("userId");
    // Access first, so an outsider gets the unknown-team 404 whatever the query.
    const out = await db.orm.transaction(
      async (tx) => {
        if (!(await teamAccess(tx, userId, teamId))) return null;
        if (since === null) return "invalid" as const;
        return tx
          .select({ keyVersion: teamKeyLinks.keyVersion, linkEnc: teamKeyLinks.linkEnc })
          .from(teamKeyLinks)
          .where(and(eq(teamKeyLinks.teamId, teamId), gt(teamKeyLinks.keyVersion, since)))
          .orderBy(asc(teamKeyLinks.keyVersion));
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    if (!out) return notFound(c);
    if (out === "invalid") return fail(c, 400, "validation", "Invalid request: since");
    return c.json({ links: out });
  });

  app.patch("/:id", async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const b = await parseBody(c, S.RenameTeamRequest);
    const userId = c.get("userId");
    const out = await inTx(async (t) => {
      // Admin-only; a member or an outsider is answered exactly like a missing team.
      const access = await teamAccess(t, userId, teamId);
      if (access?.role !== "admin") throw new Stop(notFound(c));
      if ((await nextTeamRevision(t, teamId)) === null) throw new Stop(notFound(c));
      // Re-read under the team row lock taken by the bump: a concurrent rotation may have changed it.
      // The role too: a demotion that committed while this waited wins.
      const cur = await teamAccess(t, userId, teamId);
      if (cur?.role !== "admin") throw new Stop(notFound(c));
      if (b.keyVersion !== cur.keyVersion) throw new Stop(fail(c, 409, "conflict", "The team key has changed"));
      await t.update(teams).set({ nameEnc: b.nameEnc }).where(eq(teams.id, teamId));
      await auditIn(t, userId, "team_renamed", auditReq(c, deps.config.preloginSecret), teamId);
      return teamDto(t, userId, teamId);
    });
    if (out instanceof Response) return out;
    if (!out) return notFound(c);
    return c.json(out);
  });

  app.delete("/:id", async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const { authKey, totpCode } = await parseBody(c, S.DeleteTeamRequest);
    const userId = c.get("userId");
    const access = await db.orm.transaction((t) => teamAccess(t, userId, teamId));
    if (access?.role !== "admin") return notFound(c);
    const [u] = await db.orm.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!u || u.deletedAt) return fail(c, 401, "unauthorized", "Authentication required");
    return guardedByEmail(deps, c, u.email, u.id, async () => {
      if (!(await verifySecret(u.authHash, authKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      const gate = await totpGate(deps, c, u, totpCode);
      if (gate) return gate;
      // Audited in the same transaction, so a failed delete leaves no row (audit_log.team_id has no FK).
      // The admin role is checked again under the team row lock: a demotion or removal that
      // committed while the password was checked wins, and the answer is the unknown-team 404.
      const deleted = await db.orm.transaction(async (t) => {
        const locked = await t.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for("update");
        if (locked.length === 0 || (await teamAccess(t, userId, teamId))?.role !== "admin") return false;
        await auditIn(t, userId, "team_deleted", auditReq(c, deps.config.preloginSecret), teamId);
        await t.delete(teams).where(eq(teams.id, teamId));
        return true;
      });
      return { res: deleted ? c.body(null, 204) : notFound(c), failed: false };
    });
  });

  mountMemberRoutes(app, deps);

  return app;
}
