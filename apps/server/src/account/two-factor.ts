import { timingSafeEqual } from "node:crypto";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { Hono } from "hono";
import * as S from "@vault/api-client";
import {
  base32Encode,
  decrypt,
  encrypt,
  fromB64url,
  fromUtf8,
  generateTotp,
  randomBytes,
  toOtpauthUri,
  utf8,
} from "@vault/core";
import type { AppDeps } from "../app.js";
import { audit, auditReq } from "../audit.js";
import type { Tx } from "../vault/revision.js";
import { requireAuth, type AuthEnv } from "../auth/middleware.js";
import { verifySecret } from "../auth/password.js";
import { endOtherAccess } from "../auth/sessions.js";
import { users } from "../db/schema.js";
import { BadBody, fail, parseBody } from "../http.js";
import { guardedByEmail, SIGNED_IN, type GuardOutcome } from "../security/guard.js";
import { ACCOUNT_CHANGED, AccountChanged, lockUnchanged } from "./account-key.js";
import { accountTotpGate, notifyTwoFactor, passwordWithoutCode } from "./routes.js";
import { accountRateLimit } from "../security/rate-limit.js";
import { inChangeTurn } from "../security/sync-gate.js";

const PERIOD_S = 30;
const SECRET_BYTES = 20;

const aad = (userId: string) => utf8("login-totp:" + userId);
const encKey = (deps: AppDeps) => fromB64url(deps.config.serverEncKey);

const encryptSecret = (deps: AppDeps, userId: string, secret: string) =>
  encrypt(encKey(deps), utf8(secret), aad(userId));
const decryptSecret = async (deps: AppDeps, userId: string, enc: string) =>
  fromUtf8(await decrypt(encKey(deps), enc, aad(userId)));

/**
 * Checks `code` against steps current-1, current and current+1 and returns the matching step, or
 * null. A step at or below `lastStep` is a replay and never matches. Every candidate is compared
 * (constant-time) before deciding, so timing does not say which step matched.
 */
export async function matchTotpStep(
  secret: string,
  code: string,
  nowMs: number,
  lastStep: number | null,
): Promise<number | null> {
  const current = Math.floor(nowMs / 1000 / PERIOD_S);
  const given = Buffer.from(code, "utf8");
  let matched: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    const expected = Buffer.from(
      await generateTotp({ secret, algorithm: "SHA1", digits: 6, period: PERIOD_S }, step * PERIOD_S * 1000),
      "utf8",
    );
    const equal = given.length === expected.length && timingSafeEqual(given, expected);
    if (equal && (lastStep === null || step > lastStep)) matched = step;
  }
  return matched;
}

/** Stores the step only if it is newer than the stored one, so two concurrent uses of a code cannot both win. */
async function claimStep(deps: AppDeps, userId: string, step: number): Promise<boolean> {
  // It writes the user's row, so it waits like the change it is for (that one takes its own turn, after this). Too many
  // waiting: the code isn't used up, and is refused like a wrong one.
  const done = await deps.syncGate!.enterChange(userId);
  if (!done) return false;
  try {
    const rows = await deps.db.orm
      .update(users)
      .set({ totpLoginLastStep: step })
      .where(and(eq(users.id, userId), or(isNull(users.totpLoginLastStep), lt(users.totpLoginLastStep, step))))
      .returning({ id: users.id });
    return rows.length > 0;
  } finally {
    done();
  }
}

/** Verifies a login 2FA code for an account with an enabled secret and records the accepted step. */
export async function verifyLoginTotp(
  deps: AppDeps,
  user: { id: string; totpLoginSecretEnc: string; totpLoginLastStep: number | null },
  code: string,
): Promise<boolean> {
  const secret = await decryptSecret(deps, user.id, user.totpLoginSecretEnc);
  const step = await matchTotpStep(secret, code, deps.clock().getTime(), user.totpLoginLastStep);
  return step !== null && (await claimStep(deps, user.id, step));
}

