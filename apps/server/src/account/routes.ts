import { and, desc, eq, gt, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import { endOtherAccess } from "../auth/sessions.js";
import * as S from "@vault/api-client";
import { KdfParamsError, assertKdfParams, canSealTo, fromB64url } from "@vault/core";
import type { AppDeps } from "../app.js";
import { audit, auditReq, clientIp } from "../audit.js";
import { SignedOut, requireAuth, signedInTx, type AuthEnv } from "../auth/middleware.js";
import { dummyHash, hashSecret, verifySecret } from "../auth/password.js";
import { SESSION_TTL_MS } from "../auth/tokens.js";
import { codeGiven, codeMissing } from "../auth/unfinished-sign-in.js";
import { auditLog, sessions, userKeys, users } from "../db/schema.js";
import { BadBody, fail, lockedResponse, parseBody } from "../http.js";
import { dropMembershipsIn } from "../teams/members.js";
import { teamSignature } from "../teams/signed-change.js";
import { inChangeTurn, inWriteTurn, syncBusy } from "../security/sync-gate.js";
import { keepSpaceList, spaceListPage, spaceListsOf } from "./space-lists.js";
import type { Tx } from "../vault/revision.js";
import { emptyPersonalTrash } from "../vault/purge.js";
import { guardedByEmail, SIGNED_IN, type GuardOutcome } from "../security/guard.js";
import { LOCK_AFTER, clearFailures, emailHash, lockKeys, lockedFor, mailAgainFor, releaseAttempt, reserveAttempt } from "../security/lockout.js";
import { ACCOUNT_CHANGED, AccountChanged, accountKeyRefusal, lockUnchanged } from "./account-key.js";
import { verifyLoginTotp } from "./two-factor.js";
import { DEFAULT_RATE_LIMITS, accountRateLimit, ipRateLimit, networkRateLimit, sessionRateLimit } from "../security/rate-limit.js";
import type { Context } from "hono";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const normEmail = (e: string): string => e.trim().toLowerCase();

/** Thrown inside the account-delete transaction to roll it back. */
class LastAdmin extends Error {}

const onError = (err: unknown, c: Context) => {
  if (err instanceof BadBody) return fail(c, 400, "validation", err.message);
  if (err instanceof SignedOut) return fail(c, 401, "unauthorized", "Authentication required");
  if (err instanceof AccountChanged) return fail(c, 409, "conflict", ACCOUNT_CHANGED);
  console.error("account route error:", err instanceof Error ? err.name : "unknown");
  return c.json({ code: "internal", message: "Internal error" }, 500);
};

/** The new password material must meet the configured KDF minimum and carry a real salt. Returns an error message or null. */
export function checkNewMaterial(deps: AppDeps, b: { kdf: S.KdfParamsDto; salt: string; publicKey?: string | undefined; keys?: { publicKey: string } | undefined }): string | null {
  try {
    assertKdfParams(b.kdf, deps.config.kdfMin);
  } catch (e) {
    if (e instanceof KdfParamsError) return e.message;
    throw e;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(b.salt) || Buffer.from(b.salt, "base64url").length < 16) return "Invalid request: salt";
  const publicKey = b.publicKey ?? b.keys?.publicKey;
  return publicKey === undefined || usablePublicKey(publicKey) ? null : "Invalid request: publicKey";
}

/** False for a key nobody could seal a team key to: the teams of such a member could never change theirs (security review 2026-12-26, tenth round). */
function usablePublicKey(b64: string): boolean {
  try {
    return canSealTo(fromB64url(b64));
  } catch {
    return false;
  }
}

/** Sets new password material; the recovery wrap and recovery hash stay (the account key is unchanged). */
const materialSet = (b: { kdf: S.KdfParamsDto; salt: string; wrappedAccountKey: string }, authHash: string) => ({
  kdfParams: b.kdf,
  kdfSalt: b.salt,
  authHash,
  wrappedAccountKey: b.wrappedAccountKey,
  // A 2FA setup not confirmed yet was started with the old password: whoever kept its secret must not turn it on now.
  totpLoginPendingEnc: null,
});

/** What the server stores for a new recovery key: the hash of its auth secret, and the account key wrapped under it. */
export const recoverySet = async (r: { recoveryAuth: string; wrappedAccountKeyRecovery: string }) => ({
  recoveryAuthHash: await hashSecret(r.recoveryAuth),
  wrappedAccountKeyRecovery: r.wrappedAccountKeyRecovery,
});

/** A transaction that starts with the user's row (lockUnchanged), in the account's turn for changes: a Response when too many wait. */
const changeTx = <T>(deps: AppDeps, c: Context, userId: string, fn: (tx: Tx) => Promise<T>): Promise<T | Response> =>
  inChangeTurn(deps.syncGate!, c, userId, () => deps.db.orm.transaction(fn));

/** Unauthenticated recovery, step 1 and 2. Both share one 10/hour per-IP limit and the email lockout. */
export function recoveryRoutes(deps: AppDeps): Hono {
  const { db, config } = deps;
  const app = new Hono();
  app.onError(onError);
  const recoverSpec = { ...DEFAULT_RATE_LIMITS.recover, ...deps.rateLimits?.recover };
  const perAddress = ipRateLimit("recover", recoverSpec, deps.clock);
  const perNetwork = networkRateLimit("recover", recoverSpec, deps.clock);

  const find = async (email: string) => {
    const [u] = await db.orm
      .select()
      .from(users)
      .where(and(eq(sql`lower(${users.email})`, email), isNull(users.deletedAt)))
      .limit(1);
    return u && u.emailVerifiedAt ? u : undefined;
  };
  const denied = (c: Context) => fail(c, 401, "invalid_credentials", "Invalid recovery key");
  // The recovery secret is 256 bits: only the per-network lock applies, so someone who knows the address can't
  // lock its owner out of recovery from many networks (see reserveAttempts). The 2FA code has its own: recoveryTotpGate.
  const RECOVERY_LOCK = { emailWide: false } as const;
  /** Verifies recoveryAuth; unknown and unverified accounts burn the same Argon2 work. */
  const verified = async (u: Awaited<ReturnType<typeof find>>, recoveryAuth: string) =>
    (await verifySecret(u ? u.recoveryAuthHash : await dummyHash(), recoveryAuth)) && !!u;

  /** Logs and mails a right recovery key that didn't get further, unless the last day has one (step 1 logs and mails each). */
  const recoveryUnfinished = async (c: Context, u: { id: string; email: string }): Promise<void> => {
    const [told] = await db.orm
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.userId, u.id), eq(auditLog.event, "recovery_started"), gt(auditLog.createdAt, new Date(deps.clock().getTime() - 86_400_000))))
      .limit(1);
    if (told) return;
    await audit(db, u.id, "recovery_started", auditReq(c, config.preloginSecret));
    await notifyRecoveryStarted(deps, u.email);
  };

  app.post("/recover/challenge", perAddress, perNetwork, async (c) => {
    const b = await parseBody(c, S.RecoverChallengeRequest);
    const email = normEmail(b.email);
    const u = await find(email);
    return guardedByEmail(deps, c, email, u?.id, async () => {
      // The check runs first, also without an account: skipping it would tell by the response time who has one.
      const ok = await verified(u, b.recoveryAuth);
      if (!u || !ok) return { res: denied(c), failed: true };
      // This hands out the recovery copy of the account key: whoever holds the recovery key can read the vault from
      // here on, with any copy of its data. Logged, and the owner hears of it (the 2FA code comes at the next step:
      // a code works once, so it isn't asked for twice).
      await audit(db, u.id, "recovery_started", auditReq(c, config.preloginSecret));
      await notifyRecoveryStarted(deps, u.email);
      return {
        res: c.json({ wrappedAccountKeyRecovery: u.wrappedAccountKeyRecovery }),
        failed: false,
      };
    }, RECOVERY_LOCK);
  });

  app.post("/recover", perAddress, perNetwork, async (c) => {
    const b = await parseBody(c, S.RecoverRequest);
    const bad = checkNewMaterial(deps, b);
    if (bad) return fail(c, 400, "validation", bad);
    const email = normEmail(b.email);
    const u = await find(email);
    return guardedByEmail(deps, c, email, u?.id, async () => {
      // The check runs first, also without an account: skipping it would tell by the response time who has one.
      const ok = await verified(u, b.recoveryAuth);
      if (!u || !ok) return { res: denied(c), failed: true };
      const gate = await recoveryTotpGate(deps, c, u, email, b.totpCode);
      if (gate) {
        // Whoever sent this has the recovery key: the owner hears of it, also when the first step was skipped.
        await recoveryUnfinished(c, u);
        return gate;
      }
      const authHash = await hashSecret(b.authKey);
      // The recovery key just used is replaced in the same step (newRecovery, required): it may be why the account
      // needed recovering.
      const recovery = await recoverySet(b.newRecovery);
      const busy = await changeTx(deps, c, u.id, async (tx) => {
        await lockUnchanged(tx, u);
        await tx.update(users).set({ ...materialSet(b, authHash), ...recovery }).where(eq(users.id, u.id));
        await endOtherAccess(tx, u.id, null, deps.clock());
      });
      if (busy) {
        await recoveryUnfinished(c, u);
        return { res: busy, failed: false };
      }
      // Also when the challenge step was skipped (no recovery_started): the owner hears the recovery key was used.
      await audit(db, u.id, "recovery_completed", auditReq(c, config.preloginSecret));
      await audit(db, u.id, "password_changed", auditReq(c, config.preloginSecret));
      await audit(db, u.id, "recovery_key_changed", auditReq(c, config.preloginSecret));
      await notifyRecovered(deps, u.email);
      return { res: c.body(null, 204), failed: false, clear: true };
    }, RECOVERY_LOCK);
  });

  return app;
}

