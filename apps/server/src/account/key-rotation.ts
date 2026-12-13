import { and, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import * as S from "@vault/api-client";
import type { AppDeps } from "../app.js";
import { audit, auditReq } from "../audit.js";
import { requireAuth, type AuthEnv } from "../auth/middleware.js";
import { hashSecret, verifySecret } from "../auth/password.js";
import type { Db } from "../db/client.js";
import { folders, items, keyRotationRows, keyRotations, sessions, userKeys, users } from "../db/schema.js";
import { BadBody, fail, parseBody } from "../http.js";
import { guardedByEmail } from "../security/guard.js";
import { nextRevision } from "../vault/revision.js";
import { checkNewMaterial, recoverySet, totpGate } from "./routes.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A rotation not committed within this long is dropped by the maintenance job. */
export const KEY_ROTATION_TTL_MS = 86_400_000;

/** Thrown inside the commit transaction to roll it back with a 409. */
class Stale extends Error {}

const onError = (err: unknown, c: Context) => {
  if (err instanceof BadBody) return fail(c, 400, "validation", err.message);
  console.error("key rotation route error:", err instanceof Error ? err.name : "unknown");
  return c.json({ code: "internal", message: "Internal error" }, 500);
};

/**
 * Account-key rotation (password-vault design, "Account-key rotation"): the client re-encrypts every personal
 * item, folder name, the space list and both private keys under a new account key. The rows go up in batches
 * (a vault may hold 64 MiB, far over one request body) and wait here; the commit swaps all of it in at once,
 * and only if the vault didn't change since the rows were made, so no row is ever left under the old key.
 */
export function keyRotationRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db, config } = deps;
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  app.use("/key-rotation", requireAuth(deps));
  app.use("/key-rotation/*", requireAuth(deps));

  const ownRotation = async (userId: string, id: string): Promise<boolean> => {
    if (!UUID.test(id)) return false;
    const [r] = await db.orm
      .select({ id: keyRotations.id })
      .from(keyRotations)
      .where(and(eq(keyRotations.id, id), eq(keyRotations.userId, userId)))
      .limit(1);
    return !!r;
  };

  /** Starts a rotation; an unfinished one of the account (another device, or an abandoned try) is dropped. */
  app.post("/key-rotation", async (c) => {
    const userId = c.get("userId");
    const id = await db.orm.transaction(async (tx) => {
      await tx.delete(keyRotations).where(eq(keyRotations.userId, userId));
      const [r] = await tx.insert(keyRotations).values({ userId }).returning({ id: keyRotations.id });
      return r!.id;
    });
    return c.json({ rotationId: id });
  });

  /** Stores re-encrypted rows. Every id must be one of the account's personal rows (deleted ones included). */
  app.put("/key-rotation/:id/rows", async (c) => {
    const userId = c.get("userId");
    const id = c.req.param("id");
    const b = await parseBody(c, S.KeyRotationRowsRequest);
    if (!(await ownRotation(userId, id))) return fail(c, 404, "not_found", "Not found");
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
    if (values.length > 0) {
      await db.orm
        .insert(keyRotationRows)
        .values(values)
        .onConflictDoUpdate({
          target: [keyRotationRows.rotationId, keyRotationRows.kind, keyRotationRows.rowId],
          set: { wrappedItemKey: sql`excluded.wrapped_item_key`, enc: sql`excluded.enc` },
        });
    }
    return c.body(null, 204);
  });

  /**
   * Swaps the new key in, after the password (and the 2FA code when on), like a password change. 409 when the
   * personal revision or the space list moved on since the rows were made, when a personal row has no
   * re-encrypted copy, or when the signing key appeared or went meanwhile: the client starts again.
   */
  app.post("/key-rotation/:id/commit", async (c) => {
    const userId = c.get("userId");
    const id = c.req.param("id");
    const b = await parseBody(c, S.CommitKeyRotationRequest);
    const bad = checkNewMaterial(deps, b);
    if (bad) return fail(c, 400, "validation", bad);
    const [u] = await db.orm
      .select()
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    if (!(await ownRotation(userId, id))) return fail(c, 404, "not_found", "Not found");
    return guardedByEmail(deps, c, u.email, u.id, async () => {
      if (!(await verifySecret(u.authHash, b.currentAuthKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      const gate = await totpGate(deps, c, u, b.totpCode);
      if (gate) return gate;
      const authHash = await hashSecret(b.authKey);
      const recovery = await recoverySet(b.newRecovery);
      try {
        await db.orm.transaction(async (tx) => {
          // The row lock serializes this against every other write of the account (they all bump the revision).
          const [cur] = await tx
            .select({ revision: users.revision, spaceListEnc: users.spaceListEnc, spaceListRevision: users.spaceListRevision })
            .from(users)
            .where(eq(users.id, userId))
            .for("update");
          if (!cur || cur.revision !== b.revision) throw new Stale();
          if ((cur.spaceListEnc === null) !== (b.spaceList === null)) throw new Stale();
          if (b.spaceList && b.spaceList.baseRevision !== cur.spaceListRevision) throw new Stale();
          const [keys] = await tx.select().from(userKeys).where(eq(userKeys.userId, userId)).limit(1);
          if (!keys || (keys.signPrivateKeyEnc === null) !== (b.signPrivateKeyEnc === null)) throw new Stale();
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
              ...recovery,
              ...(b.spaceList
                ? { spaceListEnc: b.spaceList.enc, spaceListRevision: sql`${users.spaceListRevision} + 1` }
                : {}),
            })
            .where(eq(users.id, userId));
          await tx
            .update(userKeys)
            .set({ privateKeyEnc: b.privateKeyEnc, ...(b.signPrivateKeyEnc ? { signPrivateKeyEnc: b.signPrivateKeyEnc } : {}) })
            .where(eq(userKeys.userId, userId));
          // Other devices hold the old key: they sign in again (an unlock there also sees the new salt).
          await tx
            .update(sessions)
            .set({ revokedAt: deps.clock() })
            .where(and(eq(sessions.userId, userId), ne(sessions.id, c.get("sessionId")), isNull(sessions.revokedAt)));
          await tx.delete(keyRotations).where(eq(keyRotations.id, id));
        });
      } catch (e) {
        if (e instanceof Stale) {
          return { res: fail(c, 409, "conflict", "The vault changed meanwhile; start again"), failed: false };
        }
        throw e;
      }
      const req = auditReq(c, config.preloginSecret);
      await audit(db, userId, "account_key_rotated", req);
      await audit(db, userId, "recovery_key_changed", req);
      await notifyAccountKeyRotated(deps, u.email);
      return { res: c.body(null, 204), failed: false };
    });
  });

  return app;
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
async function notifyAccountKeyRotated(deps: AppDeps, email: string): Promise<void> {
  try {
    await deps.mailer.send(
      email,
      "Your vault was re-encrypted",
      "Your vault was just re-encrypted under a new account key, and a new recovery key was made; the old one no longer works. All other devices were signed out.\n\nIf this was not you, recover your account with your recovery key and contact support.",
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}
