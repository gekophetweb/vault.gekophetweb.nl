import { createHmac } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { v7 as uuidv7 } from "uuid";
import * as S from "@vault/api-client";
import { DEFAULT_KDF, type KdfParams } from "@vault/core";
import type { AppDeps } from "../app.js";
import { audit, auditReq, clientIp } from "../audit.js";
import { emailTokens, sessions, userKeys, users } from "../db/schema.js";
import { BadBody, fail, lockedResponse, parseBody } from "../http.js";
import { DEFAULT_RATE_LIMITS, ipRateLimit } from "../security/rate-limit.js";
import { clearAttempts, lockKeys, releaseAttempts, reserveAttempts } from "../security/lockout.js";
import { checkNewMaterial, normEmail } from "../account/routes.js";
import { verifyLoginTotp } from "../account/two-factor.js";
import { requireAuth, type AuthEnv } from "./middleware.js";
import { dummyHash, hashSecret, verifySecret } from "./password.js";
import {
  EMAIL_TOKEN_TTL_MS,
  REFRESH_GRACE_MS,
  SESSION_TTL_MS,
  hashToken,
  makeRefreshToken,
  newToken,
  parseRefreshToken,
  signAccessToken,
} from "./tokens.js";

const emailEq = (email: string) => eq(sql`lower(${users.email})`, email);
const isUniqueViolation = (e: unknown): boolean =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === "23505";

