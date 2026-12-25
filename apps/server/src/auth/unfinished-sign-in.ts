import { and, eq, exists, gt, isNotNull, isNull, lte, notExists, or, sql } from "drizzle-orm";
import type { AppDeps } from "../app.js";
import { auditIn, type AuditReq } from "../audit.js";
import type { Db } from "../db/client.js";
import { auditLog, loginKnownNetworks, users } from "../db/schema.js";
import type { Mailer } from "../mail/mailer.js";
import { KNOWN_NETWORK_DAYS } from "../security/lockout.js";

/**
 * Sign-ins, and account changes behind a session, with the right master password that stop at the 2FA code. Someone who had the password learned there that it is
 * right, and the owner never heard of it (security review 2026-12-25, eighth round). An honest sign-in on a new device
 * passes here too, just before the code is typed: so each is logged, and mailed only when no sign-in from that network
 * followed. That is looked at every few minutes from the activity log, so a restart loses nothing.
 */
export const CODE_WAIT_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

/** The networks the owner uses: signed in from lately, and no device there was signed out since (see mailAgainFor). */
const knownSince = (now: Date) =>
  and(eq(loginKnownNetworks.mailAgain, false), gt(loginKnownNetworks.lastOkAt, new Date(now.getTime() - KNOWN_NETWORK_DAYS * DAY_MS)));

/** Logs one. `detail` is the network (LockKeys.pair) when the owner doesn't use it: the ones that may be mailed. */
export async function codeMissing(deps: AppDeps, userId: string, req: AuditReq, pair: string): Promise<void> {
  const known = await deps.db.orm
    .select({ pair: loginKnownNetworks.pairHash })
    .from(loginKnownNetworks)
    .where(and(eq(loginKnownNetworks.pairHash, pair), knownSince(deps.clock())));
  await auditIn(deps.db.orm, userId, "login_code_missing", req, undefined, known.length > 0 ? undefined : { detail: pair });
}

/** The code came after all, from the same network `pair`: what `codeMissing` logged there needs no mail. */
export async function codeGiven(deps: AppDeps, userId: string, pair: string): Promise<void> {
  await deps.db.orm
    .update(auditLog)
    .set({ detail: null })
    .where(and(eq(auditLog.userId, userId), eq(auditLog.event, "login_code_missing"), eq(auditLog.detail, pair)));
}

/** Mails the owners of the sign-ins that never got past the code, each at most once a day. */
export async function mailUnfinishedSignIns(db: Db, mailer: Mailer, now: Date): Promise<void> {
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const mailedLongAgo = or(isNull(users.totpPromptMailedAt), lte(users.totpPromptMailedAt, dayAgo));
  const unfinished = db.orm
    .select({ one: sql`1` })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.userId, users.id),
        eq(auditLog.event, "login_code_missing"),
        isNotNull(auditLog.detail),
        lte(auditLog.createdAt, new Date(now.getTime() - CODE_WAIT_MS)),
        // Two days: one that came right after a mail is still there when the next may go out.
        gt(auditLog.createdAt, new Date(now.getTime() - 2 * DAY_MS)),
        // Not what the last mail was about already.
        or(isNull(users.totpPromptMailedAt), sql`${auditLog.createdAt} > ${users.totpPromptMailedAt} - interval '${sql.raw(String(CODE_WAIT_MS / 1000))} seconds'`),
        // A sign-in from there made it a network the owner uses.
        notExists(
          db.orm
            .select({ one: sql`1` })
            .from(loginKnownNetworks)
            .where(and(eq(loginKnownNetworks.pairHash, auditLog.detail), knownSince(now))),
        ),
      ),
    );
  // Claimed and looked up in one statement: two checks at once mail once.
  const owners = await db.orm
    .update(users)
    .set({ totpPromptMailedAt: now })
    .where(and(isNull(users.deletedAt), mailedLongAgo, exists(unfinished)))
    .returning({ email: users.email });
  for (const { email } of owners) {
    try {
      await mailer.send(
        email,
        "Someone entered your master password",
        "Someone entered your master password on a network your vault isn't used from, but didn't get further: the two-factor code was missing or wrong. Nothing was opened or changed.\n\nIf this was you, you can ignore this message. If it wasn't, someone knows your master password: sign in and change it under Settings > Security, and never give your two-factor code to anyone who asks for it.",
      );
    } catch (err) {
      console.error("mail send failed:", err instanceof Error ? err.name : "unknown");
    }
  }
}