export function twoFactorRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { db, config } = deps;
  const app = new Hono<AuthEnv>();
  const auth = requireAuth(deps);
  const changes = accountRateLimit("2fa", deps);

  app.onError((err, c) => {
    if (err instanceof BadBody) return fail(c, 400, "validation", err.message);
    if (err instanceof AccountChanged) return fail(c, 409, "conflict", ACCOUNT_CHANGED);
    console.error("account route error:", err instanceof Error ? err.name : "unknown");
    return c.json({ code: "internal", message: "Internal error" }, 500);
  });

  const loadUser = async (userId: string) => {
    const [u] = await db.orm
      .select()
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    return u;
  };
  type User = NonNullable<Awaited<ReturnType<typeof loadUser>>>;
  /** A change of the user's row, in the account's turn for changes: a Response when too many wait. */
  const changeTx = <T>(c: Parameters<typeof fail>[0], u: User, fn: (tx: Tx) => Promise<T>) =>
    inChangeTurn(deps.syncGate!, c, u.id, () => db.orm.transaction(fn));
  const badCode = (c: Parameters<typeof fail>[0]) => fail(c, 401, "totp_invalid", "Invalid code");

  const guarded = (c: Parameters<typeof fail>[0], u: User, run: () => Promise<GuardOutcome>) =>
    guardedByEmail(deps, c, u.email, u.id, run, SIGNED_IN);

  app.post("/2fa/setup", auth, changes, async (c) => {
    const { authKey } = await parseBody(c, S.TwoFactorSetupRequest);
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return guarded(c, u, async () => {
      if (!(await verifySecret(u.authHash, authKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      if (u.totpLoginSecretEnc) {
        // No app asks this with 2FA on, and the answer says the password is right.
        await passwordWithoutCode(deps, c, u);
        return { res: fail(c, 409, "conflict", "Two-factor authentication is already enabled"), failed: false };
      }
      const secret = base32Encode(randomBytes(SECRET_BYTES));
      const pending = await encryptSecret(deps, u.id, secret);
      // Not when the password changed since it was checked: that change drops a pending setup, and must not miss this one.
      const busy = await changeTx(c, u, async (tx) => {
        await lockUnchanged(tx, u, c.get("sessionId"));
        await tx.update(users).set({ totpLoginPendingEnc: pending }).where(eq(users.id, u.id));
      });
      if (busy) return { res: busy, failed: false };
      await audit(db, u.id, "2fa_setup_started", auditReq(c, config.preloginSecret));
      await notifyTwoFactor(deps, u.email, "setup");
      const otpauthUri = toOtpauthUri({
        secret,
        issuer: "Vault",
        label: u.email,
        algorithm: "SHA1",
        digits: 6,
        period: PERIOD_S,
      });
      return { res: c.json({ secret, otpauthUri }), failed: false };
    });
  });

  app.post("/2fa/enable", auth, changes, async (c) => {
    const { code } = await parseBody(c, S.TwoFactorEnableRequest);
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return guarded(c, u, async () => {
      const pending = u.totpLoginPendingEnc;
      if (u.totpLoginSecretEnc) {
        return { res: fail(c, 409, "conflict", "Two-factor authentication is already enabled"), failed: false };
      }
      if (!pending) return { res: fail(c, 400, "validation", "Start setup first"), failed: false };
      const secret = await decryptSecret(deps, u.id, pending);
      const step = await matchTotpStep(secret, code, deps.clock().getTime(), u.totpLoginLastStep);
      if (step === null) return { res: badCode(c), failed: true };
      // Only the pending secret that was just verified may become live (guards against a concurrent re-setup).
      // A session stolen before 2FA went on must not outlive it: every other session is signed out.
      const rows = await changeTx(c, u, async (tx) => {
        await lockUnchanged(tx, u, c.get("sessionId"));
        const updated = await tx
          .update(users)
          .set({ totpLoginSecretEnc: pending, totpLoginPendingEnc: null, totpLoginLastStep: step })
          .where(and(eq(users.id, u.id), eq(users.totpLoginPendingEnc, pending), isNull(users.totpLoginSecretEnc)))
          .returning({ id: users.id });
        if (updated.length > 0) await endOtherAccess(tx, u.id, c.get("sessionId"), deps.clock());
        return updated;
      });
      if (rows instanceof Response) return { res: rows, failed: false };
      if (rows.length === 0) {
        return { res: fail(c, 409, "conflict", "Setup changed, start again"), failed: false };
      }
      await audit(db, u.id, "2fa_enabled", auditReq(c, config.preloginSecret));
      // With 2FA on, recovery needs the code too: an owner who didn't do this must hear of it.
      await notifyTwoFactor(deps, u.email, "enabled");
      return { res: c.body(null, 204), failed: false };
    });
  });

  app.post("/2fa/disable", auth, changes, async (c) => {
    const b = await parseBody(c, S.TwoFactorDisableRequest);
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return guarded(c, u, async () => {
      if (!(await verifySecret(u.authHash, b.authKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      if (!u.totpLoginSecretEnc) {
        return { res: fail(c, 400, "validation", "Two-factor authentication is not enabled"), failed: false };
      }
      // The same per-account lock as the other account changes: guesses from many networks are counted together.
      const gate = await accountTotpGate(deps, c, u, u.email, b.code, "account");
      if (gate) return gate.failed ? { res: badCode(c), failed: true } : gate;
      const busy = await changeTx(c, u, async (tx) => {
        await lockUnchanged(tx, u, c.get("sessionId"));
        await tx
          .update(users)
          .set({ totpLoginSecretEnc: null, totpLoginPendingEnc: null, totpLoginLastStep: null })
          .where(eq(users.id, u.id));
        await endOtherAccess(tx, u.id, c.get("sessionId"), deps.clock());
      });
      if (busy) return { res: busy, failed: false };
      await audit(db, u.id, "2fa_disabled", auditReq(c, config.preloginSecret));
      await notifyTwoFactor(deps, u.email, "disabled");
      return { res: c.body(null, 204), failed: false };
    });
  });

  return app;
}
