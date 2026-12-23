import { syncBusy, type SyncGate } from "../security/sync-gate.js";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { and, asc, count, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import * as S from "@vault/api-client";
import { ACCOUNT_CHANGED, AccountChanged, lockUnchanged } from "../account/account-key.js";
import { accountTotpGate } from "../account/routes.js";
import type { AppDeps } from "../app.js";
import { auditIn, auditReq, listDetail } from "../audit.js";
import { verifySecret } from "../auth/password.js";
import { requireAuth, type AuthEnv } from "../auth/middleware.js";
import { auditLog, teamInvites, teamKeyLinks, teamMembers, teams, userKeys, users } from "../db/schema.js";
import { isUniqueViolation } from "../db/errors.js";
import { BadBody, fail, ipRestrictedResponse, parseBody } from "../http.js";
import { guardedByEmail, SIGNED_IN } from "../security/guard.js";
import { nextTeamRevision, type Tx } from "../vault/revision.js";
import { folderDto, itemDto } from "../vault/dto.js";
import { syncBase, syncCost, syncQuery, syncSpace, type Space } from "../vault/space.js";
import { removedMail } from "../mail/team-mails.js";
import { IpRestricted, blockedByIp, teamAccess } from "./access.js";
import { hostLookup, ipAllowed, MAX_COMMENT, MAX_HOST_ENTRIES, parseEntry, type Entry } from "./ip-allowlist.js";
import { DEFAULT_RATE_LIMITS, accountRateLimit, ipNetwork, rateLimit } from "../security/rate-limit.js";
import { clientIp } from "../audit.js";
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
/**
 * Key change bodies of at most ROTATE_SMALL_BYTES (most teams) also have their own budget, so big uploads can't
 * hold up a small team's key change (ninth review).
 */
export const ROTATE_SMALL_BYTES = 8 * 1024 * 1024;
export const ROTATE_SMALL_BYTES_IN_FLIGHT = 64 * 1024 * 1024;
/** Key change uploads at once from one network (an IPv4 address or an IPv6 /48), all accounts together. */
export const ROTATES_PER_NETWORK = 2;
/** How long a key change body may take to arrive in full (408 after), at most: see rotateReadMs. */
export const ROTATE_READ_MS = 60_000;
/** The slowest upload a key change may be, beyond ROTATE_GRACE_MS. */
export const ROTATE_BYTES_PER_SECOND = 64 * 1024;
/**
 * A key change body must keep pace (ninth review): after ROTATE_GRACE_MS, at least its share of the bytes it reserved
 * for the time gone by, as if it arrived evenly within rotateReadMs. A slow trickle holding a big reservation is cut
 * off early.
 */
export const ROTATE_GRACE_MS = 5_000;
/**
 * How long a body of `reserved` bytes may take: a small one gets less. Else a tiny one that never sends its last byte
 * keeps pace for a minute, and two of them hold every key change from their network (security review 2026-12-23).
 */
const rotateReadMs = (reserved: number): number => Math.min(ROTATE_READ_MS, ROTATE_GRACE_MS + (reserved / ROTATE_BYTES_PER_SECOND) * 1000);

/**
 * Reads a key change body, keeping it to its pace (ninth review): "late" when it hasn't arrived after rotateReadMs,
 * or after ROTATE_GRACE_MS has fewer bytes than its even share of `reserved` for the time gone by; "large" when it has
 * more than `reserved`. Not Hono's bodyLimit: that reads a body without a stated length to its end before anything here
 * runs, at whatever pace it comes (security review 2026-12-23). Errors of the stream are thrown.
 */
async function paced(c: Context, reserved: number): Promise<{ text: string } | "late" | "large"> {
  const body = c.req.raw.body;
  if (!body) return { text: "" };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  const start = Date.now();
  const readMs = rotateReadMs(reserved);
  const behind = () => {
    const gone = Date.now() - start;
    if (gone >= readMs) return true;
    if (gone < ROTATE_GRACE_MS) return false;
    return got < (reserved * (gone - ROTATE_GRACE_MS)) / (readMs - ROTATE_GRACE_MS);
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
  ipAllowlist: string[];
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
  ipAllowlist: teams.ipAllowlist,
  memberCount: sql<number>`(select count(*)::int from ${teamMembers} m where m.team_id = ${teams.id})`,
};

/**
 * One membership as the caller sees it from `ip`. Outside the team's allowlist a confirmed member gets no sealed team
 * key, no admin notes and `ipRestricted: true`; the rest stays (it is ciphertext under that key, and a missing key
 * version would look like a rollback to the client).
 */
async function toDto(r: DtoRow, ip: string | undefined): Promise<S.TeamDto> {
  const confirmed = r.status === "confirmed";
  const admin = confirmed && r.role === "admin";
  const blocked = confirmed && !(await ipAllowed(r.ipAllowlist, ip));
  return {
    id: r.id,
    nameEnc: confirmed ? r.nameEnc : null,
    role: r.role === "admin" ? "admin" : "member",
    status: confirmed ? "confirmed" : "accepted",
    // An accepted member learns nothing about the team beyond its id and their own role.
    keyVersion: confirmed ? r.keyVersion : null,
    wrappedTeamKey: confirmed && !blocked ? r.wrappedTeamKey : null,
    rotationPending: confirmed ? r.rotationPending : null,
    memberCount: confirmed ? r.memberCount : null,
    // The "passwords to change" list is for admins only, and not outside the allowlist: no device there may use the
    // team, and unlike the name and member list nothing breaks without it (the client reads null as no notes).
    notesEnc: admin && !blocked ? r.notesEnc : null,
    rosterEnc: confirmed ? r.rosterEnc : null,
    // Left out for a team with no signed list (the client reads absent as null, and the unsigned
    // shape stays byte-identical for release A) and for an accepted member, like the other team fields.
    ...(confirmed && r.rosterSeq !== null ? { rosterSeq: r.rosterSeq } : {}),
    ...(blocked ? { ipRestricted: true } : {}),
  };
}

/** The team list's own share of the sync limits (SyncGate.spend), apart from the personal vault's and each team's. */
const TEAM_LIST = "teams";

/**
 * Charges `userId` for their team list, before it is built: with every team's admin notes and signed member list it can
 * run to 30 MB, and was the one large answer nothing limited (security review 2026-12-23). Null when it has to wait.
 * Each team's notes, which its other admins write, have a share of their own: over it only those stay out (the ids
 * returned), so nobody can stop the personal sync of someone who shares a team with them.
 */
export async function spendTeamList(q: Pick<Tx, "select">, gate: SyncGate, userId: string): Promise<ReadonlySet<string> | null> {
  const chars = (col: AnyPgColumn) => sql`coalesce(octet_length(${col}), 0)`;
  const rows = await q
    .select({
      id: teams.id,
      n: sql<string>`512 + ${chars(teams.nameEnc)} + ${chars(teamMembers.wrappedTeamKey)} + ${chars(teams.rosterEnc)}`,
      notes: sql<string>`case when ${teamMembers.role} = 'admin' and ${teamMembers.status} = 'confirmed' then ${chars(teams.notesEnc)} else 0 end`,
    })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teamMembers.userId, userId), isNull(teamMembers.suspendedAt)));
  if (!gate.spend(userId, TEAM_LIST, rows.reduce((n, r) => n + Number(r.n), 0))) return null;
  return new Set(rows.filter((r) => Number(r.notes) > 0 && !gate.spend(userId, `notes:${r.id}`, Number(r.notes))).map((r) => r.id));
}

