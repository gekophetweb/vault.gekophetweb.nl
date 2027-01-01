import { and, count, eq, sql } from "drizzle-orm";
import * as S from "@vault/api-client";
import type { z } from "zod";
import { folders, items, teamKeyLinks, teamMembers, teams, users } from "../db/schema.js";
import { nextTeamRevision, type Tx } from "../vault/revision.js";
import { countedSize, freeRoomOf, roomAfter, storedSize, type Room } from "../vault/size.js";
import { QUOTA_CHARS, TEAM_QUOTA_PER_USER, teamBytesBy } from "../vault/routes.js";
import { teamAccess } from "./access.js";
import type { AuditReq } from "../audit.js";
import { endHold } from "./hold.js";
import { removeMemberIn } from "./members.js";
import { appendRoster, needsUpgrade } from "./rosters.js";

export type RotateBody = z.infer<typeof S.RotateTeamRequest>;
export type RotateOutcome = "ok" | "not_found" | "conflict" | "quota" | "last_admin" | "upgrade_required" | "busy";

/**
 * The rotate body limit: a team filled to every one of its limits must still fit, or its key could never be changed
 * (and nobody removed) again. The storage quota, the ids and JSON around each item and folder, the folder names, the
 * "passwords to change" list, and 1 MiB for the members' keys, the member list and the rest. A function, not a
 * constant: this module and vault/routes import each other.
 */
export const rotateBodyLimit = (): number =>
  QUOTA_CHARS + S.MAX_ITEMS_PER_USER * 128 + S.MAX_FOLDERS_PER_USER * (S.MAX_NAME_CHARS + 128) + S.MAX_NOTES_CHARS + 1024 * 1024;

/**
 * The rotate body limit of one team as it is now: a rotation re-encrypts every row to the same length, so its size
 * follows from what the team stores, plus room for each folder name, the notes, the members and some growth
 * meanwhile. Never above rotateBodyLimit(). An empty team gets a few MiB, not the size of a full one.
 */
export async function teamRotateBodyLimit(tx: Tx, teamId: string): Promise<number> {
  const [i] = await tx
    // With the room kept for good copies that may come back in it.
    .select({ chars: sql<string>`coalesce(sum(${countedSize}), 0)`, n: count() })
    .from(items)
    .where(eq(items.teamId, teamId));
  const [f] = await tx.select({ n: count() }).from(folders).where(eq(folders.teamId, teamId));
  const rows = Number(i?.chars ?? 0) + (i?.n ?? 0) * 128 + (f?.n ?? 0) * (S.MAX_NAME_CHARS + 128);
  return Math.min(rotateBodyLimit(), Math.ceil(rows * 1.25) + S.MAX_NOTES_CHARS + 2 * 1024 * 1024);
}


/** True when `got` is exactly the set `want`, each id once. */
function sameSet(got: readonly string[], want: readonly string[]): boolean {
  const g = new Set(got);
  if (g.size !== got.length || g.size !== want.length) return false;
  return want.every((id) => g.has(id));
}

/**
 * Applies a key rotation of `teamId` by admin `userId`, all or nothing, inside the caller's
 * transaction (any outcome but "ok" must roll it back). Under the team row lock it checks that the
 * body was built from the current revision, moves the key one version up, and covers exactly the
 * confirmed members and every item and folder of the team (trash included); then it writes every
 * row at one new team revision. Members still `accepted` hold no key and are left alone. The new
 * roster and the key link (old key wrapping the new one) are stored as sent: the server can check
 * neither, they are ciphertext under team keys. `spend` counts what it is about to write; when that is refused only a change
 * that removes someone goes on, any other is "busy".
 */
