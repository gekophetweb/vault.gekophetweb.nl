import { createHmac } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { and, eq, gt, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { v7 as uuidv7 } from "uuid";
import * as S from "@vault/api-client";
import { DEFAULT_KDF, type KdfParams } from "@vault/core";
import type { AppDeps } from "../app.js";
import { audit, auditReq, auditUnawaited, clientIp } from "../audit.js";
import type { Db } from "../db/client.js";
import { lockOn } from "../db/locks.js";
import { emailTokens, sessions, signupMails, userKeys, users } from "../db/schema.js";
import { BadBody, fail, lockedResponse, parseBody } from "../http.js";
import { DEFAULT_RATE_LIMITS, ipNetwork, ipRateLimit, networkRateLimit } from "../security/rate-limit.js";
import { ACCOUNT_CHANGED, AccountChanged, lockUnchanged } from "../account/account-key.js";
import { clearAttempts, clearFailures, emailHash, lockKeys, lockedFor, releaseAttempts, mailAgainFor, rememberNetwork, reserveAttempt, reserveAttempts } from "../security/lockout.js";
import { accountTotpGate, checkNewMaterial, normEmail } from "../account/routes.js";
import type { Tx } from "../vault/revision.js";
import { requireAuth, type AuthEnv } from "./middleware.js";
import { appName } from "../mail/app-name.js";
import { inChangeTurn, inSignupTurn } from "../security/sync-gate.js";
import { dummyHash, hashSecret, verifySecret } from "./password.js";
import { codeMissing } from "./unfinished-sign-in.js";
import {
  EMAIL_TOKEN_TTL_MS,
  REFRESH_GRACE_MS,
  SESSION_TTL_MS,
  hashToken,
  makeRefreshToken,
  makeSignOutToken,
  newToken,
  parseRefreshToken,
  parseSignOutToken,
  signAccessToken,
} from "./tokens.js";

/** The device name is the client's own words: one plain line, without control or invisible characters (Postgres refuses a NUL). */
const plainDeviceName = (name: string): string =>
  name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim() || "An unnamed device";

const emailEq = (email: string) => eq(sql`lower(${users.email})`, email);

/**
 * Sign-up mails one address gets in a day, in all and asked for from one network. Every later sign-up of an
 * unconfirmed address waits on its own mailed link, so this also bounds how many of those there are: none has to
 * make room for another, and nobody can push out the owner's link.
 */
export const SIGNUP_MAILS_PER_DAY = 25;
export const SIGNUP_MAILS_PER_NETWORK = 5;
/**
 * Past SIGNUP_MAILS_PER_DAY a network that sent this address none today still gets one, up to this many: a few
 * networks can't use up an address's day and keep its owner from ever signing up.
 */
export const SIGNUP_MAILS_HARD_CAP = 50;

/** The network a sign-up comes from, for its mail limits: an IPv4 address, or an IPv6 /48 (a routed site). */
const signupNetwork = ipNetwork;
export const SIGNUP_MAIL_WINDOW_MS = 24 * 3600 * 1000;
/** How long prelogin's answer for unknown emails (the most common KDF) is reused. */
const FAKE_KDF_TTL_MS = 3600 * 1000;

/** How long a sign-in waits for the mail about it. */
const SIGN_IN_MAIL_WAIT_MS = 3000;

/** A later sign-up's credentials, kept on its verify token (email_tokens.pending) until its link is confirmed. */
type PendingSignup = {
  kdfParams: unknown;
  kdfSalt: string;
  authHash: string;
  wrappedAccountKey: string;
  wrappedAccountKeyRecovery: string;
  recoveryAuthHash: string;
  keys?: S.UserKeysDto;
};

export function authRoutes(deps: AppDeps): Hono<AuthEnv> {
  const { config, db } = deps;
  const app = new Hono<AuthEnv>();
  const limits = {
    prelogin: { ...DEFAULT_RATE_LIMITS.prelogin, ...deps.rateLimits?.prelogin },
    login: { ...DEFAULT_RATE_LIMITS.login, ...deps.rateLimits?.login },
    register: { ...DEFAULT_RATE_LIMITS.register, ...deps.rateLimits?.register },
    refresh: { ...DEFAULT_RATE_LIMITS.refresh, ...deps.rateLimits?.refresh },
  };

  app.onError((err, c) => {
    if (err instanceof BadBody) return fail(c, 400, "validation", err.message);
    if (err instanceof AccountChanged) return fail(c, 409, "conflict", ACCOUNT_CHANGED);
    console.error("auth route error:", err instanceof Error ? err.name : "unknown");
    return c.json({ code: "internal", message: "Internal error" }, 500);
  });

  /** Mail failures must not change the response (that would reveal state); log the error name only. */
  async function sendMail(to: string, subject: string, text: string): Promise<boolean> {
    try {
      await deps.mailer.send(to, subject, text);
      return true;
    } catch (err) {
      console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
      return false;
    }
  }

  /**
   * Tells the owner about a sign-in from a network (`pair`) their account hasn't signed in from lately, or not since devices
   * there were signed out. Nothing in it is the client's own text: the name of the device could hold a link, or words that made
   * the mail server refuse the mail. One that couldn't be sent goes out at the next sign-in from there: the network had become a
   * known one, so it never did (security audit 2026-12-29, fifteenth round).
   */
  async function notifyNewSignIn(to: string, deviceType: S.DeviceType, at: Date, why: "new" | "again", pair: string): Promise<void> {
    const sent = await sendMail(
      to,
      "New sign-in to your vault",
      `Your vault was signed in to from a network ${why === "new" ? "it wasn't used from lately" : "where a device was signed out of it before (one by one, or by a changed password or key), or an earlier message like this couldn't be sent"}, with ${appName(deviceType)} at ${at.toISOString().replace("T", " ").slice(0, 16)} UTC. Settings > Devices shows the name it gave itself.\n\nIf this was you, you can ignore this message. If it wasn't, someone has your master password: sign in, change it under Settings > Security, sign out the device under Settings > Devices, and turn on two-factor sign-in.`,
    );
    if (!sent) await mailAgainFor(db.orm, [pair], null).catch((err: unknown) => console.error("mail not noted as unsent:", err instanceof Error ? err.name : "unknown"));
  }

  /**
   * Creates a 24 h single-use verification token. `pending`: the credentials of a later sign-up of the still
   * unverified email, kept on the token until its own link is confirmed (see verify-email).
   */
  async function newVerification(tx: Tx, userId: string, pending?: PendingSignup): Promise<string> {
    const token = newToken();
    await tx.insert(emailTokens).values({
      userId,
      tokenHash: hashToken(token),
      purpose: "verify",
      expiresAt: new Date(deps.clock().getTime() + EMAIL_TOKEN_TTL_MS),
      ...(pending ? { pending } : {}),
    });
    return token;
  }

  /** Counts a sign-up mail to this address against both daily limits; false when one is used up. Holds the address' lock. */
  async function maySendSignupMail(tx: Tx, recipientHash: string, netHash: string, now: Date): Promise<boolean> {
    const since = new Date(now.getTime() - SIGNUP_MAIL_WINDOW_MS);
    const sent = await tx
      .select({ net: signupMails.netHash })
      .from(signupMails)
      .where(and(eq(signupMails.recipientHash, recipientHash), gt(signupMails.sentAt, since)));
    const mine = sent.filter((m) => m.net === netHash).length;
    if (mine >= SIGNUP_MAILS_PER_NETWORK) return false;
    if (sent.length >= SIGNUP_MAILS_PER_DAY && (mine > 0 || sent.length >= SIGNUP_MAILS_HARD_CAP)) return false;
    await tx.insert(signupMails).values({ recipientHash, netHash, sentAt: now });
    return true;
  }

  app.post("/register", ipRateLimit("register", limits.register, deps.clock), networkRateLimit("register", limits.register, deps.clock), async (c) => {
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

    const ip = clientIp(c);
    const recipient = emailHash(config.preloginSecret, `signup\n${email}`);
    const network = emailHash(config.preloginSecret, `signup\n${signupNetwork(ip)}`);
    const out = await inSignupTurn(deps.syncGate!, c, recipient, () => db.orm.transaction(async (tx): Promise<{ link: string } | "has_account" | "no_mail"> => {
      // Sign-ups of one address go one at a time: the mail count and "is there an account" hold until this commits.
      await lockOn(tx, recipient);
      // Over the limit nothing is kept either: a link nobody gets can't be confirmed. The answer says so, whether or not
      // the address has an account (both count alike), so someone signing up doesn't wait for a mail that won't come.
      if (!(await maySendSignupMail(tx, recipient, network, deps.clock()))) return "no_mail";
      // Without its lock first: an account's row can be held for long by its owner's own changes, and a sign-up has
      // nothing to write there (security review 2026-12-25, ninth round).
      const found = () => tx.select({ id: users.id, verified: users.emailVerifiedAt }).from(users).where(emailEq(email));
      const [seen] = await found();
      if (seen?.verified) return "has_account";
      // Locked: its link may be confirmed, or the abandoned sign-up purged, right now.
      const [existing] = seen ? await found().for("update") : [];
      if (existing?.verified) return "has_account";
      if (existing) {
        // Counts as new again: the purge of abandoned sign-ups must not take it from under this one.
        await tx.update(users).set({ createdAt: deps.clock() }).where(eq(users.id, existing.id));
        // Whoever registered first could be a squatter, and so could whoever registers next. Each sign-up gets its
        // own link carrying its own credentials; the first link confirmed with its own login key wins and voids the
        // rest. Nothing is replaced now, so signing up again can't void the owner's link. Nothing can be logged in
        // yet (login needs a verified email).
        return { link: await newVerification(tx, existing.id, { ...creds, ...(b.keys ? { keys: b.keys } : {}) }) };
      }
      const [row] = await tx
        .insert(users)
        .values({ email, ...creds, createdAt: deps.clock() })
        .returning({ id: users.id });
      if (b.keys) await tx.insert(userKeys).values({ userId: row!.id, ...b.keys });
      return { link: await newVerification(tx, row!.id) };
    }));
    if (out instanceof Response) return out;
    if (out === "has_account") {
      await sendMail(
        email,
        "You already have an account",
        `Someone tried to register ${email}, but you already have an account. Sign in instead, or use your recovery key if you forgot your password.\n\nIf this was not you, you can ignore this message.`,
      );
    } else if (out === "no_mail") {
      c.header("Retry-After", String(Math.round(SIGNUP_MAIL_WINDOW_MS / 1000)));
      return fail(c, 429, "mail_limit", "This address got too many sign-up emails today. Try again tomorrow.");
    } else {
      await sendMail(
        email,
        "Verify your email address",
        `Welcome to your vault. Confirm your email address within 24 hours:\n\n${config.appOrigin}/verify?token=${out.link}\n\nIf you did not create an account, ignore this message.`,
      );
    }
    return c.json({}, 201);
  });

  /** The open sign-up a verification link belongs to: its login-key hash and KDF settings. Undefined: no such link. */
  async function openSignup(token: string) {
    const [row] = await db.orm
      .select({ authHash: users.authHash, kdf: users.kdfParams, salt: users.kdfSalt, pending: emailTokens.pending })
      .from(emailTokens)
      .innerJoin(users, eq(users.id, emailTokens.userId))
      .where(
        and(
          eq(emailTokens.tokenHash, hashToken(token)),
          eq(emailTokens.purpose, "verify"),
          isNull(emailTokens.usedAt),
          gt(emailTokens.expiresAt, deps.clock()),
          isNull(users.emailVerifiedAt),
        ),
      )
      .limit(1);
    if (!row) return undefined;
    const signup = (row.pending ?? null) as PendingSignup | null;
    return signup
      ? { signup, authHash: signup.authHash, kdf: signup.kdfParams, salt: signup.kdfSalt }
      : { signup, authHash: row.authHash, kdf: row.kdf, salt: row.salt };
  }

  /**
   * The KDF settings and salt of the sign-up a link belongs to, to derive its login key with. Not prelogin: that
   * answers by address, and several sign-ups of one address each have their own salt. Only for who holds the link.
   */
  // Per address and per network (each answer may run Argon2 or read the database): one network can't keep the
  // server hashing for links it holds.
  const verifyNet = networkRateLimit("verify-email", limits.login, deps.clock);
  app.post("/verify-email/params", ipRateLimit("verify-email-params", limits.login, deps.clock), verifyNet, async (c) => {
    const { token } = await parseBody(c, S.VerifyEmailParamsRequest);
    const open = await openSignup(token);
    if (!open) return fail(c, 400, "validation", "Invalid or expired verification link");
    return c.json({ kdf: open.kdf as KdfParams, salt: open.salt });
  });

  // An unknown, expired, used or already-verified-account token all give 400: tokens are single-use
  // and a verified account never needs another one.
  // The login key of the sign-up must come with the link: someone who re-registered a pending email
  // can't have its owner confirm their account. A wrong key leaves the link usable (typos).
  app.post("/verify-email", ipRateLimit("verify-email", limits.login, deps.clock), verifyNet, async (c) => {
    const { token, authKey } = await parseBody(c, S.VerifyEmailRequest);
    const now = deps.clock();
    const open = await openSignup(token);
    if (!open) return fail(c, 400, "validation", "Invalid or expired verification link");
    const { signup } = open;
    // Wrong passwords per link are counted too, from every network together: a typo or two is fine, a search isn't.
    const linkKey = emailHash(config.preloginSecret, `${hashToken(token)}\nverify-email`);
    if (!(await reserveAttempt(db, linkKey, now))) return lockedResponse(c, (await lockedFor(db, linkKey, now)) ?? 1);
    if (!(await verifySecret(open.authHash, authKey))) {
      return fail(c, 401, "invalid_credentials", "This password doesn't belong to this sign-up");
    }
    await clearFailures(db, linkKey);
    const ok = await db.orm.transaction(async (tx) => {
      // The user row first: two links of one sign-up confirmed at once otherwise each hold their own token and wait
      // on the other's (a deadlock, one 500).
      const [owner] = await tx
        .select({ userId: emailTokens.userId })
        .from(emailTokens)
        .where(and(eq(emailTokens.tokenHash, hashToken(token)), eq(emailTokens.purpose, "verify")))
        .limit(1);
      if (!owner) return false;
      await tx.select({ id: users.id }).from(users).where(eq(users.id, owner.userId)).for("update");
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
      const { keys, ...creds } = signup ?? {};
      const verified = await tx
        .update(users)
        .set({ ...(signup ? creds : {}), emailVerifiedAt: now })
        .where(and(eq(users.id, row.userId), isNull(users.emailVerifiedAt)))
        .returning({ id: users.id });
      if (verified.length === 0) return false;
      if (signup) {
        // This sign-up's account key replaces the first one, so the keypair wrapped under that goes too.
        await tx.delete(userKeys).where(eq(userKeys.userId, row.userId));
        if (keys) await tx.insert(userKeys).values({ userId: row.userId, ...keys });
      }
      // The other sign-ups' links are void now, and no sign-up's wrapped keys stay behind.
      await tx
        .update(emailTokens)
        .set({ usedAt: now, pending: null })
        .where(and(eq(emailTokens.userId, row.userId), eq(emailTokens.purpose, "verify")));
      return row.userId;
    });
    if (!ok) return fail(c, 400, "validation", "Invalid or expired verification link");
    await audit(db, ok, "email_confirmed", auditReq(c, config.preloginSecret));
    return c.body(null, 204);
  });

  /**
   * The KDF an unknown email is answered with: of those the apps have shipped (`shippedKdfs`), the one most confirmed
   * accounts have, not DEFAULT_KDF. Only shipped ones count: anyone can register with settings of their own, and with
   * enough such accounts would otherwise pick the answer and make every ordinary account stand out. Accounts keep
   * the params they were made with, so after a default bump the built-in default would mark every older account as
   * real. With the most common params only the minority (accounts on other params) stands out, and that is the
   * least we can do without inventing params per email (which would change as accounts come and go, itself a tell).
   * Counted at most once an hour, so prelogin can't be used to make the server count all accounts on every request.
   */
  let fakeKdfCache: { at: number; kdf: Promise<KdfParams> } | undefined;
  const fakeKdf = (): Promise<KdfParams> => {
    const now = deps.clock().getTime();
    if (!fakeKdfCache || now - fakeKdfCache.at >= FAKE_KDF_TTL_MS) {
      const kdf = db.orm
        .select({ kdf: users.kdfParams })
        .from(users)
        .where(
          and(
            isNull(users.deletedAt),
            isNotNull(users.emailVerifiedAt),
            or(...config.shippedKdfs.map((k) => sql`${users.kdfParams} = ${JSON.stringify(k)}::text::jsonb`)),
          ),
        )
        .groupBy(users.kdfParams)
        .orderBy(sql`count(*) desc`, sql`${users.kdfParams}::text`)
        .limit(1)
        .then(([row]) => (row ? (row.kdf as KdfParams) : { ...DEFAULT_KDF }));
      fakeKdfCache = { at: now, kdf };
      // A failed count is not kept: the next request tries again.
      kdf.catch(() => {
        if (fakeKdfCache?.kdf === kdf) fakeKdfCache = undefined;
      });
    }
    return fakeKdfCache.kdf;
  };

  app.post("/prelogin", ipRateLimit("prelogin", limits.prelogin, deps.clock), async (c) => {
    const { email: raw } = await parseBody(c, S.PreloginRequest);
    const email = normEmail(raw);
    const [u] = await db.orm
      .select({ kdf: users.kdfParams, salt: users.kdfSalt })
      .from(users)
      // An unconfirmed sign-up is like no account at all: whoever signs someone else's address up would otherwise
      // learn from the salt coming back (or not) whether that address already had one.
      .where(and(emailEq(email), isNull(users.deletedAt), isNotNull(users.emailVerifiedAt)))
      .limit(1);
    if (u) return c.json({ kdf: u.kdf as KdfParams, salt: u.salt });
    // Deterministic fake salt: the same unknown email always gets the same answer. That hides an account from who asks
    // once, not from who keeps asking: a real salt changes with the password, and when the address signs up. An accepted
    // limit (security review 2026-12-25, eighth round): the app needs the real salt before it can prove anything.
    const salt = createHmac("sha256", config.preloginSecret).update(email).digest().subarray(0, 16);
    return c.json({ kdf: await fakeKdf(), salt: salt.toString("base64url") });
  });

  app.post("/login", ipRateLimit("login", limits.login, deps.clock), networkRateLimit("login", limits.login, deps.clock), async (c) => {
    const b = await parseBody(c, S.LoginRequest);
    const email = normEmail(b.email);
    const keys = lockKeys(config.preloginSecret, email, clientIp(c), deps.clock());

    // Before any Argon2 work: refuses while locked, otherwise counts this attempt up front, per
    // email and network and per email. Keyed by email (known or not) so a lock reveals nothing.
    const reserved = await reserveAttempts(db, keys, deps.clock());
    if ("locked" in reserved) return lockedResponse(c, reserved.locked);
    const release = () => releaseAttempts(db, reserved.held);

    const [u] = await db.orm
      .select()
      .from(users)
      // An unconfirmed sign-up answers like an unknown email (see prelogin).
      .where(and(emailEq(email), isNull(users.deletedAt), isNotNull(users.emailVerifiedAt)))
      .limit(1);
    // Unknown email: verify against a dummy hash so timing does not reveal the account.
    const valid = await verifySecret(u ? u.authHash : await dummyHash(), b.authKey);
    const req = auditReq(c, config.preloginSecret);
    if (!u || !valid) {
      if (u) auditUnawaited(db, u.id, "login_failed", req);
      return fail(c, 401, "invalid_credentials", "Invalid email or password");
    }

    // Only reachable with the right authKey, so these answers do not help enumerate accounts.
    if (u.totpLoginSecretEnc) {
      if (b.totpCode === undefined) {
        await release(); // asking for the code is not a failed attempt
        await codeMissing(deps, u.id, req, keys.pair);
        return fail(c, 401, "totp_required", "Two-factor code required");
      }
      const gate = await accountTotpGate(deps, c, u, email, b.totpCode, "login");
      if (gate) {
        if (gate.failed) await audit(db, u.id, "login_failed", req);
        else await release(); // locked: answered without trying the code
        // With a code too, wrong or not looked at: sending any six digits along would otherwise keep it from the owner.
        await codeMissing(deps, u.id, req, keys.pair);
        return gate.res;
      }
    }
    await clearAttempts(db, reserved.held);

    const now = deps.clock();
    const sessionId = uuidv7();
    const refresh = makeRefreshToken(config.jwtSecret, sessionId);
    const deviceName = plainDeviceName(b.deviceName);
    // Only while the account is still what this sign-in was checked against: a password change, 2FA going on or a
    // re-encryption that landed meanwhile signed out every session, and must not miss this one.
    const news = await inChangeTurn(deps.syncGate!, c, u.id, () => db.orm.transaction(async (tx) => {
      await lockUnchanged(tx, u);
      await tx.insert(sessions).values({
        id: sessionId,
        userId: u.id,
        deviceName,
        deviceType: b.deviceType,
        refreshTokenHash: refresh.hash,
        createdAt: now,
        lastSeenAt: now,
        networkHash: keys.pair,
      });
      // This network now signs in for this email: the email-wide lock no longer refuses it (see reserveAttempts). Only
      // with the session: a sign-in that failed here made the network a known one, and the next, real one went out
      // without a mail (security review 2026-12-25, seventh round).
      const network = await rememberNetwork(tx, u.id, keys.pair, now);
      const first = await tx
        .update(users)
        .set({ signedInBefore: true })
        .where(and(eq(users.id, u.id), eq(users.signedInBefore, false)))
        .returning({ id: users.id });
      return first.length > 0 ? null : network;
    }));
    if (news instanceof Response) return news;
    // Tenth review: a sign-in from a network this email hasn't signed in from lately is mailed to the owner (not the
    // account's very first sign-in), so a phished password used elsewhere doesn't go unseen. Only reachable with the
    // right password (and code), so it tells nobody else anything.
    // Not longer than this: with a mail server that hangs, it goes on after the answer.
    if (news) await Promise.race([notifyNewSignIn(u.email, b.deviceType, now, news, keys.pair), setTimeout(SIGN_IN_MAIL_WAIT_MS, undefined, { ref: false })]);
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
      accessToken: await signAccessToken(config, now, { userId: u.id, sessionId, gen: 0 }),
      refreshToken: refresh.token,
      signOutToken: makeSignOutToken(config.jwtSecret, sessionId),
      kdf: u.kdfParams as KdfParams,
      salt: u.kdfSalt,
      wrappedAccountKey: u.wrappedAccountKey,
      accountKeyVersion: u.accountKeyVersion,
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

  app.post("/refresh", ipRateLimit("refresh", limits.refresh, deps.clock), async (c) => {
    const { refreshToken } = await parseBody(c, S.RefreshRequest);
    const now = deps.clock();
    const denied = () => fail(c, 401, "unauthorized", "Session expired");
    // Another request (another tab) rotated this token a moment ago: not a logout, re-read the tokens.
    const superseded = () => fail(c, 409, "refresh_superseded", "This refresh token was just rotated by another request");
    const parsed = parseRefreshToken(config.jwtSecret, refreshToken);
    if (!parsed) return denied();
    const { sessionId, hash: h } = parsed;

    const [cur] = await db.orm.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!cur || cur.revokedAt || cur.createdAt.getTime() + SESSION_TTL_MS <= now.getTime()) return denied();

    if (h === cur.refreshTokenHash) {
      const next = makeRefreshToken(config.jwtSecret, sessionId);
      const rotated = await db.orm
        .update(sessions)
        .set({ refreshTokenHash: next.hash, prevRefreshTokenHash: h, rotatedAt: now, lastSeenAt: now })
        .where(and(eq(sessions.id, sessionId), eq(sessions.refreshTokenHash, h), isNull(sessions.revokedAt)))
        .returning({ gen: sessions.tokenGen });
      // Lost a concurrent rotation of the same token: the other request won, nothing to revoke.
      if (rotated.length === 0) return superseded();
      return c.json({
        accessToken: await signAccessToken(config, now, { userId: cur.userId, sessionId, gen: rotated[0]!.gen }),
        refreshToken: next.token,
        signOutToken: makeSignOutToken(config.jwtSecret, sessionId),
      });
    }

    const previous = cur.prevRefreshTokenHash === h;
    // Neither the current token nor the one just replaced, and not one this server made for the session: a guess.
    // Refused, nothing revoked: the session id is in every access token, expired ones too, so a guessed secret must
    // not be enough to sign the device out.
    if (!previous && !parsed.issued) return denied();

    // The token just replaced, presented again within the grace window: a benign concurrent refresh.
    if (previous && cur.rotatedAt && now.getTime() - cur.rotatedAt.getTime() < REFRESH_GRACE_MS) return superseded();

    // A real secret used twice: the one just replaced after the window, or an older one (someone rotated it twice
    // to hide the reuse). Assume theft.
    await db.orm
      .update(sessions)
      .set({ revokedAt: now })
      .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)));
    await audit(db, cur.userId, "session_revoked", auditReq(c, config.preloginSecret));
    return denied();
  });

  /** Ends the session its sign-out token names (makeSignOutToken): nothing else, so no sign-in is needed. */
  app.post("/end-session", ipRateLimit("end-session", limits.refresh, deps.clock), async (c) => {
    const { signOutToken } = await parseBody(c, S.EndSessionRequest);
    const sessionId = parseSignOutToken(config.jwtSecret, signOutToken);
    if (!sessionId) return fail(c, 401, "unauthorized", "Unknown session");
    const [ended] = await db.orm
      .update(sessions)
      .set({ revokedAt: deps.clock() })
      .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)))
      .returning({ userId: sessions.userId });
    if (ended) await audit(db, ended.userId, "session_revoked", auditReq(c, config.preloginSecret));
    return c.body(null, 204);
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

/**
 * Verification links that were used or ran out, with the wrapped keys of the sign-ups on them, and accounts whose
 * last link ran out unconfirmed (nothing was ever stored in those: signing in needs a confirmed address).
 */
export async function purgeSignups(db: Db, now: Date): Promise<void> {
  const at = sql`${now.toISOString()}::timestamptz`;
  await db.orm.delete(emailTokens).where(or(isNotNull(emailTokens.usedAt), lte(emailTokens.expiresAt, now)));
  // In one statement, the row locked by its delete: a sign-up that adds a link now either lands first or starts anew.
  await db.orm.delete(users).where(
    sql`${users.emailVerifiedAt} is null and ${users.createdAt} < ${at} - interval '1 day'
      and not exists (select 1 from ${emailTokens} t where t.user_id = ${users.id})`,
  );
  await db.orm.delete(signupMails).where(lte(signupMails.sentAt, new Date(now.getTime() - SIGNUP_MAIL_WINDOW_MS)));
}