export function authRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { config, db } = deps;
  const app = new Hono<AuthEnv>();
  const limits = {
    prelogin: { ...DEFAULT_RATE_LIMITS.prelogin, ...deps.rateLimits?.prelogin },
    login: { ...DEFAULT_RATE_LIMITS.login, ...deps.rateLimits?.login },
    register: { ...DEFAULT_RATE_LIMITS.register, ...deps.rateLimits?.register },
  };

  app.onError((err, c) => {
    if (err instanceof BadBody) return fail(c, 400, "validation", err.message);
    console.error("auth route error:", err instanceof Error ? err.name : "unknown");
    return c.json({ code: "internal", message: "Internal error" }, 500);
  });

  /** Mail failures must not change the response (that would reveal state); log the error name only. */
  async function sendMail(to: string, subject: string, text: string): Promise<void> {
    try {
      await deps.mailer.send(to, subject, text);
    } catch (err) {
      console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
    }
  }

  /** Creates a 24 h single-use verification token and mails the link. */
  async function sendVerification(userId: string, email: string): Promise<void> {
    const token = newToken();
    await db.orm.insert(emailTokens).values({
      userId,
      tokenHash: hashToken(token),
      purpose: "verify",
      expiresAt: new Date(deps.clock().getTime() + EMAIL_TOKEN_TTL_MS),
    });
    await sendMail(
      email,
      "Verify your email address",
      `Welcome to your vault. Confirm your email address within 24 hours:\n\n${config.appOrigin}/verify?token=${token}\n\nIf you did not create an account, ignore this message.`,
    );
  }

  app.post("/register", ipRateLimit("register", limits.register, deps.clock), async (c) => {
    const b = await parseBody(c, S.RegisterRequest);
    const bad = checkNewMaterial(deps, b);
    if (bad) return fail(c, 400, "validation", bad);
    const email = normEmail(b.email);

    // Hash up front so every branch takes about as long as a fresh registration.
    const [authHash, recoveryAuthHash] = await Promise.all([hashSecret(b.authKey), hashSecret(b.recoveryAuth)]);
    const creds = {
      kdfParams: b.kdf,
      kdfSalt: b.salt,
      authHash,
      wrappedAccountKey: b.wrappedAccountKey,
      wrappedAccountKeyRecovery: b.wrappedAccountKeyRecovery,
      recoveryAuthHash,
    };

    const [existing] = await db.orm
      .select({ id: users.id, verified: users.emailVerifiedAt })
      .from(users)
      .where(emailEq(email))
      .limit(1);
    let userId: string | undefined;
    if (!existing) {
      try {
        userId = await db.orm.transaction(async (tx) => {
          const [row] = await tx
            .insert(users)
            .values({ email, ...creds })
            .returning({ id: users.id });
          if (row && b.keys) await tx.insert(userKeys).values({ userId: row.id, ...b.keys });
          return row?.id;
        });
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
      }
    } else if (!existing.verified) {
      // Whoever registered first could be a squatter, so a new attempt takes the account over and
      // voids the old links. Nothing can be logged in yet (login needs a verified email).
      const now = deps.clock();
      const tookOver = await db.orm.transaction(async (tx) => {
        const updated = await tx
          .update(users)
          .set(creds)
          .where(and(eq(users.id, existing.id), isNull(users.emailVerifiedAt)))
          .returning({ id: users.id });
        // The victim verified after the check above: leave their keys and tokens alone.
        if (updated.length === 0) return false;
        // The takeover replaces the account key, so the old keypair (wrapped under it) goes too.
        await tx.delete(userKeys).where(eq(userKeys.userId, existing.id));
        if (b.keys) await tx.insert(userKeys).values({ userId: existing.id, ...b.keys });
        await tx
          .update(emailTokens)
          .set({ usedAt: now })
          .where(
            and(eq(emailTokens.userId, existing.id), eq(emailTokens.purpose, "verify"), isNull(emailTokens.usedAt)),
          );
        return true;
      });
      if (tookOver) userId = existing.id;
    }
    if (userId) {
      await sendVerification(userId, email);
    } else {
      await sendMail(
        email,
        "You already have an account",
        `Someone tried to register ${email}, but you already have an account. Sign in instead, or use your recovery key if you forgot your password.\n\nIf this was not you, you can ignore this message.`,
      );
    }
    return c.json({}, 201);
  });

  // An unknown, expired, used or already-verified-account token all give 400: tokens are single-use
  // and a verified account never needs another one.
  // The login key of the sign-up must come with the link: someone who re-registered a pending email
  // can't have its owner confirm their account. A wrong key leaves the link usable (typos).
  app.post("/verify-email", ipRateLimit("verify-email", limits.login, deps.clock), async (c) => {
    const { token, authKey } = await parseBody(c, S.VerifyEmailRequest);
    const now = deps.clock();
    const [pending] = await db.orm
      .select({ authHash: users.authHash })
      .from(emailTokens)
      .innerJoin(users, eq(users.id, emailTokens.userId))
      .where(
        and(
          eq(emailTokens.tokenHash, hashToken(token)),
          eq(emailTokens.purpose, "verify"),
          isNull(emailTokens.usedAt),
          gt(emailTokens.expiresAt, now),
          isNull(users.emailVerifiedAt),
        ),
      )
      .limit(1);
    if (!pending) return fail(c, 400, "validation", "Invalid or expired verification link");
    if (!(await verifySecret(pending.authHash, authKey))) {
      return fail(c, 401, "invalid_credentials", "This password doesn't belong to this sign-up");
    }
    const ok = await db.orm.transaction(async (tx) => {
      const [row] = await tx
        .update(emailTokens)
        .set({ usedAt: now })
        .where(
          and(
            eq(emailTokens.tokenHash, hashToken(token)),
            eq(emailTokens.purpose, "verify"),
            isNull(emailTokens.usedAt),
            gt(emailTokens.expiresAt, now),
          ),
        )
        .returning({ userId: emailTokens.userId });
      if (!row) return false;
      await tx
        .update(users)
        .set({ emailVerifiedAt: now })
        .where(and(eq(users.id, row.userId), isNull(users.emailVerifiedAt)));
      return true;
    });
    if (!ok) return fail(c, 400, "validation", "Invalid or expired verification link");
    return c.body(null, 204);
  });

  app.post("/prelogin", ipRateLimit("prelogin", limits.prelogin, deps.clock), async (c) => {
    const { email: raw } = await parseBody(c, S.PreloginRequest);
    const email = normEmail(raw);
    const [u] = await db.orm
      .select({ kdf: users.kdfParams, salt: users.kdfSalt })
      .from(users)
      .where(and(emailEq(email), isNull(users.deletedAt)))
      .limit(1);
    if (u) return c.json({ kdf: u.kdf as KdfParams, salt: u.salt });
    // Deterministic fake salt: the same unknown email always gets the same answer.
    const salt = createHmac("sha256", config.preloginSecret).update(email).digest().subarray(0, 16);
    return c.json({ kdf: { ...DEFAULT_KDF }, salt: salt.toString("base64url") });
  });

  app.post("/login", ipRateLimit("login", limits.login, deps.clock), async (c) => {
    const b = await parseBody(c, S.LoginRequest);
    const email = normEmail(b.email);
    const keys = lockKeys(config.preloginSecret, email, clientIp(c));

    // Before any Argon2 work: refuses while locked, otherwise counts this attempt up front, per
    // email and network and per email. Keyed by email (known or not) so a lock reveals nothing.
    const reserved = await reserveAttempts(db, keys, deps.clock());
    if ("locked" in reserved) return lockedResponse(c, reserved.locked);
    const release = () => releaseAttempts(db, reserved.held);

    const [u] = await db.orm
      .select()
      .from(users)
      .where(and(emailEq(email), isNull(users.deletedAt)))
      .limit(1);
    // Unknown email: verify against a dummy hash so timing does not reveal the account.
    const valid = await verifySecret(u ? u.authHash : await dummyHash(), b.authKey);
    const req = auditReq(c, config.preloginSecret);
    if (!u || !valid) {
      if (u) await audit(db, u.id, "login_failed", req);
      return fail(c, 401, "invalid_credentials", "Invalid email or password");
    }
    if (!u.emailVerifiedAt) {
      await release();
      return fail(c, 403, "email_unverified", "Verify your email address first");
    }

    // Only reachable with the right authKey, so these answers do not help enumerate accounts.
    if (u.totpLoginSecretEnc) {
      if (b.totpCode === undefined) {
        await release(); // asking for the code is not a failed attempt
        return fail(c, 401, "totp_required", "Two-factor code required");
      }
      const ok = await verifyLoginTotp(deps, { ...u, totpLoginSecretEnc: u.totpLoginSecretEnc }, b.totpCode);
      if (!ok) {
        await audit(db, u.id, "login_failed", req);
        return fail(c, 401, "totp_invalid", "Invalid two-factor code");
      }
    }
    await clearAttempts(db, keys);

    const now = deps.clock();
    const sessionId = uuidv7();
    const refresh = makeRefreshToken(sessionId);
    await db.orm.insert(sessions).values({
      id: sessionId,
      userId: u.id,
      deviceName: b.deviceName,
      deviceType: b.deviceType,
      refreshTokenHash: refresh.hash,
      createdAt: now,
      lastSeenAt: now,
    });
    await audit(db, u.id, "login", req);
    const [k] = await db.orm
      .select({
        publicKey: userKeys.publicKey,
        privateKeyEnc: userKeys.privateKeyEnc,
        signPublicKey: userKeys.signPublicKey,
        signPrivateKeyEnc: userKeys.signPrivateKeyEnc,
        keySig: userKeys.keySig,
      })
      .from(userKeys)
      .where(eq(userKeys.userId, u.id))
      .limit(1);
    return c.json({
      accessToken: await signAccessToken(config, now, { userId: u.id, sessionId }),
      refreshToken: refresh.token,
      kdf: u.kdfParams as KdfParams,
      salt: u.kdfSalt,
      wrappedAccountKey: u.wrappedAccountKey,
      userId: u.id,
      keys: k
        ? {
            publicKey: k.publicKey,
            privateKeyEnc: k.privateKeyEnc,
            ...(k.signPublicKey && k.signPrivateKeyEnc && k.keySig
              ? { signPublicKey: k.signPublicKey, signPrivateKeyEnc: k.signPrivateKeyEnc, keySig: k.keySig }
              : {}),
          }
        : null,
    });
  });

  app.post("/refresh", async (c) => {
    const { refreshToken } = await parseBody(c, S.RefreshRequest);
    const now = deps.clock();
    const denied = () => fail(c, 401, "unauthorized", "Session expired");
    // Another request (another tab) rotated this token a moment ago: not a logout, re-read the tokens.
    const superseded = () => fail(c, 409, "refresh_superseded", "This refresh token was just rotated by another request");
    const parsed = parseRefreshToken(refreshToken);
    if (!parsed) return denied();
    const { sessionId, hash: h } = parsed;

    const [cur] = await db.orm.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!cur || cur.revokedAt || cur.createdAt.getTime() + SESSION_TTL_MS <= now.getTime()) return denied();

    if (h === cur.refreshTokenHash) {
      const next = makeRefreshToken(sessionId);
      const rotated = await db.orm
        .update(sessions)
        .set({ refreshTokenHash: next.hash, prevRefreshTokenHash: h, rotatedAt: now, lastSeenAt: now })
        .where(and(eq(sessions.id, sessionId), eq(sessions.refreshTokenHash, h), isNull(sessions.revokedAt)))
        .returning({ id: sessions.id });
      // Lost a concurrent rotation of the same token: the other request won, nothing to revoke.
      if (rotated.length === 0) return superseded();
      return c.json({
        accessToken: await signAccessToken(config, now, { userId: cur.userId, sessionId }),
        refreshToken: next.token,
      });
    }

    // The token just replaced, presented again within the grace window: a benign concurrent refresh.
    if (cur.prevRefreshTokenHash === h && cur.rotatedAt && now.getTime() - cur.rotatedAt.getTime() < REFRESH_GRACE_MS) {
      return superseded();
    }

    // Anything else (an older token, the previous one after the window, a wrong secret): assume theft.
    await db.orm
      .update(sessions)
      .set({ revokedAt: now })
      .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)));
    await audit(db, cur.userId, "session_revoked", auditReq(c, config.preloginSecret));
    return denied();
  });

  app.post("/logout", requireAuth(deps), async (c) => {
    await db.orm
      .update(sessions)
      .set({ revokedAt: deps.clock() })
      .where(and(eq(sessions.id, c.get("sessionId")), isNull(sessions.revokedAt)));
    await audit(db, c.get("userId"), "session_revoked", auditReq(c, config.preloginSecret));
    return c.body(null, 204);
  });

  return app;
}
