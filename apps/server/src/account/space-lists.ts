import { and, desc, eq, lt, sql } from "drizzle-orm";
import type { SpaceListsResponse } from "@vault/api-client";
import type { Db } from "../db/client.js";
import { spaceListHistory, users } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";

/*
 * Earlier space lists (security review 2026-12-25, eighth round). A stolen session can put any text in place of the
 * newest one, as often as it likes; a new device then finds nothing it can open. What is kept must therefore not depend
 * on how many lists come after a good one.
 */

/** Longer than a session can last (SESSION_TTL_MS, 30 days): what a thief replaced on the first day is still there at the end. */
export const SPACE_LISTS_KEPT_MS = 35 * 86_400_000;
/**
 * Kept of each day (UTC) of what each session wrote, so what a stolen one writes never takes the place of the owner's own
 * lists (security review 2026-12-25, ninth round; a new session takes the password): the first FIRST_OF_DAY lists that
 * were replaced, which nothing that comes later pushes out, and
 * the LONGEST_OF_DAY that were the current one longest, so the last list of a busy day isn't lost to a burst after it.
 * And its last one of the day, however short it stood: that is the one with everything in it, and junk seconds later on a
 * day with a few other changes pushed it out (security audit 2026-12-27, twelfth round).
 *
 * A copy of the owner's own session shares these places, and pushed that last list out with junk of its own (security audit
 * 2026-12-29, fifteenth round). So of the first ones it keeps MORE_OF_DAY, more than a day of changes makes, as long as those
 * are at most FIRST_CHARS_OF_DAY together: lists are small, and what a session may keep in all (SPACE_LISTS_CHARS) holds
 * weeks of them. Those of about the same size share that room (up to SMALL_LIST characters, and then each time twice as much),
 * so large ones never take the place of small ones, nor the other way around: one very large list took all of it at once, and
 * three more were enough to push the last one out again (security audit 2026-12-31, sixteenth round).
 */
export const FIRST_OF_DAY = 4;
export const MORE_OF_DAY = 60;
export const FIRST_CHARS_OF_DAY = 128 * 1024;
/** A list of about five teams. MORE_OF_DAY of these always fit. */
export const SMALL_LIST = 2048;
export const LONGEST_OF_DAY = 2;
/** Most characters kept of what one session wrote. Over it the largest go first: a list of up to 33 KB (about 90 teams) never does. */
export const SPACE_LISTS_CHARS = 8 * 1024 * 1024;
/** The same for the whole account, whose sessions each have the above. */
export const SPACE_LISTS_ACCOUNT_CHARS = 8 * SPACE_LISTS_CHARS;
/** Characters in one answer, at least one list. */
export const SPACE_LISTS_PAGE_CHARS = 1024 * 1024;

/** Keeps the account's current list, which is about to be replaced. The caller holds the user row lock. */
export async function keepSpaceList(tx: Tx, userId: string, now: Date): Promise<void> {
  const [u] = await tx
    .select({ enc: users.spaceListEnc, revision: users.spaceListRevision, accountKeyVersion: users.accountKeyVersion, writtenBy: users.spaceListBy })
    .from(users)
    .where(eq(users.id, userId));
  if (!u?.enc) return;
  await tx
    .insert(spaceListHistory)
    .values({ userId, revision: u.revision, enc: u.enc, accountKeyVersion: u.accountKeyVersion, writtenBy: u.writtenBy, replacedAt: now })
    .onConflictDoNothing();
  // How long one was current is told from the list kept before it: too long after one that wasn't kept, which can only
  // take the places of LONGEST_OF_DAY.
  await tx.execute(sql`
    WITH stood AS (
      SELECT revision, written_by, octet_length(enc) AS n, date_trunc('day', replaced_at AT TIME ZONE 'UTC') AS day,
        coalesce(replaced_at - lag(replaced_at) OVER (ORDER BY revision), interval '100 years') AS current_for
      FROM ${spaceListHistory} WHERE user_id = ${userId}
    ), ranked AS (
      SELECT revision, written_by, n, day,
        row_number() OVER (PARTITION BY day, written_by ORDER BY revision) AS nth,
        row_number() OVER (PARTITION BY day, written_by ORDER BY current_for DESC, revision) AS longest,
        row_number() OVER (PARTITION BY day, written_by ORDER BY revision DESC) AS from_last
      FROM stood
    ), summed AS (
      SELECT *, sum(n) OVER (PARTITION BY day, written_by, floor(log(2, greatest(n - 1, ${SMALL_LIST} - 1)::numeric)) ORDER BY revision) AS so_far FROM ranked
    ), sized AS (
      SELECT revision, sum(n) OVER (PARTITION BY written_by ORDER BY n, revision) AS total, sum(n) OVER (ORDER BY n, revision) AS of_account
      FROM summed WHERE nth <= ${FIRST_OF_DAY} OR (nth <= ${MORE_OF_DAY} AND so_far <= ${FIRST_CHARS_OF_DAY}) OR longest <= ${LONGEST_OF_DAY} OR from_last = 1
    )
    DELETE FROM ${spaceListHistory} WHERE user_id = ${userId}
      AND revision NOT IN (SELECT revision FROM sized WHERE total <= ${SPACE_LISTS_CHARS} AND of_account <= ${SPACE_LISTS_ACCOUNT_CHARS})`);
}

/** The revisions and sizes of one page of the account's earlier lists under its current key, newest first. */
export async function spaceListPage(tx: Pick<Tx, "select">, userId: string, before: number | undefined): Promise<{ revisions: number[]; chars: number; more: boolean }> {
  const rows = await tx
    .select({ revision: spaceListHistory.revision, n: sql<number>`octet_length(${spaceListHistory.enc})` })
    .from(spaceListHistory)
    .innerJoin(users, and(eq(users.id, spaceListHistory.userId), eq(users.accountKeyVersion, spaceListHistory.accountKeyVersion)))
    .where(and(eq(spaceListHistory.userId, userId), before === undefined ? undefined : lt(spaceListHistory.revision, before)))
    .orderBy(desc(spaceListHistory.revision));
  const revisions: number[] = [];
  let chars = 0;
  for (const r of rows) {
    if (revisions.length > 0 && chars + r.n > SPACE_LISTS_PAGE_CHARS) break;
    revisions.push(r.revision);
    chars += r.n;
  }
  return { revisions, chars, more: revisions.length < rows.length };
}

/** The lists of `spaceListPage`: every revision from the last to the first of it. */
export async function spaceListsOf(tx: Pick<Tx, "select">, userId: string, revisions: readonly number[]): Promise<SpaceListsResponse["lists"]> {
  if (revisions.length === 0) return [];
  const rows = await tx
    .select({ enc: spaceListHistory.enc, revision: spaceListHistory.revision, replacedAt: spaceListHistory.replacedAt })
    .from(spaceListHistory)
    .where(
      and(
        eq(spaceListHistory.userId, userId),
        sql`${spaceListHistory.revision} between ${revisions.at(-1)!} and ${revisions[0]!}`,
      ),
    )
    .orderBy(desc(spaceListHistory.revision));
  return rows.map((r) => ({ ...r, replacedAt: r.replacedAt.toISOString() }));
}

/** Drops earlier space lists after SPACE_LISTS_KEPT_MS. */
export async function purgeSpaceLists(db: Db, now: Date): Promise<void> {
  await db.orm.delete(spaceListHistory).where(lt(spaceListHistory.replacedAt, new Date(now.getTime() - SPACE_LISTS_KEPT_MS)));
}
