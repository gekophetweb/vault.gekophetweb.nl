import { and, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { endOtherAccess } from "../auth/sessions.js";
import * as S from "@vault/api-client";
import type { AppDeps } from "../app.js";
import { audit, auditIn, auditReq, clientIp } from "../audit.js";
import { requireAuth, type AuthEnv } from "../auth/middleware.js";
import { hashSecret, verifySecret } from "../auth/password.js";
import type { Db } from "../db/client.js";
import { fromB64url, verifyEncryptionKey } from "@vault/core";
import { folders, items, keyRotationRows, keyRotations, sessions, spaceListHistory, teamMembers, teams, userKeys, users } from "../db/schema.js";
import { BadBody, fail, ipRestrictedResponse, parseBody } from "../http.js";
import { IpRestricted, teamAccess } from "../teams/access.js";
import { requireNotHeld, type Holder } from "../teams/hold.js";
import { Stop, holder } from "../teams/members.js";
import { appendRoster } from "../teams/rosters.js";
import { guardedByEmail, SIGNED_IN } from "../security/guard.js";
import { nextRevision, nextTeamRevision, type Tx } from "../vault/revision.js";
import { QUOTA_CHARS } from "../vault/routes.js";
import { ACCOUNT_CHANGED, AccountChanged, lockUnchanged } from "./account-key.js";
import { accountTotpGate, checkNewMaterial, recoverySet } from "./routes.js";
import { accountRateLimit, DEFAULT_RATE_LIMITS, sessionRateLimit } from "../security/rate-limit.js";
import { SESSION_TTL_MS } from "../auth/tokens.js";
import { inChangeTurn, inWriteTurn } from "../security/sync-gate.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A rotation not committed within this long is dropped by the maintenance job. */
export const KEY_ROTATION_TTL_MS = 86_400_000;

/** Thrown inside the commit transaction to roll it back with a 409. */
class Stale extends Error {}
/** Thrown inside the rows transaction: the staged items are over the vault's quota. */
class OverQuota extends Error {}

const onError = (err: unknown, c: Context) => {
  if (err instanceof BadBody) return fail(c, 400, "validation", err.message);
  if (err instanceof AccountChanged) return fail(c, 409, "conflict", ACCOUNT_CHANGED);
  console.error("key rotation route error:", err instanceof Error ? err.name : "unknown");
  return c.json({ code: "internal", message: "Internal error" }, 500);
};

/**
 * Account-key rotation (password-vault design, "Account-key rotation"): the client re-encrypts every personal
 * item, folder name, the space list and both private keys under a new account key. The rows go up in batches
 * (a vault may hold 64 MiB, far over one request body) and wait here; the commit swaps all of it in at once,
 * and only if the vault didn't change since the rows were made. The account is at the next key version then, and
 * every personal write names the version it is under, so nothing lands under the old key afterwards either.
 */
/** How long a started account key change of one session can't be dropped by another (see POST /key-rotation). */
export const KEY_ROTATION_HOLD_MS = 15 * 60_000;

export function keyRotationRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db, config } = deps;
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  app.use("/key-rotation", requireAuth(deps));
  app.use("/key-rotation/*", requireAuth(deps));
  // Starting one writes and audits; a commit runs Argon2: one budget with the other account changes' size.
  const changes = accountRateLimit("key-rotation", deps);
  // Each upload rewrites rows and totals every row sent so far: limited per session, with room for a whole vault twice,
  // and per account.
  const uploads = sessionRateLimit("key-rotation-rows", {
    ...DEFAULT_RATE_LIMITS.keyRotationRows,
    ...deps.rateLimits?.keyRotationRows,
    now: deps.clock,
  });

  /** The rotation `id` of `userId`, started by this very session (eighth review): no other session adds to it or commits it. */
  const ownRotation = async (userId: string, id: string, sessionId: string): Promise<boolean> => {
    if (!UUID.test(id)) return false;
    const [r] = await db.orm
      .select({ id: keyRotations.id, sessionId: keyRotations.sessionId })
      .from(keyRotations)
      .where(and(eq(keyRotations.id, id), eq(keyRotations.userId, userId)))
      .limit(1);
    return !!r && (r.sessionId === null || r.sessionId === sessionId);
  };

  /**
   * Starts a rotation; an unfinished one of the account is dropped: one this session started, or an abandoned one
   * (older than KEY_ROTATION_HOLD_MS), or one whose session was signed out or expired. One another live session started
   * a moment ago stays (409): a stolen session can't keep cancelling the owner's key change by starting its own. A
   * session that starts again keeps its first start time (eighth review), so it can't hold the account for good, and the
   * owner who signs that session out (or changes the password) can start at once.
   */
  app.post("/key-rotation", changes, async (c) => {
    const userId = c.get("userId");
    const sessionId = c.get("sessionId");
    // In a turn for writes, and the rows below too: they waited for the row a commit holds, which takes seconds for a full
    // vault, with a connection each (security review 2026-12-25, eighth round). Neither takes the password.
    const id = await inWriteTurn(deps.syncGate!, c, () => db.orm.transaction(async (tx) => {
      // The user row first, as the commit does: the two can't deadlock.
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
      const [held] = await tx
        .select({ sessionId: keyRotations.sessionId, createdAt: keyRotations.createdAt })
        .from(keyRotations)
        .where(eq(keyRotations.userId, userId))
        .limit(1);
      const now = deps.clock();
      const fresh = !!held && now.getTime() - held.createdAt.getTime() < KEY_ROTATION_HOLD_MS;
      if (held && fresh && held.sessionId !== null && held.sessionId !== sessionId) {
        const [s] = await tx
          .select({ createdAt: sessions.createdAt })
          .from(sessions)
          .where(and(eq(sessions.id, held.sessionId), eq(sessions.userId, userId), isNull(sessions.revokedAt)))
          .limit(1);
        if (s && s.createdAt.getTime() + SESSION_TTL_MS > now.getTime()) return null;
      }
      // The same session starting again keeps its first start, also once the hold is over (ninth review): else it
      // could start again just after each expiry and hold the account for good.
      const again = !!held && held.sessionId === sessionId;
      await tx.delete(keyRotations).where(eq(keyRotations.userId, userId));
      const [r] = await tx
        .insert(keyRotations)
        .values({ userId, sessionId, createdAt: again ? held!.createdAt : now })
        .returning({ id: keyRotations.id });
      return r!.id;
    }));
    if (id instanceof Response) return id;
    if (id === null) {
      return fail(
        c,
        409,
        "conflict",
        "An account key change is running on another device. Try again in 15 minutes, or sign out your other devices (Settings → Devices) if it isn't yours.",
      );
    }
    await audit(db, userId, "account_key_rotation_started", auditReq(c, config.preloginSecret));
    return c.json({ rotationId: id });
  });

  /** Stores re-encrypted rows. Every id must be one of the account's personal rows (deleted ones included). */
  app.put("/key-rotation/:id/rows", uploads, async (c) => {
    const userId = c.get("userId");
    const id = c.req.param("id");
    const b = await parseBody(c, S.KeyRotationRowsRequest);
    if (!(await ownRotation(userId, id, c.get("sessionId")))) return fail(c, 404, "not_found", "Not found");
    const itemIds = [...new Set(b.items.map((r) => r.id))];
    const folderIds = [...new Set(b.folders.map((r) => r.id))];
    if (itemIds.length !== b.items.length || folderIds.length !== b.folders.length) {
      return fail(c, 400, "validation", "Invalid request: a row is listed twice");
    }
    if (!(await allPersonal(db, userId, itemIds, folderIds))) return fail(c, 404, "not_found", "Not found");
    const values = [
      ...b.items.map((r) => ({ rotationId: id, kind: "item" as const, rowId: r.id, wrappedItemKey: r.wrappedItemKey, enc: r.payloadEnc })),
      ...b.folders.map((r) => ({ rotationId: id, kind: "folder" as const, rowId: r.id, wrappedItemKey: null, enc: r.nameEnc })),
    ];
    if (values.length === 0) return c.body(null, 204);
    const stored = await inWriteTurn(deps.syncGate!, c, () => db.orm.transaction(async (tx) => {
      // Locked, so batches sent at once are counted one after the other.
      const own = await tx.select({ id: keyRotations.id }).from(keyRotations).where(eq(keyRotations.id, id)).for("update");
      if (own.length === 0) return "gone" as const;
      await tx
        .insert(keyRotationRows)
        .values(values)
        .onConflictDoUpdate({
          target: [keyRotationRows.rotationId, keyRotationRows.kind, keyRotationRows.rowId],
          set: { wrappedItemKey: sql`excluded.wrapped_item_key`, enc: sql`excluded.enc` },
        });
      // The vault's own quota: a rotation must not be a way to store more than a vault may hold.
      const [used] = await tx
        .select({ n: sql<string>`coalesce(sum(octet_length(${keyRotationRows.enc}) + octet_length(${keyRotationRows.wrappedItemKey})), 0)` })
        .from(keyRotationRows)
        .where(and(eq(keyRotationRows.rotationId, id), eq(keyRotationRows.kind, "item")));
      if (Number(used?.n ?? 0) > QUOTA_CHARS) throw new OverQuota();
      return "ok" as const;
    })).catch((e: unknown) => {
      if (e instanceof OverQuota) return "quota" as const;
      throw e;
    });
    if (stored instanceof Response) return stored;
    if (stored === "gone") return fail(c, 404, "not_found", "Not found");
    if (stored === "quota") return fail(c, 400, "validation", "Invalid request: quota exceeded");
    return c.body(null, 204);
  });

  /**
   * Swaps the new key in, after the password (and the 2FA code when on), like a password change. 409 when the
   * personal revision or the space list moved on since the rows were made, when a personal row has no
   * re-encrypted copy, or when the signing key appeared or went meanwhile: the client starts again.
   */
  app.post("/key-rotation/:id/commit", changes, async (c) => {
    const userId = c.get("userId");
    const id = c.req.param("id");
    const b = await parseBody(c, S.CommitKeyRotationRequest);
    const bad = checkNewMaterial(deps, b);
    if (bad) return fail(c, 400, "validation", bad);
    // A new keypair (account-key new keypair design §3.1): all three fields or none, each team once.
    const keypair = b.publicKey !== undefined || b.keySig !== undefined || b.teamKeys !== undefined;
    const teamKeys = new Map((b.teamKeys ?? []).map((t) => [t.teamId.toLowerCase(), t]));
    if (keypair && (b.publicKey === undefined || b.keySig === undefined || b.teamKeys === undefined || teamKeys.size !== b.teamKeys.length)) {
      return fail(c, 400, "validation", "Invalid request: publicKey, keySig and teamKeys go together");
    }
    // A new signing key (signing key rotation) comes with the new keypair, vouched for by itself; hand-overs only with it, each team once.
    const handovers = new Map((b.handovers ?? []).map((h) => [h.teamId.toLowerCase(), h]));
    if (
      (b.signPublicKey !== undefined && (!keypair || b.signPrivateKeyEnc === null)) ||
      (b.handovers !== undefined && b.signPublicKey === undefined) ||
      handovers.size !== (b.handovers ?? []).length
    ) {
      return fail(c, 400, "validation", "Invalid request: signPublicKey needs the new keypair, and hand-overs need signPublicKey");
    }
    const [u] = await db.orm
      .select()
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    if (!(await ownRotation(userId, id, c.get("sessionId")))) return fail(c, 404, "not_found", "Not found");
    return guardedByEmail(deps, c, u.email, u.id, async () => {
      if (!(await verifySecret(u.authHash, b.currentAuthKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      const gate = await accountTotpGate(deps, c, u, u.email, b.totpCode, "account");
      if (gate) return gate;
      const authHash = await hashSecret(b.authKey);
      const recovery = await recoverySet(b.newRecovery);
      const req = auditReq(c, config.preloginSecret);
      try {
        const busy = await inChangeTurn(deps.syncGate!, c, userId, () => db.orm.transaction(async (tx) => {
          // The row lock serializes this against every other write of the account: vault writes bump the revision,
          // credential writes check what they were verified against (lockUnchanged), as this one does.
          await lockUnchanged(tx, u, c.get("sessionId"));
          if (b.accountKeyVersion !== u.accountKeyVersion) throw new Stale();
          // Held too, so the daily purge can't take the staged rows from under the checks below.
          const own = await tx.select({ id: keyRotations.id }).from(keyRotations).where(eq(keyRotations.id, id)).for("update");
          if (own.length === 0) throw new Stale();
          const [cur] = await tx
            .select({ revision: users.revision, spaceListEnc: users.spaceListEnc, spaceListRevision: users.spaceListRevision })
            .from(users)
            .where(eq(users.id, userId));
          if (!cur || cur.revision !== b.revision) throw new Stale();
          if ((cur.spaceListEnc === null) !== (b.spaceList === null)) throw new Stale();
          if (b.spaceList && b.spaceList.baseRevision !== cur.spaceListRevision) throw new Stale();
          const [keys] = await tx.select().from(userKeys).where(eq(userKeys.userId, userId)).limit(1);
          if (!keys || (keys.signPrivateKeyEnc === null) !== (b.signPrivateKeyEnc === null)) throw new Stale();
          if (keypair) {
            // Only the account's own signing key vouches for a new encryption key: others' devices accept it on that alone.
            // With a new signing key that is the new one: the old key is what the change takes away from whoever had it.
            const vouching = b.signPublicKey ?? keys.signPublicKey;
            if (!vouching || !verifyEncryptionKey(fromB64url(vouching), userId, fromB64url(b.publicKey!), b.keySig!)) {
              throw new BadKeys();
            }
            // The member's own copy of each team key is resealed from any network: only the user's own row changes, and
            // a leaked account key must be replaceable from wherever they are. The hand-over lists are team changes.
            const owing = await swapTeamKeys(tx, holder(c), teamKeys, deps.clock());
            await appendHandovers(tx, userId, clientIp(c), handovers);
            // Other admins see why the team owes a key change, and who added lists to its chain.
            for (const teamId of owing) await auditIn(tx, userId, "team_member_keys_changed", req, teamId);
            for (const h of handovers.values()) await auditIn(tx, userId, "team_handover", req, h.teamId);
          }
          const left = await tx.execute<{ n: number }>(sql`
            SELECT
              (SELECT count(*) FROM ${items} i WHERE i.user_id = ${userId} AND NOT EXISTS (
                SELECT 1 FROM ${keyRotationRows} r WHERE r.rotation_id = ${id} AND r.kind = 'item' AND r.row_id = i.id))
              +
              (SELECT count(*) FROM ${folders} f WHERE f.user_id = ${userId} AND NOT EXISTS (
                SELECT 1 FROM ${keyRotationRows} r WHERE r.rotation_id = ${id} AND r.kind = 'folder' AND r.row_id = f.id))
              AS n`);
          if (Number(left[0]?.n ?? 0) !== 0) throw new Stale();

          const rev = await nextRevision(tx, userId);
          if (rev === null) throw new Stale();
          // updated_at stays: the item's content didn't change. The new revision makes other devices fetch it.
          await tx.execute(sql`
            UPDATE ${items} SET wrapped_item_key = r.wrapped_item_key, payload_enc = r.enc, revision = ${rev}
            FROM ${keyRotationRows} r
            WHERE r.rotation_id = ${id} AND r.kind = 'item' AND r.row_id = ${items.id} AND ${items.userId} = ${userId}`);
          await tx.execute(sql`
            UPDATE ${folders} SET name_enc = r.enc, revision = ${rev}
            FROM ${keyRotationRows} r
            WHERE r.rotation_id = ${id} AND r.kind = 'folder' AND r.row_id = ${folders.id} AND ${folders.userId} = ${userId}`);
          await tx
            .update(users)
            .set({
              kdfParams: b.kdf,
              kdfSalt: b.salt,
              authHash,
              wrappedAccountKey: b.wrappedAccountKey,
              accountKeyVersion: u.accountKeyVersion + 1,
              // As with a password change: a 2FA setup started before this and not confirmed is over.
              totpLoginPendingEnc: null,
              ...recovery,
              ...(b.spaceList
                ? { spaceListEnc: b.spaceList.enc, spaceListBy: c.get("sessionId"), spaceListRevision: sql`${users.spaceListRevision} + 1` }
                : {}),
            })
            .where(eq(users.id, userId));
          await tx
            .update(userKeys)
            .set({
              privateKeyEnc: b.privateKeyEnc,
              ...(b.signPrivateKeyEnc ? { signPrivateKeyEnc: b.signPrivateKeyEnc } : {}),
              ...(b.signPublicKey ? { signPublicKey: b.signPublicKey } : {}),
              ...(keypair ? { publicKey: b.publicKey!, keySig: b.keySig! } : {}),
            })
            .where(eq(userKeys.userId, userId));
          // Other devices hold the old key: they sign in again (an unlock there also sees the new salt).
          await endOtherAccess(tx, userId, c.get("sessionId"), deps.clock());
          await tx.delete(keyRotations).where(eq(keyRotations.id, id));
          // Earlier space lists are under the old key: they open for nobody but whoever has that.
          await tx.delete(spaceListHistory).where(eq(spaceListHistory.userId, userId));
        }));
        if (busy) return { res: busy, failed: false };
      } catch (e) {
        if (e instanceof Stale) {
          return { res: fail(c, 409, "conflict", "The vault changed meanwhile; start again"), failed: false };
        }
        if (e instanceof BadKeys) return { res: fail(c, 400, "validation", "Invalid request: keySig"), failed: false };
        if (e instanceof Stop) return { res: e.res, failed: false };
        if (e instanceof IpRestricted) return { res: ipRestrictedResponse(c), failed: false };
        throw e;
      }
      await audit(db, userId, "account_key_rotated", req);
      await audit(db, userId, "recovery_key_changed", req);
      if (b.signPublicKey) await audit(db, userId, "sign_key_replaced", req);
      await notifyAccountKeyRotated(deps, u.email, b.signPublicKey !== undefined);
      return { res: c.body(null, 204), failed: false };
    }, SIGNED_IN);
  });

  return app;
}

class BadKeys extends Error {}

/**
 * The account's team keys, sealed again to its new encryption key (design §3.1). `given` must name exactly the teams
 * it is a confirmed member of (not ones it is being removed from) at their current key versions, else Stale: a key
 * change or a confirm landed since the client read them. Each of those teams' revision is then bumped, under its row lock, so
 * an admin's key change built on the old public key is refused (409) and made again with the new one. Each team is
 * marked as owing a key change: whoever had the old private key still has its current key. So is every team the
 * account is suspended in: its key there stays sealed to the old keypair, and if access is given back the admin's
 * key change is what seals the team key to the new one (security review 2026-12-21, finding 6). But those keep their
 * revision: raising it refused the key change that removes the member, as often as they changed their own key (security
 * review 2026-12-25, seventh round). No key change that keeps them can go in unseen and clear the mark: rotateTeamIn takes
 * none while anyone is suspended, and giving access back raises the revision.
 */
async function swapTeamKeys(tx: Tx, who: Holder, given: ReadonlyMap<string, { teamId: string; keyVersion: number; wrappedTeamKey: string }>, now: Date): Promise<string[]> {
  const { userId } = who;
  const memberships = () =>
    tx
      .select({ teamId: teamMembers.teamId, keyVersion: teams.keyVersion })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .where(and(eq(teamMembers.userId, userId), eq(teamMembers.status, "confirmed"), isNull(teamMembers.suspendedAt)));
  const sameTeams = (rows: { teamId: string }[]) => rows.length === given.size && rows.every((r) => given.has(r.teamId.toLowerCase()));
  // Checked before any lock: a team the account is not in is never locked or bumped (it would hold up that team's
  // writes, or wait on them, for someone who has no say in it).
  const suspendedIn = () =>
    tx
      .select({ teamId: teamMembers.teamId })
      .from(teamMembers)
      .where(and(eq(teamMembers.userId, userId), eq(teamMembers.status, "confirmed"), isNotNull(teamMembers.suspendedAt)));
  const before = await memberships();
  if (!sameTeams(before)) throw new Stale();
  const suspended = (await suspendedIn()).map((r) => r.teamId);
  // In id order: two of these, or one with a team's own writes, lock in the same order.
  for (const teamId of [...before.map((r) => r.teamId), ...suspended].sort()) {
    if (suspended.includes(teamId)) await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for("update");
    else if ((await nextTeamRevision(tx, teamId)) === null) throw new Stale();
    // An admin is changing that team's key: this would make them start over (security review 2026-12-25, ninth round).
    else await requireNotHeld(tx, teamId, who, now);
  }
  // Again under the locks: a removal, suspension or key change may have landed in between.
  const held = await memberships();
  if (!sameTeams(held)) throw new Stale();
  for (const h of held) {
    const t = given.get(h.teamId.toLowerCase());
    if (!t || t.keyVersion !== h.keyVersion) throw new Stale();
    await tx
      .update(teamMembers)
      .set({ wrappedTeamKey: t.wrappedTeamKey, keyVersion: t.keyVersion })
      .where(and(eq(teamMembers.teamId, h.teamId), eq(teamMembers.userId, userId)));
  }
  // A suspension given back or a removal finished meanwhile: only the teams it is still suspended in.
  const owing = [...held.map((h) => h.teamId), ...(await suspendedIn()).map((r) => r.teamId).filter((id) => suspended.includes(id))];
  if (owing.length > 0) {
    await tx.update(teams).set({ rotationPending: true }).where(inArray(teams.id, owing));
  }
  return owing;
}

/**
 * The two hand-over lists of each team the account alone administers (signing key rotation), appended in the
 * commit under the team locks `swapTeamKeys` holds. The account must be a confirmed admin of the team and the key
 * version the team's current one; any refusal, a stale seq included, is Stale: the whole commit rolls back and the
 * client starts again from the teams' new state. A team that only takes requests from other networks than `ip` is
 * IpRestricted, as for every other list the admin appends (security review 2026-12-21, finding 7).
 */
async function appendHandovers(
  tx: Tx,
  userId: string,
  ip: string | undefined,
  handovers: ReadonlyMap<string, { teamId: string; keyVersion: number; lists: { seq: number; rosterEnc: string }[] }>,
): Promise<void> {
  if (handovers.size === 0) return;
  const admin = await tx
    .select({ teamId: teamMembers.teamId, keyVersion: teams.keyVersion })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(
      and(eq(teamMembers.userId, userId), eq(teamMembers.status, "confirmed"), eq(teamMembers.role, "admin"), isNull(teamMembers.suspendedAt)),
    );
  const current = new Map(admin.map((a) => [a.teamId.toLowerCase(), a.keyVersion]));
  for (const h of [...handovers.values()].sort((a, b) => a.teamId.localeCompare(b.teamId))) {
    if (current.get(h.teamId.toLowerCase()) !== h.keyVersion) throw new Stale();
    await teamAccess(tx, userId, h.teamId, ip);
    for (const l of h.lists) {
      try {
        await appendRoster(tx, h.teamId, l.seq, h.keyVersion, l.rosterEnc, userId);
      } catch {
        throw new Stale();
      }
    }
  }
}

/** Whether every id is a row of the user's personal space (live or in the trash). */
async function allPersonal(db: Db, userId: string, itemIds: string[], folderIds: string[]): Promise<boolean> {
  if (itemIds.length > 0) {
    const rows = await db.orm
      .select({ id: items.id })
      .from(items)
      .where(and(inArray(items.id, itemIds), eq(items.userId, userId)));
    if (rows.length !== itemIds.length) return false;
  }
  if (folderIds.length > 0) {
    const rows = await db.orm
      .select({ id: folders.id })
      .from(folders)
      .where(and(inArray(folders.id, folderIds), eq(folders.userId, userId)));
    if (rows.length !== folderIds.length) return false;
  }
  return true;
}

/** Drops rotations started over a day ago and never committed (their rows go with them). */
export async function purgeKeyRotations(db: Db, now: Date): Promise<void> {
  await db.orm.delete(keyRotations).where(lt(keyRotations.createdAt, new Date(now.getTime() - KEY_ROTATION_TTL_MS)));
}

/** Tells the owner their account key and recovery key were replaced. Mail errors never change the response. */
async function notifyAccountKeyRotated(deps: AppDeps, email: string, signKeyReplaced: boolean): Promise<void> {
  const more = signKeyReplaced ? "\n\nYour teammates will ask to check the safety number with you again." : "";
  try {
    await deps.mailer.send(
      email,
      "Your vault was re-encrypted",
      "Your vault was just re-encrypted under a new account key, and a new recovery key was made; the old one no longer works. All other devices were signed out.\n\nIf this was not you, recover your account with your recovery key and contact support." + more,
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}
