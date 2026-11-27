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
import { requireAuth, type AuthEnv } from "../auth/middleware.js";
import { verifySecret } from "../auth/password.js";
import { users } from "../db/schema.js";
import { BadBody, fail, lockedResponse, parseBody } from "../http.js";
import { emailHash, lockedFor, releaseAttempt, reserveAttempt } from "../security/lockout.js";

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
  const rows = await deps.db.orm
    .update(users)
    .set({ totpLoginLastStep: step })
    .where(and(eq(users.id, userId), or(isNull(users.totpLoginLastStep), lt(users.totpLoginLastStep, step))))
    .returning({ id: users.id });
  return rows.length > 0;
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

  app.onError((err, c) => {
    if (err instanceof BadBody) return fail(c, 400, "validation", err.message);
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
  const badCode = (c: Parameters<typeof fail>[0]) => fail(c, 401, "totp_invalid", "Invalid code");

  /**
   * Re-auth and code checks here are guessing oracles, so they share the login lockout (same row,
   * per email): locked -> 423 before any Argon2/TOTP work; the attempt is counted up front, a bad
   * answer stays counted and is audited as login_failed, anything else is given back. Only a
   * successful login deletes the row.
   */
  async function guarded(
    c: Parameters<typeof fail>[0],
    u: User,
    run: () => Promise<{ res: Response; failed: boolean }>,
  ): Promise<Response> {
    const hash = emailHash(config.preloginSecret, u.email.trim().toLowerCase());
    const reserved = await reserveAttempt(db, hash, deps.clock());
    if (!reserved) return lockedResponse(c, (await lockedFor(db, hash, deps.clock())) ?? 1);
    let out: { res: Response; failed: boolean };
    try {
      out = await run();
    } catch (e) {
      await releaseAttempt(db, hash, reserved.tookLock);
      throw e;
    }
    if (out.failed) await audit(db, u.id, "login_failed", auditReq(c, config.preloginSecret));
    else await releaseAttempt(db, hash, reserved.tookLock);
    return out.res;
  }

  app.post("/2fa/setup", auth, async (c) => {
    const { authKey } = await parseBody(c, S.TwoFactorSetupRequest);
    const u = await loadUser(c.get("userId"));
    if (!u) return fail(c, 401, "unauthorized", "Authentication required");
    return guarded(c, u, async () => {
      if (!(await verifySecret(u.authHash, authKey))) {
        return { res: fail(c, 401, "invalid_credentials", "Invalid password"), failed: true };
      }
      if (u.totpLoginSecretEnc) {
        return { res: fail(c, 409, "conflict", "Two-factor authentication is already enabled"), failed: false };
      }
      const secret = base32Encode(randomBytes(SECRET_BYTES));
      await db.orm
        .update(users)
        .set({ totpLoginPendingEnc: await encryptSecret(deps, u.id, secret) })
        .where(eq(users.id, u.id));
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

  app.post("/2fa/enable", auth, async (c) => {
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
      const rows = await db.orm
        .update(users)
        .set({ totpLoginSecretEnc: pending, totpLoginPendingEnc: null, totpLoginLastStep: step })
        .where(and(eq(users.id, u.id), eq(users.totpLoginPendingEnc, pending), isNull(users.totpLoginSecretEnc)))
        .returning({ id: users.id });
      if (rows.length === 0) {
        return { res: fail(c, 409, "conflict", "Setup changed, start again"), failed: false };
      }
      await audit(db, u.id, "2fa_enabled", auditReq(c, config.preloginSecret));
      return { res: c.body(null, 204), failed: false };
    });
  });

  app.post("/2fa/disable", auth, async (c) => {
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
      if (!(await verifyLoginTotp(deps, { ...u, totpLoginSecretEnc: u.totpLoginSecretEnc }, b.code))) {
        return { res: badCode(c), failed: true };
      }
      await db.orm
        .update(users)
        .set({ totpLoginSecretEnc: null, totpLoginPendingEnc: null, totpLoginLastStep: null })
        .where(eq(users.id, u.id));
      await audit(db, u.id, "2fa_disabled", auditReq(c, config.preloginSecret));
      return { res: c.body(null, 204), failed: false };
    });
  });

  return app;
}
