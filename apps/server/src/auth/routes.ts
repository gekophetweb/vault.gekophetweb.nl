import { createHmac } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import type { z } from "zod";
import * as S from "@vault/api-client";
import { DEFAULT_KDF, KdfParamsError, assertKdfParams, type KdfParams } from "@vault/core";
import type { AppDeps } from "../app.js";
import { audit, auditReq } from "../audit.js";
import { emailTokens, sessions, users } from "../db/schema.js";
import { requireAuth, type AuthEnv } from "./middleware.js";
import { dummyHash, hashSecret, verifySecret } from "./password.js";
import { EMAIL_TOKEN_TTL_MS, SESSION_TTL_MS, hashToken, newToken, signAccessToken } from "./tokens.js";

type ErrCode = (typeof S.API_ERROR_CODES)[number];
const fail = (c: Context, status: 400 | 401 | 403, code: ErrCode, message: string) =>
  c.json({ code, message }, status);

class BadBody extends Error {}

/** Validates the JSON body with a shared schema. Never echoes values back (they may be secrets). */
async function parseBody<S extends z.ZodTypeAny>(c: Context, schema: S): Promise<z.infer<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new BadBody("Invalid JSON body");
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    const paths = [...new Set(r.error.issues.map((i) => i.path.join(".") || "body"))];
    throw new BadBody(`Invalid request: ${paths.join(", ")}`);
  }
  return r.data;
}

const normEmail = (e: string): string => e.trim().toLowerCase();
const emailEq = (email: string) => eq(sql`lower(${users.email})`, email);
const isUniqueViolation = (e: unknown): boolean =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === "23505";

export function authRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { config, db } = deps;
  const app = new Hono<AuthEnv>();

  app.onError((err, c) => {
    if (err instanceof BadBody) return fail(c, 400, "validation", err.message);
    console.error("auth route error:", err instanceof Error ? err.name : "unknown");
    return c.json({ code: "network", message: "Internal error" }, 500);
  });

  /** Creates and mails a 24 h single-use verification link. */
  async function sendVerification(userId: string, email: string): Promise<void> {
    const token = newToken();
    await db.orm.insert(emailTokens).values({
      userId,
      tokenHash: hashToken(token),
      purpose: "verify",
      expiresAt: new Date(deps.clock().getTime() + EMAIL_TOKEN_TTL_MS),
    });
    await deps.mailer.send(
      email,
      "Verify your email address",
      `Welcome to your vault. Confirm your email address within 24 hours:\n\n${config.appOrigin}/verify?token=${token}\n\nIf you did not create an account, ignore this message.`,
    );
  }

  app.post("/register", async (c) => {
    const b = await parseBody(c, S.RegisterRequest);
    try {
      assertKdfParams(b.kdf, config.kdfMin);
    } catch (e) {
      if (e instanceof KdfParamsError) return fail(c, 400, "validation", e.message);
      throw e;
    }
    const saltBytes = Buffer.from(b.salt, "base64url");
    if (!/^[A-Za-z0-9_-]+$/.test(b.salt) || saltBytes.length < 16) {
      return fail(c, 400, "validation", "Invalid request: salt");
    }
    const email = normEmail(b.email);

    // Hash up front so a duplicate takes as long as a fresh registration.
    const [authHash, recoveryAuthHash] = await Promise.all([hashSecret(b.authKey), hashSecret(b.recoveryAuth)]);

    const [existing] = await db.orm.select({ id: users.id }).from(users).where(emailEq(email)).limit(1);
    let created: { id: string } | undefined;
    if (!existing) {
      try {
        [created] = await db.orm
          .insert(users)
          .values({
            email,
            kdfParams: b.kdf,
            kdfSalt: b.salt,
            authHash,
            wrappedAccountKey: b.wrappedAccountKey,
            wrappedAccountKeyRecovery: b.wrappedAccountKeyRecovery,
            recoveryAuthHash,
          })
          .returning({ id: users.id });
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
      }
    }
    if (created) {
      await sendVerification(created.id, email);
    } else {
      await deps.mailer.send(
        email,
        "You already have an account",
        `Someone tried to register ${email}, but you already have an account. Sign in instead, or use your recovery key if you forgot your password.\n\nIf this was not you, you can ignore this message.`,
      );
    }
    return c.json({}, 201);
  });

  app.post("/verify-email", async (c) => {
    const { token } = await parseBody(c, S.VerifyEmailRequest);
    const now = deps.clock();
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

  app.post("/prelogin", async (c) => {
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

  app.post("/login", async (c) => {
    const b = await parseBody(c, S.LoginRequest);
    const email = normEmail(b.email);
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
    if (!u.emailVerifiedAt) return fail(c, 403, "email_unverified", "Verify your email address first");

    const now = deps.clock();
    const refreshToken = newToken();
    const [session] = await db.orm
      .insert(sessions)
      .values({
        userId: u.id,
        deviceName: b.deviceName,
        deviceType: b.deviceType,
        refreshTokenHash: hashToken(refreshToken),
        createdAt: now,
        lastSeenAt: now,
      })
      .returning({ id: sessions.id });
    await audit(db, u.id, "login", req);
    return c.json({
      accessToken: await signAccessToken(config, now, { userId: u.id, sessionId: session!.id }),
      refreshToken,
      kdf: u.kdfParams as KdfParams,
      salt: u.kdfSalt,
      wrappedAccountKey: u.wrappedAccountKey,
      userId: u.id,
    });
  });

  app.post("/refresh", async (c) => {
    const { refreshToken } = await parseBody(c, S.RefreshRequest);
    const now = deps.clock();
    const h = hashToken(refreshToken);
    const denied = () => fail(c, 401, "unauthorized", "Session expired");

    const [cur] = await db.orm.select().from(sessions).where(eq(sessions.refreshTokenHash, h)).limit(1);
    if (cur) {
      if (cur.revokedAt || cur.createdAt.getTime() + SESSION_TTL_MS <= now.getTime()) return denied();
      const next = newToken();
      const rotated = await db.orm
        .update(sessions)
        .set({ refreshTokenHash: hashToken(next), prevRefreshTokenHash: h, lastSeenAt: now })
        .where(and(eq(sessions.id, cur.id), eq(sessions.refreshTokenHash, h), isNull(sessions.revokedAt)))
        .returning({ id: sessions.id });
      if (rotated.length === 0) return denied();
      return c.json({
        accessToken: await signAccessToken(config, now, { userId: cur.userId, sessionId: cur.id }),
        refreshToken: next,
      });
    }

    // A previously rotated token: someone holds a stale copy, so kill the whole session.
    const [reused] = await db.orm
      .select({ id: sessions.id, userId: sessions.userId, revokedAt: sessions.revokedAt })
      .from(sessions)
      .where(eq(sessions.prevRefreshTokenHash, h))
      .limit(1);
    if (reused && !reused.revokedAt) {
      await db.orm.update(sessions).set({ revokedAt: now }).where(eq(sessions.id, reused.id));
      await audit(db, reused.userId, "session_revoked", auditReq(c, config.preloginSecret));
    }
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