/**
 * My teams (memberships of any status), oldest first: `GET /api/teams` and the personal sync. Without the notes of the
 * teams in `notesOut` (spendTeamList).
 */
export async function myTeams(q: Pick<Tx, "select">, userId: string, ip: string | undefined, notesOut: ReadonlySet<string>): Promise<S.TeamDto[]> {
  const notesEnc = sql<string | null>`case when ${inArray(teams.id, [...notesOut])} then null else ${teams.notesEnc} end`;
  const rows = await q
    .select(notesOut.size > 0 ? { ...dtoColumns, notesEnc } : dtoColumns)
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    // Not one they are being removed from: their devices drop it now, not only once the key changed.
    .where(and(eq(teamMembers.userId, userId), isNull(teamMembers.suspendedAt)))
    .orderBy(teams.createdAt);
  return Promise.all(rows.map(async (r) => ({ ...(await toDto(r, ip)), ...(notesOut.has(r.id) ? { notesLeftOut: true } : {}) })));
}

/** The caller's view of one team they belong to (any status); null if they do not. */
async function teamDto(tx: Tx, userId: string, teamId: string, ip: string | undefined): Promise<S.TeamDto | null> {
  const [r] = await tx
    .select(dtoColumns)
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
    .limit(1);
  return r ? toDto(r, ip) : null;
}