export async function rotateTeamIn(tx: Tx, userId: string, teamId: string, req: AuditReq, b: RotateBody, now: Date, requireSigned = false, removed: { email: string; userId: string }[] = [], spend: (bytes: number) => boolean = () => true): Promise<RotateOutcome> {
  // The cheap unlocked check first, so outsiders cannot contend for the team's lock.
  if ((await teamAccess(tx, userId, teamId, req.ip))?.role !== "admin") return "not_found";
  const [team] = await tx
    .select({ revision: teams.revision, keyVersion: teams.keyVersion, rosterSeq: teams.rosterSeq })
    .from(teams)
    .where(eq(teams.id, teamId))
    .for("update");
  // Re-checked under the lock: a demotion or removal that committed first is seen.
  if (!team || (await teamAccess(tx, userId, teamId, req.ip))?.role !== "admin") return "not_found";
  if (needsUpgrade(requireSigned, team, b.rosterSeq)) return "upgrade_required";
  if (b.baseRevision !== team.revision || b.keyVersion !== team.keyVersion + 1) return "conflict";

  // A signed removal: these memberships go in this transaction, recorded as pending removals
  // exactly as DELETE does (the rotation below clears them); then `members` must equal who remains.
  let removes = false;
  const gone: string[] = [];
  for (const id of new Set((b.removeUserIds ?? []).map((x) => x.toLowerCase()))) {
    const [u] = await tx.select({ email: users.email }).from(users).where(eq(users.id, id));
    const r = await removeMemberIn(tx, teamId, id, u?.email ?? "", now, { userId, req });
    if (r.outcome === "last_admin") return "last_admin";
    // Gone already (left, or deleted their account): nothing to remove, but a list they appended may be replaced.
    if (r.outcome === "gone") continue;
    removes = true;
    gone.push(id);
    if (u?.email) removed.push({ email: u.email, userId: id });
  }

  const members = await tx
    .select({ id: teamMembers.userId, suspendedAt: teamMembers.suspendedAt })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.status, "confirmed")));
  // Someone an admin is removing never gets the new key: the rotation that comes next takes them out.
  if (members.some((m) => m.suspendedAt !== null)) return "conflict";
  const itemIds = await tx
    .select({
      id: items.id, contentAt: items.contentAt, stored: storedSize,
      createdBy: items.createdBy, othersSize: items.othersSize, reservedSize: items.reservedSize, reservedAt: items.reservedAt, nextSize: items.nextSize, nextAt: items.nextAt,
    })
    .from(items)
    .where(eq(items.teamId, teamId));
  const folderIds = await tx.select({ id: folders.id }).from(folders).where(eq(folders.teamId, teamId));
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
  const lower = (xs: string[]) => xs.map((x) => x.toLowerCase());
  const covers =
    sameSet(lower(b.members.map((m) => m.userId)), ids(members)) &&
    sameSet(lower(b.items.map((i) => i.id)), ids(itemIds)) &&
    sameSet(lower(b.folders.map((f) => f.id)), ids(folderIds));
  if (!covers) return "conflict";
  const used = b.items.reduce((n, i) => n + i.payloadEnc.length + i.wrappedItemKey.length, 0);
  if (used > QUOTA_CHARS) return "quota";
  const held = new Map(itemIds.map((r) => [r.id, r]));
  const all = await tx.select({ id: teamMembers.userId }).from(teamMembers).where(eq(teamMembers.teamId, teamId));
  const inTeam = new Set<string | null>(ids(all));
  /**
   * What an item that comes back at another size keeps from now on, as after a save (roomAfter). A key change re-encrypts the
   * very bytes (rekeyTeamItem), so an item keeps its length. But the admin's device may put back its good copy of one someone
   * saved short junk over: refusing that kept the key from ever changing, and so a member from being removed (security review
   * 2026-12-26, eleventh round). That is within the room the item kept (countedSize) and costs nobody anything. One that grows
   * beyond it, by however little, is charged to the admin like a save (TEAM_QUOTA_PER_USER).
   */
  const rooms = new Map<string, Room>();
  let adds = 0;
  // What the team counts for (countedSize), until now and after this.
  let countedNow = 0;
  let countedAfter = 0;
  for (const i of b.items) {
    const id = i.id.toLowerCase();
    const was = held.get(id)!; // `covers`
    const size = i.payloadEnc.length + i.wrappedItemKey.length;
    const counted = Math.max(was.stored, was.reservedSize ?? 0);
    countedNow += counted;
    if (size === was.stored) {
      countedAfter += counted;
      continue;
    }
    const room = roomAfter(was, was.stored, size, userId, now, !inTeam.has(was.createdBy));
    rooms.set(id, room);
    countedAfter += Math.max(size, room.reservedSize ?? 0);
    if (size > counted) adds += was.createdBy === userId ? size - counted : size;
  }
  // As for a save. By the bytes sent alone, one key change could make the big items small and the small ones big; the first then
  // came back for free, and the team was so large that its key couldn't change any more, nor anyone be removed (security audit
  // 2026-12-31, sixteenth round). A change that makes it no larger always goes on, also in a team that is over the limit.
  if (countedAfter > QUOTA_CHARS && countedAfter > countedNow) return "quota";
  if (adds > 0 && (await teamBytesBy(tx, userId)) + adds > TEAM_QUOTA_PER_USER) return "quota";

  const rev = await nextTeamRevision(tx, teamId);
  if (rev === null) return "not_found";
  // Signed list: the seq compare-and-swap (a stale seq throws and rolls everything back). Unsigned
  // rotations of a signed team (flag off) still store teams.roster_enc below and leave the chain alone.
  if (b.rosterSeq !== undefined) {
    const removing = new Set((b.removeUserIds ?? []).map((x) => x.toLowerCase()));
    if (b.replaceOwnRosters) removing.add(userId);
    await appendRoster(tx, teamId, b.rosterSeq, b.keyVersion, b.rosterEnc, userId, removing);
  }
  // Last of the checks, so one that is refused for another reason costs nothing; before the rows are written.
  const bytes = used + b.folders.reduce((n, f) => n + f.nameEnc.length, 0) + (b.notesEnc?.length ?? 0) + b.rosterEnc.length;
  if (!spend(bytes) && !removes) return "busy";
  const kv = b.keyVersion;
  const at = now.toISOString();
  // One statement per table, the rows passed as a single JSON parameter.
  if (b.items.length > 0) {
    const rows = JSON.stringify(b.items.map((i) => ({ id: i.id, k: i.wrappedItemKey, p: i.payloadEnc })));
    await tx.execute(sql`
      update ${items} set wrapped_item_key = v.k, payload_enc = v.p, key_version = ${kv}, revision = ${rev}, updated_at = ${at}::timestamptz
      from jsonb_to_recordset(${rows}::jsonb) as v(id uuid, k text, p text)
      where ${items.id} = v.id and ${items.teamId} = ${teamId}`);
    if (rooms.size > 0) {
      const kept = JSON.stringify([...rooms].map(([id, r]) => ({ id, r: r.reservedSize, ra: r.reservedAt, n: r.nextSize, na: r.nextAt, o: r.othersSize, c: r.createdBy })));
      await tx.execute(sql`
        update ${items} set reserved_size = v.r, reserved_at = v.ra, next_size = v.n, next_at = v.na, others_size = v.o, created_by = v.c,
          content_at = ${at}::timestamptz
        from jsonb_to_recordset(${kept}::jsonb) as v(id uuid, r integer, ra timestamptz, n integer, na timestamptz, o integer, c uuid)
        where ${items.id} = v.id and ${items.teamId} = ${teamId}`);
    }
    // After the counting above, which goes by the room as it was.
    for (const id of gone) await freeRoomOf(tx, teamId, id);
  }
  if (b.folders.length > 0) {
    const rows = JSON.stringify(b.folders.map((f) => ({ id: f.id, n: f.nameEnc })));
    await tx.execute(sql`
      update ${folders} set name_enc = v.n, key_version = ${kv}, revision = ${rev}, updated_at = ${at}::timestamptz
      from jsonb_to_recordset(${rows}::jsonb) as v(id uuid, n text)
      where ${folders.id} = v.id and ${folders.teamId} = ${teamId}`);
  }
  const keys = JSON.stringify(b.members.map((m) => ({ id: m.userId, k: m.wrappedTeamKey })));
  await tx.execute(sql`
    update ${teamMembers} set wrapped_team_key = v.k, key_version = ${kv}
    from jsonb_to_recordset(${keys}::jsonb) as v(id uuid, k text)
    where ${teamMembers.userId} = v.id and ${teamMembers.teamId} = ${teamId} and ${teamMembers.status} = 'confirmed'`);
  await tx
    .update(teams)
    .set({ keyVersion: kv, nameEnc: b.nameEnc, notesEnc: b.notesEnc, rosterEnc: b.rosterEnc, rotationPending: false, pendingRemovals: [] })
    .where(eq(teams.id, teamId));
  await endHold(tx, teamId, userId, now);
  // A link for this version can only be left over if versions were reused; the PK refuses that.
  await tx.insert(teamKeyLinks).values({ teamId, keyVersion: kv, linkEnc: b.keyLink });
  return "ok";
}
