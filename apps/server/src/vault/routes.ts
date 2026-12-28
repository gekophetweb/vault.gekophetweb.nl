import { MY_VAULT, inWriteTurn, pausedWrites, syncBusy, tooManyWrites } from "../security/sync-gate.js";
import { trimMoves, wasPurged } from "./purge.js";
import { and, count, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { z } from "zod";
import * as S from "@vault/api-client";
import type { AppDeps } from "../app.js";
import { auditIn, auditReq, clientIp } from "../audit.js";
import { SignedOut, requireAuth, signedInTx, stillSignedIn, type AuthEnv } from "../auth/middleware.js";
import { folders, items, spaceMoves, userKeys, users } from "../db/schema.js";
import { isUniqueViolation } from "../db/errors.js";
import { DEFAULT_RATE_LIMITS, rateLimit } from "../security/rate-limit.js";
import { accountKeyRefusal } from "../account/account-key.js";
import { BadBody, fail, ipRestrictedResponse, parseBody } from "../http.js";
import { IpRestricted, blockedByIp, teamAccess } from "../teams/access.js";
import { heldAnswer, heldFor } from "../teams/hold.js";
import { countedSize, reserve } from "./size.js";
import { lookUpTeams, myTeams, spendTeamList } from "../teams/routes.js";
import { teamSignature } from "../teams/signed-change.js";
import { folderDto, itemDto, type FolderRow, type ItemRow } from "./dto.js";
import type { Tx } from "./revision.js";
import {
  foldersOf,
  itemsOf,
  liveFolder,
  movedSince,
  openSpace,
  spaceColumns,
  syncBase,
  syncCost,
  syncQuery,
  folderBytes,
  itemBytes,
  syncSpace,
  wouldCycle,
  type Space,
} from "./space.js";

const { MAX_PAYLOAD_CHARS, MAX_NAME_CHARS, MAX_ITEMS_PER_USER, MAX_FOLDERS_PER_USER } = S;
/**
 * Cap on sum(octet_length(payload_enc) + octet_length(wrapped_item_key)) over a space's (a user's or
 * a team's) non-purged items. The columns are ASCII (EncStrings), so bytes and the JS string lengths below agree.
 */
export const QUOTA_CHARS = 64 * 1024 * 1024;
export const MAX_BODY_BYTES = 256 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


/** A finished response; unless `commit`, the write transaction is rolled back (and the revision bump with it). */
class Reply {
  constructor(
    readonly status: 200 | 201 | 400 | 401 | 404 | 409 | 426 | 429,
    readonly body: unknown,
    /** False rolls the transaction back (errors and idempotent no-ops leave the revision untouched). */
    readonly commit: boolean = status < 300,
  ) {}
}
const err = (status: 400 | 401 | 404 | 429, code: S.ApiErrorCode, message: string) => new Reply(status, { code, message });
const notFound = () => err(404, "not_found", "Not found");
/** Refuses a write to a team that is held for a key change by another session (teams/hold.ts), once the space is open. */
const requireNotHeld = async (tx: Tx, space: Space, c: Context<AuthEnv>, now: Date): Promise<void> => {
  const wait = space.kind === "team" ? await heldFor(tx, space.teamId, { userId: c.get("userId"), sessionId: c.get("sessionId") }, now) : null;
  if (wait !== null) throw new Reply(429, heldAnswer(wait));
};
const invalid = (message: string, field?: "folderId" | "parentId") =>
  new Reply(400, { code: "validation", message, ...(field ? { field } : {}) });
/** For a team it names the key version: a client can't tell from a row it can't open whether the key changed (M2). */
const conflict = (space: Space, current?: S.ItemDto | S.FolderDto) =>
  new Reply(409, {
    code: "conflict",
    message: "The server has a different version",
    ...(space.kind === "team" ? { keyVersion: space.keyVersion } : {}),
    ...(current ? { current } : {}),
  });
/** A team write encrypted under another key version than the team's: the client must sync and redo it. */
const staleKey = (space: Space, keyVersion: number | undefined): boolean =>
  space.kind === "team" && keyVersion !== space.keyVersion;

/**
 * A personal write must be under the account's current key. After a re-encryption of the vault, a write made
 * before it (a request in flight, a device that missed it) would land under the old key and never open again.
 * Throws the refusal, before anything about the row is compared.
 */
const requireAccountKey = (space: Space, version: number | undefined): void => {
  if (space.kind !== "personal" || space.accountKeyVersion === undefined) return;
  const bad = accountKeyRefusal(space.accountKeyVersion, version);
  if (bad) throw new Reply(bad.status, { code: bad.code, message: bad.message });
};

/**
 * What one account's team items may take on the server, all its teams together (eighth review): each team has
 * QUOTA_CHARS, and one account may create MAX_TEAMS_PER_USER teams. Counted on the account each item is charged to
 * (items.created_by: who created it, or the last to make it bigger than it ever was, ninth and twelfth review).
 */
export const TEAM_QUOTA_PER_USER = 256 * 1024 * 1024;

/** Bytes of the team items `userId` created, in every team. */
export async function teamBytesBy(tx: Tx, userId: string): Promise<number> {
  const [used] = await tx
    .select({ n: sql<string>`coalesce(sum(${countedSize}), 0)` })
    .from(items)
    .where(and(eq(items.createdBy, userId), isNotNull(items.teamId)));
  return Number(used?.n ?? 0);
}

/** Item count and quota used in a space. */
async function usage(tx: Tx, space: Space): Promise<{ count: number; used: number }> {
  const [n] = await tx.select({ n: count() }).from(items).where(itemsOf(space));
  const [used] = await tx
    .select({ n: sql<string>`coalesce(sum(${countedSize}), 0)` })
    .from(items)
    .where(itemsOf(space));
  return { count: n?.n ?? 0, used: Number(used?.n ?? 0) };
}

export function vaultRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db } = deps;
  const app = new Hono<AuthEnv>();
  const guard = [requireAuth(deps), deps.uploads!(MAX_BODY_BYTES, (c) => c.json({ code: "validation", message: "Request body too large" }, 413))] as const;
  for (const path of ["/sync", "/items/*", "/folders/*", "/audit/*"]) app.use(path, ...guard);
  app.onError((e, c) => {
    if (e instanceof BadBody) return fail(c, 400, "validation", e.message);
    if (e instanceof SignedOut) return fail(c, 401, "unauthorized", "Authentication required");
    if (e instanceof IpRestricted) return ipRestrictedResponse(c);
    console.error("vault route error:", e instanceof Error ? e.name : "unknown");
    return c.json({ code: "internal", message: "Internal error" }, 500);
  });

  const idParam = (c: Context): string => {
    const id = c.req.param("id") ?? "";
    if (!UUID.test(id)) throw new BadBody("Invalid request: id");
    return id.toLowerCase();
  };

  /** A body that may be absent (DELETE): an empty body is `{}`. */
  const optionalBody = async <T extends z.ZodTypeAny>(c: Context, schema: T): Promise<z.infer<T>> => {
    const text = await c.req.text();
    let raw: unknown = {};
    if (text.trim() !== "") {
      try {
        raw = JSON.parse(text);
      } catch {
        throw new BadBody("Invalid JSON body");
      }
    }
    const r = schema.safeParse(raw);
    if (!r.success) throw new BadBody("Invalid request: body");
    return r.data;
  };

  /**
   * Runs `fn` in one transaction, answering its Reply. A thrown Reply (conflict, validation,
   * idempotent no-op ...) rolls everything back, the revision bumps included. Waits for the account's turn first
   * (WRITES_AT_ONCE), before it takes a database connection.
   */
  const run = (c: Context<AuthEnv>, fn: (tx: Tx) => Promise<Reply>): Promise<Response> =>
    inWriteTurn(deps.syncGate!, c, async () => {
      let reply: Reply;
      try {
        reply = await db.orm.transaction(async (tx) => {
          const r = await fn(tx);
          if (!r.commit) throw r;
          if (!(await stillSignedIn(tx, c))) throw err(401, "unauthorized", "Authentication required");
          return r;
        });
      } catch (e) {
        if (e instanceof Reply) reply = e;
        // Another user created the same id between our ownership check and the insert.
        else if (isUniqueViolation(e)) reply = notFound();
        else throw e;
      }
      const { retryAfter } = reply.body as { retryAfter?: number };
      if (reply.status === 429 && retryAfter !== undefined) c.header("Retry-After", String(retryAfter));
      return c.json(reply.body as never, reply.status);
    });

  /**
   * One write to a space (the personal vault without `teamId`, else that team): first bumps the
   * space's revision, serializing its writes. A team the caller can't reach answers 404. The rows it gave that revision
   * count towards the session's RESENT_BYTES_PER_HOUR: every member of a team fetches them again, and in any vault the
   * database writes them again, so without it one account could fill the disk (security review 2026-12-26, tenth round).
   * `charge`: for a write that touches many rows, to count them before it does; what it charged isn't counted twice.
   */
  const write = async (
    c: Context<AuthEnv>,
    teamId: string | undefined,
    fn: (tx: Tx, rev: number, space: Space, now: Date, charge: (bytes: number) => void) => Promise<Reply>,
  ): Promise<Response> => {
    const key = teamId?.toLowerCase() ?? MY_VAULT;
    const tooMuch = tooManyWrites(key);
    const paused = pausedWrites(deps.syncGate!, c, key);
    if (paused) return paused;
    const res = await run(c, async (tx) => {
      const opened = await openSpace(tx, c.get("userId"), teamId, clientIp(c));
      if (opened === "unauthorized") throw err(401, "unauthorized", "Authentication required");
      if (opened === "not_found") throw notFound();
      const { rev, space } = opened;
      await requireNotHeld(tx, space, c, deps.clock());
      let charged = 0;
      const charge = (bytes: number): void => {
        if (!deps.syncGate!.spendWrite(c.get("userId"), c.get("sessionId"), key, bytes)) throw err(429, "rate_limited", tooMuch);
        charged += bytes;
      };
      const reply = await fn(tx, rev, space, deps.clock(), charge);
      if (reply.commit) charge(Math.max(0, (await syncCost(tx, space, rev - 1)) - charged));
      return reply;
    });
    if (res.status === 429 && !res.headers.has("Retry-After")) res.headers.set("Retry-After", "600");
    return res;
  };

  // ---- audit ----

  /**
   * The client reports an export; the kind is part of the event name (audit_log.event is free text).
   * A team export is an admin's, recorded on the team; anyone else gets the unknown-team 404.
   */
  const exportLimit = rateLimit({
    key: (c) => (c as Context<AuthEnv>).get("userId"),
    ...DEFAULT_RATE_LIMITS.exportLog,
    ...deps.rateLimits?.exportLog,
    now: deps.clock,
    refund: blockedByIp,
  });
  app.post("/audit/export", exportLimit, async (c) => {
    const { kind, teamId } = await parseBody(c, S.RecordExportRequest);
    const userId = c.get("userId");
    const req = auditReq(c, deps.config.preloginSecret);
    const team = teamId?.toLowerCase();
    // In a turn: its log row waits for the user's row, which emptying the trash holds (security review 2026-12-26, tenth round).
    const logged = await inWriteTurn(deps.syncGate!, c, () => signedInTx(deps, c, async (tx) => {
      if (team === undefined) {
        await auditIn(tx, userId, kind === "plain" ? "export_plain" : "export_encrypted", req);
        return true;
      }
      if ((await teamAccess(tx, userId, team, clientIp(c)))?.role !== "admin") return false;
      await auditIn(tx, userId, kind === "plain" ? "team_export_plain" : "team_export_encrypted", req, team);
      return true;
    }));
    if (logged instanceof Response) return logged;
    return logged ? c.body(null, 204) : fail(c, 404, "not_found", "Not found");
  });

  // ---- sync ----

  app.get("/sync", async (c) => {
    const userId = c.get("userId");
    const q = syncQuery((n) => c.req.query(n));
    if (typeof q === "string") return fail(c, 400, "validation", `Invalid request: ${q}`);
    const done = await deps.syncGate!.enter(userId);
    if (!done) return syncBusy(c);
    try {
      await lookUpTeams(db.orm, userId, clientIp(c));
      const out = await db.orm.transaction(
        async (tx) => {
          const [u] = await tx
            .select({ revision: users.revision, purged: users.purgedRevision, epoch: users.syncEpoch,
              spaceListEnc: users.spaceListEnc,
              spaceListRevision: users.spaceListRevision,
              signsTeamChanges: users.signsTeamChanges,
              signPublicKey: userKeys.signPublicKey,
            })
            .from(users)
            .leftJoin(userKeys, eq(userKeys.userId, users.id))
            .where(eq(users.id, userId))
            .limit(1);
          if (!u) return null;
          const space: Space = { kind: "personal", userId };
          // Charged before the answer is built (ninth review): a full one, a reset or a delta from long ago alike.
          const notesOut = await spendTeamList(tx, deps.syncGate!, userId, c.get("sessionId"));
          if (!notesOut) return "busy" as const;
          // With the vault list, which goes along each time (security audit 2026-12-27, twelfth round).
          const cost = (await syncCost(tx, space, syncBase(u, q.since, q.epoch))) + (u.spaceListEnc?.length ?? 0);
          if (!deps.syncGate!.spend(userId, c.get("sessionId"), null, cost)) return "busy" as const;
          const d = await syncSpace(tx, space, u, q.since, q.epoch);
          return {
            revision: u.revision,
            epoch: u.epoch,
            reset: d.reset,
            folders: d.folders.map(folderDto),
            items: d.items.map(itemDto),
            teams: await myTeams(tx, userId, clientIp(c), notesOut),
            moved: await movedSince(tx, userId, d.base),
            spaceList: u.spaceListEnc === null ? null : { enc: u.spaceListEnc, revision: u.spaceListRevision },
            // The app announces itself once (POST /account/signs-team-changes); until then unsigned changes are taken.
            ...(u.signPublicKey !== null && !u.signsTeamChanges ? { signsTeamChanges: false } : {}),
          };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
      if (!out) return c.json({ code: "unauthorized", message: "Authentication required" }, 401);
      if (out === "busy") return syncBusy(c);
      return c.json(out);
    } finally {
      done();
    }
  });

  // ---- items ----

  const getItem = async (tx: Tx, space: Space, id: string): Promise<ItemRow | undefined> => {
    // A row of another space is invisible here; a create over it then fails on the primary key and maps to 404.
    const [row] = await tx.select().from(items).where(and(eq(items.id, id), itemsOf(space))).limit(1);
    return row;
  };
  /** Team rows carry the key version they are encrypted under. */
  const keyColumn = (space: Space) => (space.kind === "team" ? { keyVersion: space.keyVersion } : {});

  app.put("/items/:id", async (c) => {
    const id = idParam(c);
    const b = await parseBody(c, S.PutItemRequest);
    if (b.payloadEnc.length > MAX_PAYLOAD_CHARS) throw new BadBody("Invalid request: payloadEnc");
    return write(c, b.teamId, async (tx, rev, space, now) => {
      requireAccountKey(space, b.accountKeyVersion);
      const cur = await getItem(tx, space, id);
      if (cur) {
        if (cur.deletedAt || b.baseRevision !== cur.revision) return conflict(space, itemDto(cur));
        if (staleKey(space, b.keyVersion)) return conflict(space, itemDto(cur));
      } else {
        if (b.baseRevision !== null) return notFound();
        if (staleKey(space, b.keyVersion)) return conflict(space);
        if (await wasPurged(tx, space, id)) return conflict(space);
      }
      const use = await usage(tx, space);
      if (!cur && use.count >= MAX_ITEMS_PER_USER) return invalid("Item limit reached");
      const size = b.payloadEnc.length + b.wrappedItemKey.length;
      // What it counted for until now; a team item keeps that when it gets smaller (countedSize).
      const counted = cur ? Math.max(cur.payloadEnc.length + cur.wrappedItemKey.length, cur.reservedSize ?? 0) : 0;
      const counts = space.kind === "team" ? Math.max(counted, size) : size;
      if (counts > counted && use.used - counted + counts > QUOTA_CHARS) return invalid("Invalid request: quota exceeded");
      // An item is charged to one account (items.created_by). A save that makes it bigger than it was is charged to whoever saves
      // it (ninth review), and the item becomes theirs to count: a member can't fill someone else's quota with their
      // edits, nor be stopped by the quota of a creator who left or was deleted. Saves that don't grow it change
      // nothing, nor does one that puts a good copy back over short junk.
      let chargeTo: string | undefined;
      if (space.kind === "team") {
        const me = c.get("userId");
        if (!cur || size > counted) {
          const mine = !cur || cur.createdBy === me;
          const adds = mine ? size - counted : size;
          if ((await teamBytesBy(tx, me)) + adds > TEAM_QUOTA_PER_USER) return invalid("Invalid request: quota exceeded");
          if (cur && !mine) chargeTo = me;
        }
      }
      if (b.folderId !== null && !(await liveFolder(tx, space, b.folderId))) return invalid("Invalid request: folderId", "folderId");
      const room = space.kind === "team" ? reserve(counted, size) : null;
      const values = {
        folderId: b.folderId,
        wrappedItemKey: b.wrappedItemKey,
        payloadEnc: b.payloadEnc,
        revision: rev,
        updatedAt: now,
        ...keyColumn(space),
        ...(space.kind === "team" ? { reservedSize: room } : {}),
        // The room it already kept isn't kept any longer for this save.
        ...(room !== null && room !== cur?.reservedSize ? { reservedAt: now, reservedBy: c.get("userId") } : {}),
        ...(chargeTo ? { createdBy: chargeTo } : {}),
      };
      if (cur) {
        const [row] = await tx.update(items).set(values).where(and(eq(items.id, id), itemsOf(space))).returning();
        return new Reply(200, itemDto(row!));
      }
      const [row] = await tx
        .insert(items)
        .values({ id, ...spaceColumns(space, c.get("userId")), ...values })
        .returning();
      return new Reply(201, itemDto(row!));
    });
  });

  app.delete("/items/:id", async (c) => {
    const id = idParam(c);
    const { teamId } = await optionalBody(c, S.DeleteItemRequest);
    return write(c, teamId, async (tx, rev, space, now) => {
      const cur = await getItem(tx, space, id);
      if (!cur) return notFound();
      if (cur.deletedAt) return new Reply(200, itemDto(cur), false); // idempotent: no bump
      const [row] = await tx
        .update(items)
        .set({ deletedAt: now, revision: rev, updatedAt: now })
        .where(and(eq(items.id, id), itemsOf(space)))
        .returning();
      return new Reply(200, itemDto(row!));
    });
  });

  app.post("/items/:id/restore", async (c) => {
    const id = idParam(c);
    const { teamId } = await optionalBody(c, S.RestoreItemRequest);
    return write(c, teamId, async (tx, rev, space, now) => {
      const cur = await getItem(tx, space, id);
      if (!cur) return notFound();
      if (!cur.deletedAt) return new Reply(200, itemDto(cur), false);
      const folderId = cur.folderId !== null && (await liveFolder(tx, space, cur.folderId)) ? cur.folderId : null;
      const [row] = await tx
        .update(items)
        .set({ deletedAt: null, folderId, revision: rev, updatedAt: now })
        .where(and(eq(items.id, id), itemsOf(space)))
        .returning();
      return new Reply(200, itemDto(row!));
    });
  });

  /**
   * Moves a personal item into a team in one transaction: both revisions are bumped (user row, then
   * team row: the lock order of every other path), the row keeps its id and takes the team's key
   * and space, and a space_moves row at the new personal revision tells the owner's other devices
   * to drop their personal copy. Signed like a change to a team: with a session alone, someone could move every item
   * into a team of their own with junk in its place (security review 2026-12-26, tenth round).
   */
  app.post("/items/:id/move-to-team", async (c) => {
    const id = idParam(c);
    const b = await parseBody(c, S.MoveItemToTeamRequest);
    const signed = await teamSignature(deps, c);
    if (signed instanceof Response) return signed;
    if (b.payloadEnc.length > MAX_PAYLOAD_CHARS) throw new BadBody("Invalid request: payloadEnc");
    const userId = c.get("userId");
    const key = b.teamId.toLowerCase();
    const paused = pausedWrites(deps.syncGate!, c, key);
    if (paused) return paused;
    const res = await run(c, async (tx) => {
      const mine = await openSpace(tx, userId, undefined, clientIp(c));
      if (typeof mine === "string") return err(401, "unauthorized", "Authentication required");
      const team = await openSpace(tx, userId, b.teamId, clientIp(c));
      if (typeof team === "string") return notFound();
      await requireNotHeld(tx, team.space, c, deps.clock());
      const cur = await getItem(tx, mine.space, id);
      if (!cur) {
        // Moved away already (another device was first): a conflict, so the client syncs and sees it in `moved`.
        const [gone] = await tx
          .select({ id: spaceMoves.itemId })
          .from(spaceMoves)
          .where(and(eq(spaceMoves.itemId, id), eq(spaceMoves.userId, userId)))
          .limit(1);
        return gone ? conflict(mine.space) : notFound();
      }
      if (cur.deletedAt || b.baseRevision !== cur.revision) return conflict(mine.space, itemDto(cur));
      if (staleKey(team.space, b.keyVersion)) return conflict(team.space);
      if (await wasPurged(tx, team.space, id)) return invalid("This item was deleted from the team for good");
      const use = await usage(tx, team.space);
      if (use.count >= MAX_ITEMS_PER_USER) return invalid("Item limit reached");
      if (use.used + b.payloadEnc.length + b.wrappedItemKey.length > QUOTA_CHARS) return invalid("Invalid request: quota exceeded");
      if ((await teamBytesBy(tx, userId)) + b.payloadEnc.length + b.wrappedItemKey.length > TEAM_QUOTA_PER_USER) {
        return invalid("Invalid request: quota exceeded");
      }
      if (b.folderId !== null && !(await liveFolder(tx, team.space, b.folderId))) return invalid("Invalid request: folderId", "folderId");
      const now = deps.clock();
      const [row] = await tx
        .update(items)
        .set({
          userId: null,
          teamId: b.teamId,
          keyVersion: b.keyVersion,
          createdBy: userId,
          folderId: b.folderId,
          wrappedItemKey: b.wrappedItemKey,
          payloadEnc: b.payloadEnc,
          revision: team.rev,
          updatedAt: now,
        })
        .where(and(eq(items.id, id), itemsOf(mine.space)))
        .returning();
      await tx.insert(spaceMoves).values({ itemId: id, userId, revision: mine.rev, createdAt: now });
      await trimMoves(tx, userId);
      // Like a save in that team (`write`).
      if (!deps.syncGate!.spendWrite(userId, c.get("sessionId"), key, await syncCost(tx, team.space, team.rev - 1))) {
        return err(429, "rate_limited", tooManyWrites(key));
      }
      return new Reply(200, itemDto(row!));
    });
    if (res.status === 429 && !res.headers.has("Retry-After")) res.headers.set("Retry-After", "600");
    return res;
  });

  // ---- folders ----

  const getFolder = async (tx: Tx, space: Space, id: string): Promise<FolderRow | undefined> => {
    const [row] = await tx.select().from(folders).where(and(eq(folders.id, id), foldersOf(space))).limit(1);
    return row;
  };

  app.put("/folders/:id", async (c) => {
    const id = idParam(c);
    const b = await parseBody(c, S.PutFolderRequest);
    if (b.nameEnc.length > MAX_NAME_CHARS) throw new BadBody("Invalid request: nameEnc");
    return write(c, b.teamId, async (tx, rev, space, now) => {
      requireAccountKey(space, b.accountKeyVersion);
      const cur = await getFolder(tx, space, id);
      if (cur) {
        if (cur.deletedAt || b.baseRevision !== cur.revision) return conflict(space, folderDto(cur));
        if (staleKey(space, b.keyVersion)) return conflict(space, folderDto(cur));
      } else {
        if (b.baseRevision !== null) return notFound();
        if (staleKey(space, b.keyVersion)) return conflict(space);
        const [n] = await tx.select({ n: count() }).from(folders).where(foldersOf(space));
        if ((n?.n ?? 0) >= MAX_FOLDERS_PER_USER) return invalid("Folder limit reached");
      }
      if (b.parentId !== null) {
        if (!(await liveFolder(tx, space, b.parentId))) return invalid("Invalid request: parentId", "parentId");
        if (cur && (await wouldCycle(tx, space, id, b.parentId))) return invalid("Invalid request: parentId", "parentId");
      }
      const values = { parentId: b.parentId, nameEnc: b.nameEnc, revision: rev, updatedAt: now, ...keyColumn(space) };
      if (cur) {
        const [row] = await tx.update(folders).set(values).where(and(eq(folders.id, id), foldersOf(space))).returning();
        return new Reply(200, folderDto(row!));
      }
      const [row] = await tx
        .insert(folders)
        .values({ id, ...spaceColumns(space, c.get("userId")), ...values })
        .returning();
      return new Reply(201, folderDto(row!));
    });
  });

  app.delete("/folders/:id", async (c) => {
    const id = idParam(c);
    const { teamId } = await optionalBody(c, S.DeleteFolderRequest);
    return write(c, teamId, async (tx, rev, space, now, charge) => {
      const cur = await getFolder(tx, space, id);
      if (!cur) return notFound();
      if (cur.deletedAt) return new Reply(200, folderDto(cur), false);
      // Nothing is lost with the folder: its direct children move up to its parent (or the root).
      // Counted first, its subfolders too: refused after the work, every try wrote them all once more (security review
      // 2026-12-26, eleventh round).
      const inside = await itemBytes(tx, and(itemsOf(space), eq(items.folderId, id), isNull(items.deletedAt)));
      charge(inside + (await folderBytes(tx, and(foldersOf(space), eq(folders.parentId, id), isNull(folders.deletedAt)))));
      await tx
        .update(items)
        .set({ folderId: cur.parentId, revision: rev, updatedAt: now })
        .where(and(itemsOf(space), eq(items.folderId, id), isNull(items.deletedAt)));
      await tx
        .update(folders)
        .set({ parentId: cur.parentId, revision: rev, updatedAt: now })
        .where(and(foldersOf(space), eq(folders.parentId, id), isNull(folders.deletedAt)));
      const [row] = await tx
        .update(folders)
        .set({ deletedAt: now, revision: rev, updatedAt: now })
        .where(and(eq(folders.id, id), foldersOf(space)))
        .returning();
      return new Reply(200, folderDto(row!));
    });
  });

  app.post("/folders/:id/restore", async (c) => {
    const id = idParam(c);
    const { teamId } = await optionalBody(c, S.RestoreFolderRequest);
    return write(c, teamId, async (tx, rev, space, now) => {
      const cur = await getFolder(tx, space, id);
      if (!cur) return notFound();
      if (!cur.deletedAt) return new Reply(200, folderDto(cur), false);
      const parentId = cur.parentId !== null && (await liveFolder(tx, space, cur.parentId)) ? cur.parentId : null;
      const [row] = await tx
        .update(folders)
        .set({ deletedAt: null, parentId, revision: rev, updatedAt: now })
        .where(and(eq(folders.id, id), foldersOf(space)))
        .returning();
      return new Reply(200, folderDto(row!));
    });
  });

  return app;
}