export function teamRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db } = deps;
  const app = new Hono<AuthEnv>();
  app.use("*", requireAuth(deps));
  app.onError((e, c) => {
    if (e instanceof BadBody) return fail(c, 400, "validation", e.message);
    if (e instanceof IpRestricted) return ipRestrictedResponse(c);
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
    const access = await db.orm.transaction((t) => teamAccess(t, c.get("userId"), teamId, clientIp(c)));
    if (access?.role !== "admin") return notFound(c);
    await next();
  };
  // A rotation carries the whole team, so its limit follows from what that team stores (teamRotateBodyLimit). Each one
  // reserves that limit from ROTATE_BYTES_IN_FLIGHT before its body is read, so the server never buffers more than that
  // for key changes at once; each account has one at a time and is charged for it first (oneAtATime, rotations run
  // before this), so one account can't take the whole budget nor make slow uploads for free. Each body must arrive
  // within ROTATE_READ_MS; a late one is cut off, and its bytes count until the read has really stopped.
  // The reservation is what the request says it sends (Content-Length, never above the team's limit), so a small key
  // change of a big team takes little; small ones have a lane of their own; one network runs ROTATES_PER_NETWORK at
  // once; and a body that falls behind its pace is cut off (ninth review). A "busy" answer isn't counted against the
  // account's key changes an hour (`busy`, the rotations limit's refund).
  let bytesNow = 0;
  let smallNow = 0;
  const networksNow = new Map<string, number>();
  const busy = new WeakSet<Context>();
  const busyAnswer = (c: Context) => {
    busy.add(c);
    c.header("Retry-After", "5");
    return c.json({ code: "rate_limited", message: "The server is busy with other key changes", retryAfter: 5 }, 429);
  };
  const rotateLimit: MiddlewareHandler<AuthEnv> = async (c, next) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const teamMax = await db.orm.transaction((t) => teamRotateBodyLimit(t, teamId));
    const declared = Number(c.req.header("content-length"));
    const maxSize = Number.isSafeInteger(declared) && declared >= 0 ? Math.min(declared, teamMax) : teamMax;
    if (Number.isSafeInteger(declared) && declared > teamMax) return tooLarge(c);
    const net = ipNetwork(clientIp(c));
    const small = maxSize <= ROTATE_SMALL_BYTES;
    if (
      (networksNow.get(net) ?? 0) >= ROTATES_PER_NETWORK ||
      (small ? smallNow + maxSize > ROTATE_SMALL_BYTES_IN_FLIGHT && bytesNow + maxSize > ROTATE_BYTES_IN_FLIGHT : bytesNow + maxSize > ROTATE_BYTES_IN_FLIGHT)
    ) {
      return busyAnswer(c);
    }
    // A small one takes its own lane while that has room, else the shared one.
    const lane = small && smallNow + maxSize <= ROTATE_SMALL_BYTES_IN_FLIGHT ? "small" : "shared";
    if (lane === "small") smallNow += maxSize;
    else bytesNow += maxSize;
    networksNow.set(net, (networksNow.get(net) ?? 0) + 1);
    let reading: Promise<unknown> | null = null;
    try {
      const read = paced(c, maxSize);
      reading = read;
      const got = await read;
      if (got === "large") return tooLarge(c);
      if (got === "late") {
        // Stop reading: the connection goes, and with it what it would still have buffered.
        (c.env as { incoming?: { destroy(): void } } | undefined)?.incoming?.destroy();
        return c.json({ code: "timeout", message: "The key change took too long to arrive" }, 408);
      }
      // Kept for the handler (Hono reads the body once).
      (c.req as unknown as { bodyCache: Record<string, unknown> }).bodyCache.text = Promise.resolve(got.text);
      return await next();
    } finally {
      // Given back once the read has ended (or a second after it was cut off, whatever happens to it).
      const read = reading as Promise<unknown> | null;
      if (read) await Promise.race([read.catch(() => undefined), new Promise((r) => setTimeout(r, 1_000))]);
      if (lane === "small") smallNow -= maxSize;
      else bytesNow -= maxSize;
      const left = (networksNow.get(net) ?? 1) - 1;
      if (left > 0) networksNow.set(net, left);
      else networksNow.delete(net);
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
    refund: blockedByIp,
  });

  app.put("/:id/notes", notesChanges, adminFirst, notesLimit, async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const b = await parseBody(c, S.PutTeamNotesRequest);
    const userId = c.get("userId");
    const out = await inTx(async (t) => {
      if ((await teamAccess(t, userId, teamId, clientIp(c)))?.role !== "admin") throw new Stop(notFound(c));
      // The bump serializes with a rotation, which carries the notes too: one of the two gets a 409.
      if ((await nextTeamRevision(t, teamId)) === null) throw new Stop(notFound(c));
      const access = await teamAccess(t, userId, teamId, clientIp(c));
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
    refund: (c) => busy.has(c) || blockedByIp(c),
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
      const r = await rotateTeamIn(t, userId, teamId, auditReq(c, deps.config.preloginSecret), b, deps.clock(), deps.config.requireSignedRosters, removed);
      if (r === "not_found") throw new Stop(notFound(c));
      if (r === "conflict") throw new Stop(fail(c, 409, "conflict", "The team changed; sync and rotate again"));
      if (r === "last_admin") throw new Stop(fail(c, 409, "last_admin", "A team needs at least one admin"));
      if (r === "upgrade_required") throw new Stop(fail(c, 426, "upgrade_required", "This team needs an updated app"));
      if (r === "quota") throw new Stop(fail(c, 400, "validation", "Invalid request: quota exceeded"));
      for (const r of removed) {
        await auditIn(t, userId, "team_removed", auditReq(c, deps.config.preloginSecret), teamId, { targetUserId: r.userId });
      }
      await auditIn(t, userId, "team_rotated", auditReq(c, deps.config.preloginSecret), teamId);
      return teamDto(t, userId, teamId, clientIp(c));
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
        return teamDto(t, userId, b.id, clientIp(c));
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
    const done = await deps.syncGate!.enter(userId);
    if (!done) return syncBusy(c);
    try {
      const notesOut = await spendTeamList(db.orm, deps.syncGate!, userId);
      if (!notesOut) return syncBusy(c);
      const mine = await myTeams(db.orm, userId, clientIp(c), notesOut);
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
    } finally {
      done();
    }
  });

  /**
   * Deletes the team's trashed items and folders for good (admin). They count towards the team's limits, so without
   * this a member who fills the trash keeps anyone from adding anything until the purge, 30 days later.
   */
  // Per account, before anything is looked up (ninth review): each one makes every member's next sync a reset.
  const emptyTrashes = rateLimit({
    key: (c) => (c as Context<AuthEnv>).get("userId"),
    ...DEFAULT_RATE_LIMITS.teamEmptyTrash,
    ...deps.rateLimits?.teamEmptyTrash,
    now: deps.clock,
    refund: blockedByIp,
  });

  app.post("/:id/empty-trash", emptyTrashes, async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const userId = c.get("userId");
    const out = await inTx(async (t) => {
      if ((await teamAccess(t, userId, teamId, clientIp(c)))?.role !== "admin") throw new Stop(notFound(c));
      const revision = await nextTeamRevision(t, teamId);
      if (revision === null) throw new Stop(notFound(c));
      if ((await teamAccess(t, userId, teamId, clientIp(c)))?.role !== "admin") throw new Stop(notFound(c));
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
    const done = await deps.syncGate!.enter(userId);
    if (!done) return syncBusy(c);
    try {
      const out = await db.orm.transaction(
        async (tx) => {
          const access = await teamAccess(tx, userId, teamId, clientIp(c));
          if (!access) return null;
          const [t] = await tx
            .select({ revision: teams.revision, purged: teams.purgedRevision, epoch: teams.syncEpoch })
            .from(teams)
            .where(eq(teams.id, teamId));
          if (!t) return null;
          const space: Space = { kind: "team", teamId, keyVersion: access.keyVersion };
          // Charged to this team's budget for this member, before the answer is built (ninth review).
          if (!deps.syncGate!.spend(userId, teamId, await syncCost(tx, space, syncBase(t, q.since, q.epoch)))) return "busy" as const;
          const d = await syncSpace(tx, space, t, q.since, q.epoch);
          return { revision: t.revision, epoch: t.epoch, reset: d.reset, folders: d.folders.map(folderDto), items: d.items.map(itemDto) };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
      if (!out) return notFound(c);
      if (out === "busy") return syncBusy(c);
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
        if (!(await teamAccess(tx, userId, teamId, clientIp(c)))) return null;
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

  // Each rename makes every member's devices sync and adds a log row that stays: limited per account (tenth review).
  const renames = rateLimit({
    key: (c) => (c as Context<AuthEnv>).get("userId"),
    ...DEFAULT_RATE_LIMITS.teamChange,
    ...deps.rateLimits?.teamChange,
    now: deps.clock,
    refund: blockedByIp,
  });
  app.patch("/:id", renames, async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const b = await parseBody(c, S.RenameTeamRequest);
    const userId = c.get("userId");
    const out = await inTx(async (t) => {
      // Admin-only; a member or an outsider is answered exactly like a missing team.
      const access = await teamAccess(t, userId, teamId, clientIp(c));
      if (access?.role !== "admin") throw new Stop(notFound(c));
      if ((await nextTeamRevision(t, teamId)) === null) throw new Stop(notFound(c));
      // Re-read under the team row lock taken by the bump: a concurrent rotation may have changed it.
      // The role too: a demotion that committed while this waited wins.
      const cur = await teamAccess(t, userId, teamId, clientIp(c));
      if (cur?.role !== "admin") throw new Stop(notFound(c));
      if (b.keyVersion !== cur.keyVersion) throw new Stop(fail(c, 409, "conflict", "The team key has changed"));
      await t.update(teams).set({ nameEnc: b.nameEnc }).where(eq(teams.id, teamId));
      await auditIn(t, userId, "team_renamed", auditReq(c, deps.config.preloginSecret), teamId);
      return teamDto(t, userId, teamId, clientIp(c));
    });
    if (out instanceof Response) return out;
    if (!out) return notFound(c);
    return c.json(out);
  });

  // ---- IP allowlist (admins; admins are held to it too) ----

  app.get("/:id/ip-allowlist", async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const ip = clientIp(c);
    const out = await db.orm.transaction(async (t) => {
      if ((await teamAccess(t, c.get("userId"), teamId, ip))?.role !== "admin") return null;
      const [r] = await t.select({ list: teams.ipAllowlist }).from(teams).where(eq(teams.id, teamId)).limit(1);
      return r?.list ?? null;
    });
    if (!out) return notFound(c);
    return c.json({ entries: out, yourIp: ip ?? null });
  });

  app.put("/:id/ip-allowlist", renames, async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const b = await parseBody(c, S.SetTeamIpAllowlistRequest);
    const ip = clientIp(c);
    const userId = c.get("userId");
    // Before any host name is looked up: only this team's admins may have the server ask DNS.
    const current = await db.orm.transaction(async (t) => {
      if ((await teamAccess(t, userId, teamId, ip))?.role !== "admin") return null;
      const [r] = await t.select({ list: teams.ipAllowlist }).from(teams).where(eq(teams.id, teamId)).limit(1);
      return r?.list ?? null;
    });
    if (!current) return notFound(c);
    const parsed: Entry[] = [];
    for (const raw of b.entries) {
      const e = parseEntry(raw);
      if (!e) return fail(c, 400, "validation", `Not an IP address, range or host name: ${raw.trim().slice(0, 64)}`);
      if (e.comment.length > MAX_COMMENT) return fail(c, 400, "validation", `The comment behind ${e.value} is longer than ${MAX_COMMENT} characters`);
      if (!parsed.some((p) => p.value === e.value)) parsed.push(e);
    }
    const hosts = parsed.filter((e) => e.host).map((e) => e.value);
    if (hosts.length > MAX_HOST_ENTRIES) return fail(c, 400, "validation", `The list can hold at most ${MAX_HOST_ENTRIES} host names`);
    const valueOf = (stored: string) => parseEntry(stored)?.value ?? stored;
    const before = current.map(valueOf);
    // A typo shows now. A name saved earlier may stay while DNS has no address for it: it lets nobody in.
    // Outside a transaction, so every name is waited for.
    const fresh = hosts.filter((h) => !before.includes(h));
    const [v4, v6] = await Promise.all(([4, 6] as const).map((f) => hostLookup.all(fresh, f, { again: true, who: null })));
    const missing = fresh.find((_, i) => v4![i]!.size === 0 && v6![i]!.size === 0);
    if (missing) return fail(c, 400, "validation", `No IP address found for ${missing}. Check the name, or try again in a moment.`);
    const entries = parsed.map((e) => e.text);
    // An admin can't shut themselves (and so, often, every admin) out by mistake.
    if (!(await ipAllowed(entries, ip, true))) {
      return fail(c, 400, "would_lock_out", `The list must include the network you are on now (${ip ?? "unknown"})`);
    }
    const out = await inTx(async (t) => {
      // Under the team row lock, so a concurrent demotion or removal that commits first wins.
      const [locked] = await t
        .select({ list: teams.ipAllowlist })
        .from(teams)
        .where(eq(teams.id, teamId))
        .for("update");
      if (!locked || (await teamAccess(t, userId, teamId, ip))?.role !== "admin") throw new Stop(notFound(c));
      // Saved over a list the caller never saw (another admin was first): they reload and decide again.
      if (b.previous && JSON.stringify(b.previous) !== JSON.stringify(locked.list)) {
        throw new Stop(fail(c, 409, "conflict", "Another admin changed the allowed networks meanwhile. Check the list as it is now and save again."));
      }
      await t.update(teams).set({ ipAllowlist: entries }).where(eq(teams.id, teamId));
      // What changed, not the whole list: a long list would be cut, and a network added at its end and removed
      // again later would never show (security review 2026-12-21, finding 9).
      // Without the comments: free text there could pass for another change.
      const was = locked.list.map(valueOf);
      const now = parsed.map((e) => e.value);
      const added = now.filter((e) => !was.includes(e));
      const removed = was.filter((e) => !now.includes(e));
      const same = JSON.stringify(entries) === JSON.stringify(locked.list) ? "No change" : "Comments changed";
      const head = entries.length === 0 ? [{ label: "Any network", items: [] }] : added.length > 0 ? [{ label: "Added", items: added }] : [];
      const parts = [...head, ...(removed.length > 0 ? [{ label: head.length > 0 ? "removed" : "Removed", items: removed }] : [])];
      await auditIn(t, userId, "team_ip_allowlist_changed", auditReq(c, deps.config.preloginSecret), teamId, {
        detail: parts.length > 0 ? listDetail(parts) : same,
      });
      return true;
    });
    if (out instanceof Response) return out;
    return c.json({ entries, yourIp: ip ?? null });
  });

  app.delete("/:id", accountRateLimit("team-delete", deps), async (c) => {
    const teamId = idParam(c);
    if (!teamId) return notFound(c);
    const { authKey, totpCode } = await parseBody(c, S.DeleteTeamRequest);
    const userId = c.get("userId");
    const access = await db.orm.transaction((t) => teamAccess(t, userId, teamId, clientIp(c)));
    if (access?.role !== "admin") return notFound(c);
    const [u] = await db.orm.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!u || u.deletedAt) return fail(c, 401, "unauthorized", "Authentication required");
    return guardedByEmail(deps, c, u.email, u.id, async () => {
      if (!(await verifySecret(u.authHash, authKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      const gate = await accountTotpGate(deps, c, u, u.email, totpCode, "account");
      if (gate) return gate;
      // Audited in the same transaction, so a failed delete leaves no row (audit_log.team_id has no FK).
      // The admin role is checked again under the team row lock: a demotion or removal that
      // committed while the password was checked wins, and the answer is the unknown-team 404.
      // And only while the account is as the password was checked against, the calling session included: one changed
      // meanwhile (a thief shut out) wins too (security review 2026-12-23).
      const deleted = await db.orm.transaction(async (t) => {
        await lockUnchanged(t, u, c.get("sessionId"));
        const locked = await t.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for("update");
        if (locked.length === 0 || (await teamAccess(t, userId, teamId, clientIp(c)))?.role !== "admin") return false;
        await auditIn(t, userId, "team_deleted", auditReq(c, deps.config.preloginSecret), teamId);
        await t.delete(teams).where(eq(teams.id, teamId));
        return true;
      }).catch((e: unknown) => {
        if (e instanceof AccountChanged) return "changed" as const;
        throw e;
      });
      if (deleted === "changed") return { res: fail(c, 409, "conflict", ACCOUNT_CHANGED), failed: false };
      return { res: deleted ? c.body(null, 204) : notFound(c), failed: false };
    }, SIGNED_IN);
  });

  mountMemberRoutes(app, deps);

  return app;
}