/** Authenticated account management: password change, sessions, deletion. */
export function accountRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db, config } = deps;
  const app = new Hono<AuthEnv>();
  const auth = requireAuth(deps);
  const changes = accountRateLimit("account", deps);
  app.onError(onError);

  const loadUser = async (userId: string) => {
    const [u] = await db.orm
      .select()
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    return u;
  };

  app.get("/", auth, async (c) => {
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return c.json({
      email: u.email,
      twoFactorEnabled: u.totpLoginSecretEnc !== null,
      createdAt: u.createdAt.toISOString(),
      isOperator: u.isOperator,
    });
  });

  app.post("/password", auth, changes, async (c) => {
    const b = await parseBody(c, S.ChangePasswordRequest);
    const bad = checkNewMaterial(deps, b);
    if (bad) return fail(c, 400, "validation", bad);
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return guardedByEmail(deps, c, u.email, u.id, async () => {
      if (!(await verifySecret(u.authHash, b.currentAuthKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      // A stolen session plus the password must not be enough to lock the owner out.
      const gate = await accountTotpGate(deps, c, u, u.email, b.totpCode, "account");
      if (gate) return gate;
      const authHash = await hashSecret(b.authKey);
      const busy = await changeTx(deps, c, u.id, async (tx) => {
        await lockUnchanged(tx, u, c.get("sessionId"));
        await tx.update(users).set(materialSet(b, authHash)).where(eq(users.id, u.id));
        await endOtherAccess(tx, u.id, c.get("sessionId"), deps.clock());
      });
      if (busy) return { res: busy, failed: false };
      await audit(db, u.id, "password_changed", auditReq(c, config.preloginSecret));
      await notifyPasswordChanged(deps, u.email);
      return { res: c.body(null, 204), failed: false };
    }, SIGNED_IN);
  });

  /**
   * Replaces the recovery key (a leaked one, or after a recovery): the old one stops working at once. Needs the
   * password, and the 2FA code when on, like a password change; the owner is told by mail.
   */
  app.post("/recovery-key", auth, changes, async (c) => {
    const b = await parseBody(c, S.ChangeRecoveryKeyRequest);
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return guardedByEmail(deps, c, u.email, u.id, async () => {
      if (!(await verifySecret(u.authHash, b.currentAuthKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      const gate = await accountTotpGate(deps, c, u, u.email, b.totpCode, "account");
      if (gate) return gate;
      const recovery = await recoverySet(b);
      const busy = await changeTx(deps, c, u.id, async (tx) => {
        await lockUnchanged(tx, u, c.get("sessionId"));
        await tx.update(users).set(recovery).where(eq(users.id, u.id));
      });
      if (busy) return { res: busy, failed: false };
      await audit(db, u.id, "recovery_key_changed", auditReq(c, config.preloginSecret));
      await notifyRecoveryKeyChanged(deps, u.email);
      return { res: c.body(null, 204), failed: false };
    }, SIGNED_IN);
  });

  /**
   * A write to the account that needs no password, in its turn for writes: they wait for the user's row, and nothing else
   * limits how often one comes.
   */
  const ownWrite = <T>(c: Context<AuthEnv>, fn: (tx: Tx) => Promise<T>) => inWriteTurn(deps.syncGate!, c, () => signedInTx(deps, c, fn));

  /** One-time upload for accounts created before keypairs existed; keys are never replaced. */
  app.put("/keys", auth, async (c) => {
    const b = await parseBody(c, S.PutUserKeysRequest);
    if (!usablePublicKey(b.publicKey)) return fail(c, 400, "validation", "Invalid request: publicKey");
    const rows = await ownWrite(c, (tx) =>
      tx
        .insert(userKeys)
        .values({ userId: c.get("userId"), ...b })
        .onConflictDoNothing()
        .returning({ userId: userKeys.userId }),
    );
    if (rows instanceof Response) return rows;
    if (rows.length === 0) return fail(c, 409, "conflict", "Keys already exist");
    await keysUploaded(c, "user_keys_set");
    return c.body(null, 204);
  });

  /**
   * Keys go up with an access token alone (devices do it at unlock, without the password), and none replaces another:
   * so each upload is logged. A key someone else planted with a stolen token shows on the owner's own devices, as they
   * can't open it, and in the safety-number check. A signing key is then replaced with the password (POST below).
   */
  const keysUploaded = (c: Context, event: "user_keys_set" | "sign_key_set") =>
    audit(db, c.get("userId") as string, event, auditReq(c, config.preloginSecret));

  /** One-time upload of the signing key; never replaced. `keySig` is stored as sent (clients verify it). */
  app.put("/sign-key", auth, async (c) => {
    const b = await parseBody(c, S.PutSignKeyRequest);
    const userId = c.get("userId");
    // Under the user row lock, and only under the current account key: this key is never replaced, so one wrapped
    // under a key that a re-encryption just retired could never be opened again.
    const rows = await ownWrite(c, async (tx) => {
      const [u] = await tx.select({ version: users.accountKeyVersion }).from(users).where(eq(users.id, userId)).for("update");
      const bad = u ? accountKeyRefusal(u.version, b.accountKeyVersion) : null;
      if (bad) return bad;
      return tx
        .update(userKeys)
        .set({ signPublicKey: b.signPublicKey, signPrivateKeyEnc: b.signPrivateKeyEnc, keySig: b.keySig })
        .where(and(eq(userKeys.userId, userId), isNull(userKeys.signPublicKey)))
        .returning({ userId: userKeys.userId });
    });
    if (rows instanceof Response) return rows;
    if (!Array.isArray(rows)) return fail(c, rows.status, rows.code, rows.message);
    if (rows.length > 0) {
      await keysUploaded(c, "sign_key_set");
      return c.body(null, 204);
    }
    const [has] = await db.orm.select({ userId: userKeys.userId }).from(userKeys).where(eq(userKeys.userId, userId)).limit(1);
    if (!has) return fail(c, 409, "no_keys", "Account has no keypair yet");
    return fail(c, 409, "conflict", "Signing key already exists");
  });

  /**
   * Puts the owner's signing key in place of one they can't open: a stolen session can store one while the account has
   * none, and nobody could replace it (security review 2026-12-25, ninth round). With the password, and the 2FA code
   * when on. Whoever stored it had a session, so every other one is signed out.
   */
  app.post("/sign-key", auth, changes, async (c) => {
    const b = await parseBody(c, S.ReplaceSignKeyRequest);
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return guardedByEmail(deps, c, u.email, u.id, async () => {
      if (!(await verifySecret(u.authHash, b.currentAuthKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      const gate = await accountTotpGate(deps, c, u, u.email, b.totpCode, "account");
      if (gate) return gate;
      const bad = accountKeyRefusal(u.accountKeyVersion, b.accountKeyVersion);
      if (bad) return { res: fail(c, bad.status, bad.code, bad.message), failed: false };
      const done = await changeTx(deps, c, u.id, async (tx) => {
        await lockUnchanged(tx, u, c.get("sessionId"));
        const rows = await tx
          .update(userKeys)
          .set({ signPublicKey: b.signPublicKey, signPrivateKeyEnc: b.signPrivateKeyEnc, keySig: b.keySig })
          .where(and(eq(userKeys.userId, u.id), eq(userKeys.signPublicKey, b.replaces)))
          .returning({ userId: userKeys.userId });
        if (rows.length > 0) await endOtherAccess(tx, u.id, c.get("sessionId"), deps.clock());
        return rows.length > 0;
      });
      if (done instanceof Response) return { res: done, failed: false };
      if (!done) return { res: fail(c, 409, "conflict", "The signing key has changed; sign in again"), failed: false };
      await keysUploaded(c, "sign_key_set");
      await notifySignKeyReplaced(deps, u.email);
      return { res: c.body(null, 204), failed: false };
    }, SIGNED_IN);
  });

  /**
   * The account's app signs its team changes: from now on unsigned ones are refused (teams/signed-change.ts). Signed
   * itself, so someone with only a session can't lock the owner's older app out of their teams with it.
   */
  app.post("/signs-team-changes", auth, sessionRateLimit("signs-team-changes", { ...DEFAULT_RATE_LIMITS.teamChange, ...deps.rateLimits?.teamChange, now: deps.clock }), async (c) => {
    const signed = await teamSignature(deps, c, true);
    return signed instanceof Response ? signed : c.body(null, 204);
  });

  /** Replaces the encrypted space list when `baseRevision` is the stored revision; otherwise 409 with the current one. */
  app.put("/space-list", auth, async (c) => {
    const b = await parseBody(c, S.PutSpaceListRequest);
    const userId = c.get("userId");
    // Before anything is done for it: a refused one costs the database nothing.
    if (!deps.syncGate!.spendList(userId, c.get("sessionId"), b.enc.length)) {
      c.header("Retry-After", "600");
      return fail(c, 429, "rate_limited", "Too many changes to the list of vaults in the last hour");
    }
    const put = await ownWrite(c, async (tx) => {
      const [u] = await tx.select({ version: users.accountKeyVersion }).from(users).where(eq(users.id, userId)).for("update");
      const bad = u ? accountKeyRefusal(u.version, b.accountKeyVersion) : null;
      if (bad) return bad;
      const [cur] = await tx.select({ revision: users.spaceListRevision }).from(users).where(eq(users.id, userId));
      if (cur?.revision !== b.baseRevision) return null;
      // A stolen session can put anything here: what it replaces stays for a device that has no list of its own.
      await keepSpaceList(tx, userId, deps.clock());
      const [row] = await tx
        .update(users)
        .set({ spaceListEnc: b.enc, spaceListBy: c.get("sessionId"), spaceListRevision: sql`${users.spaceListRevision} + 1` })
        .where(and(eq(users.id, userId), isNull(users.deletedAt), eq(users.spaceListRevision, b.baseRevision)))
        .returning({ revision: users.spaceListRevision });
      return row ?? null;
    });
    if (put instanceof Response) return put;
    if (put && "code" in put) return fail(c, put.status, put.code, put.message);
    if (put) return c.json({ revision: put.revision });
    const [u] = await db.orm
      .select({ enc: users.spaceListEnc, revision: users.spaceListRevision })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    // The list goes along, so it counts like one in a sync.
    if (!deps.syncGate!.spend(userId, c.get("sessionId"), null, u.enc?.length ?? 0)) return syncBusy(c);
    return c.json(
      {
        code: "conflict",
        message: "The server has a different version",
        current: u.enc === null ? null : { enc: u.enc, revision: u.revision },
      },
      409,
    );
  });

  /** Earlier space lists, newest first, for a device that can't open the newest and holds none (see space-lists.ts). */
  app.get("/space-lists", auth, async (c) => {
    const userId = c.get("userId");
    const raw = c.req.query("before");
    if (raw !== undefined && !/^\d{1,15}$/.test(raw)) return fail(c, 400, "validation", "Invalid request: before");
    const done = await deps.syncGate!.enter(userId);
    if (!done) return syncBusy(c);
    try {
      const page = await spaceListPage(db.orm, userId, raw === undefined ? undefined : Number(raw));
      // Charged before the lists are read, like a sync.
      if (!deps.syncGate!.spend(userId, c.get("sessionId"), "space-lists", page.chars)) return syncBusy(c);
      return c.json({ lists: await spaceListsOf(db.orm, userId, page.revisions), more: page.more });
    } finally {
      done();
    }
  });

  /**
   * The signed-in devices, a page at a time, counted like a sync: every sign-in adds one, and nothing else limits how many
   * there are (security review 2026-12-26, tenth round).
   */
  app.get("/sessions", auth, async (c) => {
    const userId = c.get("userId");
    const own = c.get("sessionId");
    const before = c.req.query("before");
    if (before !== undefined && !UUID.test(before)) return fail(c, 400, "validation", "Invalid request: before");
    const done = await deps.syncGate!.enter(userId);
    if (!done) return syncBusy(c);
    try {
      const live = and(eq(sessions.userId, userId), isNull(sessions.revokedAt), gt(sessions.createdAt, new Date(deps.clock().getTime() - SESSION_TTL_MS)));
      const first = before === undefined ? await db.orm.select().from(sessions).where(and(live, eq(sessions.id, own))) : [];
      const room = S.SESSIONS_PER_PAGE - first.length;
      const place = alias(sessions, "place");
      const after =
        before === undefined
          ? undefined
          : sql`(${sessions.createdAt}, ${sessions.id}) < (${db.orm
              .select({ at: place.createdAt, id: place.id })
              .from(place)
              .where(and(eq(place.id, before), eq(place.userId, userId)))})`;
      const rest = await db.orm
        .select()
        .from(sessions)
        .where(and(live, ne(sessions.id, own), after))
        .orderBy(desc(sessions.createdAt), desc(sessions.id))
        .limit(room + 1);
      const list = [...first, ...rest.slice(0, room)].map((r) => ({
        id: r.id,
        deviceName: r.deviceName,
        deviceType: r.deviceType,
        createdAt: r.createdAt.toISOString(),
        lastSeenAt: r.lastSeenAt.toISOString(),
        current: r.id === own,
      }));
      const out = { sessions: list, more: rest.length > room };
      if (!deps.syncGate!.spend(userId, own, "sessions", JSON.stringify(out).length)) return syncBusy(c);
      return c.json(out);
    } finally {
      done();
    }
  });

  /** Ends session `id` from session `by`; false when it was over already. The next sign-in from its network is mailed again. */
  const endSession = async (tx: Tx, id: string, userId: string, by: string): Promise<boolean> => {
    const [ended] = await tx.update(sessions).set({ revokedAt: deps.clock() }).where(ofUser(id, userId)).returning({ network: sessions.networkHash });
    if (!ended) return false;
    if (id === by) return true;
    const [own] = await tx.select({ network: sessions.networkHash }).from(sessions).where(eq(sessions.id, by));
    await mailAgainFor(tx, [ended.network], own?.network ?? null);
    return true;
  };

  const noSession = (c: Context) => fail(c, 404, "not_found", "Session not found");
  const ofUser = (id: string, userId: string) => and(eq(sessions.id, id), eq(sessions.userId, userId), isNull(sessions.revokedAt));

  /**
   * Ends this session or one that started before it. A later one takes the password (below): a stolen session could end
   * every session its owner started, as soon as it was there, and so keep them from signing it out, changing the password
   * or re-encrypting for as long as it lasted (security review 2026-12-25, seventh round). The owner's newest sign-in can
   * always end a stolen one here.
   */
  app.delete("/sessions/:id", auth, async (c) => {
    const id = c.req.param("id");
    const userId = c.get("userId");
    if (!UUID.test(id)) return noSession(c);
    const [target] = await db.orm.select({ createdAt: sessions.createdAt }).from(sessions).where(ofUser(id, userId));
    if (!target) return noSession(c);
    const [own] = await db.orm.select({ createdAt: sessions.createdAt }).from(sessions).where(ofUser(c.get("sessionId"), userId));
    if (!own) return fail(c, 401, "unauthorized", "Authentication required");
    if (target.createdAt.getTime() > own.createdAt.getTime()) {
      return fail(c, 403, "password_required", "That device signed in after this one: enter your master password to sign it out");
    }
    // Doesn't touch the user's row, so it needs no turn: signing a device out never waits behind other requests.
    if (!(await db.orm.transaction((tx) => endSession(tx, id.toLowerCase(), userId, c.get("sessionId"))))) return noSession(c);
    await audit(db, userId, "session_revoked", auditReq(c, config.preloginSecret));
    return c.body(null, 204);
  });

  /** Ends any session of the account, with the password (and the 2FA code when on). */
  app.post("/sessions/:id/revoke", auth, changes, async (c) => {
    const id = c.req.param("id");
    const { authKey, totpCode } = await parseBody(c, S.RevokeNewerSessionRequest);
    if (!UUID.test(id)) return noSession(c);
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return guardedByEmail(deps, c, u.email, u.id, async () => {
      if (!(await verifySecret(u.authHash, authKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      const gate = await accountTotpGate(deps, c, u, u.email, totpCode, "account");
      if (gate) return gate;
      const ended = await changeTx(deps, c, u.id, async (tx) => {
        await lockUnchanged(tx, u, c.get("sessionId"));
        return endSession(tx, id.toLowerCase(), u.id, c.get("sessionId"));
      });
      if (ended instanceof Response) return { res: ended, failed: false };
      if (!ended) return { res: noSession(c), failed: false };
      await audit(db, u.id, "session_revoked", auditReq(c, config.preloginSecret));
      return { res: c.body(null, 204), failed: false };
    }, SIGNED_IN);
  });

  /** Empties the trash of My vault now, with the items and folders named: with the password, as nothing brings them back. */
  app.post("/empty-trash", auth, changes, async (c) => {
    const { authKey, totpCode, itemIds = [], folderIds = [], accountKeyVersion, revision } = await parseBody(c, S.EmptyTrashRequest);
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return guardedByEmail(deps, c, u.email, u.id, async () => {
      if (!(await verifySecret(u.authHash, authKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      const gate = await accountTotpGate(deps, c, u, u.email, totpCode, "account");
      if (gate) return gate;
      // lockUnchanged holds the version for the transaction. A device with the old key would name every item it has.
      const bad = itemIds.length + folderIds.length > 0 ? accountKeyRefusal(u.accountKeyVersion, accountKeyVersion) : null;
      if (bad) return { res: fail(c, bad.status, bad.code, bad.message), failed: false };
      const emptied = await changeTx(deps, c, u.id, async (tx) => {
        await lockUnchanged(tx, u, c.get("sessionId"));
        return emptyPersonalTrash(tx, u.id, deps.clock(), { itemIds, folderIds }, revision);
      });
      if (emptied instanceof Response) return { res: emptied, failed: false };
      const { removed, kept } = emptied;
      if (removed > 0) await audit(db, u.id, "trash_emptied", auditReq(c, config.preloginSecret));
      // `kept` only for who named a revision: the answer to older apps stays as it was.
      return { res: c.json(revision === undefined ? { removed } : { removed, kept }), failed: false };
    }, SIGNED_IN);
  });

  app.delete("/", auth, changes, async (c) => {
    const { authKey, totpCode } = await parseBody(c, S.DeleteAccountRequest);
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return guardedByEmail(deps, c, u.email, u.id, async () => {
      if (!(await verifySecret(u.authHash, authKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      const gate = await accountTotpGate(deps, c, u, u.email, totpCode, "account");
      if (gate) return gate;
      // Team memberships go first (as removals, or the team itself when they are its only member); the
      // user row lock serializes this against that user's concurrent accepts.
      const dropped = await changeTx(deps, c, u.id, async (tx) => {
        await lockUnchanged(tx, u, c.get("sessionId"));
        if (!(await dropMembershipsIn(tx, u.id, u.email, deps.clock(), auditReq(c, config.preloginSecret)))) {
          throw new LastAdmin();
        }
        // Surviving team rows lose what could identify the actor (IP hash, user agent).
        await tx
          .update(auditLog)
          .set({ ipHash: null, userAgent: null })
          .where(and(eq(auditLog.userId, u.id), isNotNull(auditLog.teamId)));
        // Personal audit rows go with the account; team rows stay (user_id becomes null).
        await tx.delete(auditLog).where(and(eq(auditLog.userId, u.id), isNull(auditLog.teamId)));
        await tx.delete(users).where(eq(users.id, u.id));
        return true;
      }).catch((e: unknown) => {
        if (e instanceof LastAdmin) return false;
        throw e;
      });
      if (dropped instanceof Response) return { res: dropped, failed: false };
      if (!dropped) return { res: fail(c, 409, "last_admin", "Hand over the admin role of your teams, or delete them, first. The Teams page in the web app shows them all, also one that doesn't open."), failed: false };
      try {
        await deps.mailer.send(
          u.email,
          "Your account was deleted",
          "Your vault account and all its data have been permanently deleted.\n\nIf this was not you, contact support right away.",
        );
      } catch (err) {
        console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
      }
      return { res: c.body(null, 204), failed: false, clear: true };
    }, SIGNED_IN);
  });

  return app;
}

type Totp = { id: string; totpLoginSecretEnc: string | null; totpLoginLastStep: number | null };

/**
 * Second factor for sensitive account actions on 2FA accounts, checked only after the password-level
 * secret verified. No code: 401 totp_required (not counted). Wrong or replayed code: 401 totp_invalid
 * (counted). Returns null when the action may proceed.
 */
async function totpGate(deps: AppDeps, c: Context, u: Totp, code: string | undefined): Promise<GuardOutcome | null> {
  const enc = u.totpLoginSecretEnc;
  if (!enc) return null;
  if (code === undefined) return { res: fail(c, 401, "totp_required", "Two-factor code required"), failed: false };
  if (!(await verifyLoginTotp(deps, { ...u, totpLoginSecretEnc: enc }, code))) {
    return { res: fail(c, 401, "totp_invalid", "Invalid two-factor code"), failed: true };
  }
  return null;
}

/**
 * The 2FA step of a recovery, with a lock of its own on the whole account. The per-network lock is enough for the
 * recovery secret (256 bits), not for the 6-digit code after it: from enough networks that can be guessed. Only
 * someone who holds the recovery key gets this far, so it gives nobody else a way to lock the owner out. The owner
 * hears about it when the lock falls: their recovery key is in someone else's hands.
 */
function recoveryTotpGate(
  deps: AppDeps,
  c: Context,
  u: Totp & { email: string },
  email: string,
  code: string | undefined,
): Promise<GuardOutcome | null> {
  return accountTotpGate(deps, c, u, email, code, "recovery");
}

/**
 * The 2FA code after a correct password (`login`), recovery key (`recovery`), or password in a signed-in session
 * (`account`: password and recovery-key change, deletion, account-key change, turning 2FA off, deleting a team), with a lock of its
 * own on the whole account: the per-network locks let a 6-digit code be guessed from enough networks. Only a correct code clears it
 * (a sign-in without one, by the owner, doesn't), and the owner is mailed when it locks: the first secret is in
 * someone else's hands. Only someone who holds that secret gets this far, so nobody else can lock the owner out.
 */
export async function accountTotpGate(
  deps: AppDeps,
  c: Context,
  u: Totp & { email: string },
  email: string,
  code: string | undefined,
  kind: "login" | "recovery" | "account",
): Promise<GuardOutcome | null> {
  const gate = await countedTotpGate(deps, c, u, email, code, kind);
  // Behind a session the master password was right just before this. Someone with a stolen session could try passwords,
  // or use the one they had, without the owner hearing of it (security review 2026-12-25, ninth round).
  if (kind === "account" && u.totpLoginSecretEnc) {
    if (gate) await passwordWithoutCode(deps, c, u);
    else await codeGiven(deps, u.id, lockKeys(deps.config.preloginSecret, normEmail(email), clientIp(c), deps.clock()).pair);
  }
  return gate;
}

/** The right master password behind a session, where the 2FA code was missing or wrong: logged, and mailed later unless the code followed. */
export const passwordWithoutCode = (deps: AppDeps, c: Context, u: { id: string; email: string }): Promise<void> =>
  codeMissing(deps, u.id, auditReq(c, deps.config.preloginSecret), lockKeys(deps.config.preloginSecret, normEmail(u.email), clientIp(c), deps.clock()).pair);

async function countedTotpGate(
  deps: AppDeps,
  c: Context,
  u: Totp & { email: string },
  email: string,
  code: string | undefined,
  kind: "login" | "recovery" | "account",
): Promise<GuardOutcome | null> {
  if (!u.totpLoginSecretEnc || code === undefined) return totpGate(deps, c, u, code);
  const key = emailHash(deps.config.preloginSecret, `${email}\n${kind}-totp`);
  const r = await reserveAttempt(deps.db, key, deps.clock());
  if (!r) return { res: lockedResponse(c, (await lockedFor(deps.db, key, deps.clock())) ?? 1), failed: false };
  const gate = await totpGate(deps, c, u, code);
  if (!gate) {
    // The owner's correct code starts the count over only while no lock was reached: guesses that already reached it
    // (someone else's) keep their doubling, and only this attempt is given back.
    if (r.failed > LOCK_AFTER) await releaseAttempt(deps.db, key, r.tookLock);
    else await clearFailures(deps.db, key);
    return null;
  }
  // Once, when the guesses first reach the lock (eighth review): later locks of the same run of guesses (until the count
  // decays) send nothing more, or a guesser could mail the owner on every lock.
  if (r.tookLock && r.failed === LOCK_AFTER) {
    await (kind === "login" ? notifyLoginGuessed(deps, u.email) : kind === "recovery" ? notifyRecoveryGuessed(deps, u.email) : notifyAccountGuessed(deps, u.email));
  }
  return gate;
}

/** Tells the owner their recovery key was just used to fetch their account key. Mail errors never change the answer. */
async function notifyRecoveryStarted(deps: AppDeps, email: string): Promise<void> {
  try {
    await deps.mailer.send(
      email,
      "Your recovery key was used",
      "Someone used your recovery key to start recovering your vault.\n\nIf this was you, you can ignore this message. If it wasn't, your recovery key has leaked: sign in and make a new one under Settings > Security, and change your master password.",
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}

/** Tells the owner their vault was recovered with the recovery key (password and recovery key both replaced). */
async function notifyRecovered(deps: AppDeps, email: string): Promise<void> {
  try {
    await deps.mailer.send(
      email,
      "Your vault was recovered",
      "Your recovery key was just used to recover your vault: your master password and your recovery key were both replaced, and all devices were signed out.\n\nIf this was not you, someone has your recovery key and now your account: contact support right away.",
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}

/** Tells the owner two-step verification was set up, turned on or off. Mail errors never change the answer. */
export async function notifyTwoFactor(deps: AppDeps, email: string, what: "setup" | "enabled" | "disabled"): Promise<void> {
  const text = {
    setup: ["Two-step verification is being set up", "Someone signed in to your vault started setting up two-step verification with a new authenticator app."],
    enabled: ["Two-step verification was turned on", "Two-step verification was just turned on for your vault. All other devices were signed out."],
    disabled: ["Two-step verification was turned off", "Two-step verification was just turned off for your vault. All other devices were signed out."],
  }[what];
  try {
    await deps.mailer.send(
      email,
      text[0]!,
      `${text[1]}\n\nIf this was not you, someone has your master password and one of your sessions: sign in, sign out your other sessions and change your master password under Settings > Security.`,
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}

/** Warns the owner that a signed-in session with their master password keeps missing the 2FA code. */
async function notifyAccountGuessed(deps: AppDeps, email: string): Promise<void> {
  try {
    await deps.mailer.send(
      email,
      "Someone is trying to change your vault account",
      "Someone signed in to your vault entered your correct master password several times with a wrong two-factor code, to change your account. Account changes with a code are paused for a while.\n\nIf this was not you, your master password has leaked and one of your sessions is in someone else's hands: sign in, sign out your other sessions and change your master password under Settings > Security.",
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}

/** Warns the owner that someone with their master password keeps missing the 2FA code. */
async function notifyLoginGuessed(deps: AppDeps, email: string): Promise<void> {
  try {
    await deps.mailer.send(
      email,
      "Someone is trying to sign in to your vault",
      "Someone entered your correct master password several times with a wrong two-factor code. Sign-in with a code is paused for a while.\n\nIf this was not you, your master password has leaked: sign in and change it under Settings > Security.",
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}

/** Warns the owner that someone with their recovery key keeps missing the 2FA code. */
async function notifyRecoveryGuessed(deps: AppDeps, email: string): Promise<void> {
  try {
    await deps.mailer.send(
      email,
      "Someone is trying to recover your vault",
      "Someone entered your correct recovery key several times with a wrong two-factor code. Recovery is paused for a while.\n\nIf this was not you, your recovery key has leaked: sign in and make a new one under Settings > Security.",
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}

/** Tells the owner their recovery key was replaced. Mail errors never change the response. */
async function notifyRecoveryKeyChanged(deps: AppDeps, email: string): Promise<void> {
  try {
    await deps.mailer.send(
      email,
      "Your recovery key was replaced",
      "A new recovery key was just made for your vault; the old one no longer works.\n\nIf this was not you, change your master password now.",
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}

/** Tells the owner their signing key was replaced. Mail errors never change the response. */
async function notifySignKeyReplaced(deps: AppDeps, email: string): Promise<void> {
  try {
    await deps.mailer.send(
      email,
      "Your signing key was replaced",
      "The signing key of your vault was just replaced, with your master password, and your other devices were signed out. It vouches for you in teams.\n\nIf this was not you, change your master password now.",
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}

/** Tells the owner their password changed. Mail errors never change the response. */
async function notifyPasswordChanged(deps: AppDeps, email: string): Promise<void> {
  try {
    await deps.mailer.send(
      email,
      "Your master password was changed",
      "Your vault master password was just changed. All other devices were signed out.\n\nIf this was not you, recover your account with your recovery key and contact support.",
    );
  } catch (err) {
    console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
  }
}
