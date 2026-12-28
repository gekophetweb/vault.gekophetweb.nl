import { and, asc, count, eq, gt, isNull, sql, type SQL } from "drizzle-orm";
import { folders, items, spaceMoves } from "../db/schema.js";
import { teamAccess } from "../teams/access.js";
import { nextPersonal, nextTeamRevision, type Tx } from "./revision.js";

/**
 * Where a vault row lives: a user's personal vault, or a team. For a team, `keyVersion` is the
 * team's current key version, read under the team row lock; for a personal vault opened for a write,
 * `accountKeyVersion` is the account's, under the user row lock.
 */
export type Space = { kind: "personal"; userId: string; accountKeyVersion?: number } | { kind: "team"; teamId: string; keyVersion: number };

/** `items` / `folders` rows of this space (never filtered by user_id alone). */
export const itemsOf = (s: Space): SQL => (s.kind === "personal" ? eq(items.userId, s.userId) : eq(items.teamId, s.teamId));
export const foldersOf = (s: Space): SQL =>
  s.kind === "personal" ? eq(folders.userId, s.userId) : eq(folders.teamId, s.teamId);

/** The space columns of a new row; a team row records who created it. */
export const spaceColumns = (s: Space, me: string) =>
  s.kind === "personal" ? { userId: s.userId } : { teamId: s.teamId, keyVersion: s.keyVersion, createdBy: me };

/** True when `id` is a live folder of this space. */
export async function liveFolder(tx: Tx, s: Space, id: string): Promise<boolean> {
  const [r] = await tx
    .select({ id: folders.id })
    .from(folders)
    .where(and(eq(folders.id, id), foldersOf(s), isNull(folders.deletedAt)))
    .limit(1);
  return !!r;
}

/** True when `candidate` is `id` itself or sits below it in the space's live folder tree. */
export async function wouldCycle(tx: Tx, s: Space, id: string, candidate: string): Promise<boolean> {
  if (candidate.toLowerCase() === id.toLowerCase()) return true;
  const own = (alias: string) =>
    s.kind === "personal" ? sql`${sql.raw(alias)}.user_id = ${s.userId}` : sql`${sql.raw(alias)}.team_id = ${s.teamId}`;
  const rows = await tx.execute(sql`
    with recursive d(id) as (
      select r.id from folders r where r.parent_id = ${id} and ${own("r")} and r.deleted_at is null
      union
      select f.id from folders f join d on f.parent_id = d.id where ${own("f")} and f.deleted_at is null
    )
    select 1 as hit from d where id = ${candidate} limit 1`);
  return rows.length > 0;
}

/** Why a space could not be opened for a write. */
export type NoSpace = "unauthorized" | "not_found";

/**
 * Opens a space for one write: bumps its revision (taking the row lock that serializes the
 * space's writes) and returns it with the new revision. A team is reachable only by its confirmed
 * members; anything else is `not_found`, the same as a team that does not exist. The membership is
 * re-read under the team lock, so a removal that commits first is always seen.
 */
export async function openSpace(tx: Tx, userId: string, teamId: string | undefined, ip: string | undefined): Promise<{ space: Space; rev: number } | NoSpace> {
  if (teamId === undefined) {
    const next = await nextPersonal(tx, userId);
    if (!next) return "unauthorized";
    return { space: { kind: "personal", userId, accountKeyVersion: next.accountKeyVersion }, rev: next.revision };
  }
  // The cheap unlocked check first, so outsiders cannot contend for the team's lock.
  if (!(await teamAccess(tx, userId, teamId, ip))) return "not_found";
  const rev = await nextTeamRevision(tx, teamId);
  if (rev === null) return "not_found";
  const access = await teamAccess(tx, userId, teamId, ip);
  if (!access) return "not_found";
  return { space: { kind: "team", teamId, keyVersion: access.keyVersion }, rev };
}

/** The sync cursor of a space. */
export type SyncHead = { revision: number; purged: number; epoch: string };

/**
 * The changed rows of a space for a sync from `since` under `epoch` (same rules for every space).
 * Tombstones (soft-deleted, not yet purged rows) are always included so the client sees the trash.
 * A delta can't be trusted when rows it would have shown were purged, or when the client is ahead
 * of the server (restored backup), or synced under another epoch (a restore, which may since have
 * caught up with its revision): hand over everything and tell it to replace its cache.
 * `base` is the revision the delta starts from, null for a full sync.
 */
/** The revision a sync answers from: `since` when it can be served as a delta, null for everything (a full or reset). */
export function syncBase(head: SyncHead, since: number | undefined, epoch: string | undefined): number | null {
  const sameEpoch = epoch === undefined || epoch === head.epoch;
  return since !== undefined && sameEpoch && since >= head.purged && since <= head.revision ? since : null;
}

/** About what the items `where` carry, in bytes: their ciphertext and some room for each row. */
export async function itemBytes(tx: Tx, where: SQL | undefined): Promise<number> {
  const [i] = await tx
    .select({ n: sql<string>`coalesce(sum(octet_length(${items.payloadEnc}) + octet_length(${items.wrappedItemKey}) + 256), 0)` })
    .from(items)
    .where(where);
  return Number(i?.n ?? 0);
}

/** The same for folders. */
export async function folderBytes(tx: Tx, where: SQL | undefined): Promise<number> {
  const [f] = await tx
    .select({ n: sql<string>`coalesce(sum(coalesce(octet_length(${folders.nameEnc}), 0) + 256), 0)` })
    .from(folders)
    .where(where);
  return Number(f?.n ?? 0);
}

/**
 * About what a sync from `base` carries, in bytes (the rows' ciphertext and some room for each row), read without
 * building it: charged before the answer is built (SYNC_BYTES_PER_HOUR, ninth review).
 */
export async function syncCost(tx: Tx, s: Space, base: number | null): Promise<number> {
  const i = await itemBytes(tx, base !== null ? and(itemsOf(s), gt(items.revision, base)) : itemsOf(s));
  const f = await folderBytes(tx, base !== null ? and(foldersOf(s), gt(folders.revision, base)) : foldersOf(s));
  return i + f + (s.kind === "personal" && base !== null ? await movedCost(tx, s.userId, base) : 0);
}

/** An id in `moved`, in bytes. */
const MOVED_BYTES = 40;
async function movedCost(tx: Tx, userId: string, base: number): Promise<number> {
  const [m] = await tx.select({ n: count() }).from(spaceMoves).where(and(eq(spaceMoves.userId, userId), gt(spaceMoves.revision, base)));
  return (m?.n ?? 0) * MOVED_BYTES;
}

export async function syncSpace(tx: Tx, s: Space, head: SyncHead, since: number | undefined, epoch: string | undefined) {
  const base = syncBase(head, since, epoch);
  const fo = await tx
    .select()
    .from(folders)
    .where(base !== null ? and(foldersOf(s), gt(folders.revision, base)) : foldersOf(s))
    .orderBy(asc(folders.revision));
  const it = await tx
    .select()
    .from(items)
    .where(base !== null ? and(itemsOf(s), gt(items.revision, base)) : itemsOf(s))
    .orderBy(asc(items.revision));
  return { base, reset: since !== undefined && base === null, folders: fo, items: it };
}

/** Ids of the user's items that moved into a team after `base` (none on a full sync). */
export async function movedSince(tx: Tx, userId: string, base: number | null): Promise<string[]> {
  if (base === null) return [];
  const rows = await tx
    .selectDistinct({ id: spaceMoves.itemId })
    .from(spaceMoves)
    .where(and(eq(spaceMoves.userId, userId), gt(spaceMoves.revision, base)));
  return rows.map((r) => r.id);
}

/** Parses `since` and `epoch` of a sync request; a string is the name of the invalid parameter. */
export function syncQuery(q: (name: string) => string | undefined): { since?: number; epoch?: string } | "since" | "epoch" {
  const raw = q("since");
  let since: number | undefined;
  if (raw !== undefined) {
    if (!/^\d{1,15}$/.test(raw)) return "since";
    since = Number(raw);
  }
  const epoch = q("epoch");
  if (epoch !== undefined && !/^[A-Za-z0-9-]{1,64}$/.test(epoch)) return "epoch";
  return { since, epoch };
}
