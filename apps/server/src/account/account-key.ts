import { and, eq, isNull } from "drizzle-orm";
import { sessions, users } from "../db/schema.js";
import type { Tx } from "../vault/revision.js";

/**
 * Why a personal write under account-key version `sent` is refused, or null when it is under the `current` one.
 * Apps from before versions existed send none: right only while the account still has its first key.
 */
export function accountKeyRefusal(
  current: number,
  sent: number | undefined,
): { status: 409 | 426; code: "account_key_changed" | "upgrade_required"; message: string } | null {
  if ((sent ?? 1) === current) return null;
  return sent === undefined
    ? { status: 426, code: "upgrade_required", message: "Your vault was re-encrypted; update this app to make changes" }
    : { status: 409, code: "account_key_changed", message: "Your vault was re-encrypted on another device; sign in again" };
}

/** Thrown (and answered 409 by the routes' error handlers) when the account changed after its password was checked. */
export class AccountChanged extends Error {
  constructor() {
    super("The account changed meanwhile");
  }
}
export const ACCOUNT_CHANGED = "Your account was changed at the same time. Try again.";

type Checked = Pick<
  typeof users.$inferSelect,
  "id" | "authHash" | "recoveryAuthHash" | "wrappedAccountKey" | "wrappedAccountKeyRecovery" | "totpLoginSecretEnc" | "accountKeyVersion"
>;

/**
 * Locks the user row and makes sure it still holds what the request was checked against (`u`, read before the
 * Argon2 work): the password, the recovery key, 2FA and the account key. Every write of credentials, and every new
 * session, starts with this in its transaction, so two of them can't interleave: a password change can't put the
 * old account key back after a re-encryption, and a sign-in with the old password can't outlive its change.
 */
export async function lockUnchanged(tx: Tx, u: Checked, sessionId?: string): Promise<void> {
  const [cur] = await tx
    .select({
      authHash: users.authHash,
      recoveryAuthHash: users.recoveryAuthHash,
      wrappedAccountKey: users.wrappedAccountKey,
      wrappedAccountKeyRecovery: users.wrappedAccountKeyRecovery,
      totpLoginSecretEnc: users.totpLoginSecretEnc,
      accountKeyVersion: users.accountKeyVersion,
      deletedAt: users.deletedAt,
    })
    .from(users)
    .where(eq(users.id, u.id))
    .for("no key update");
  const same =
    !!cur &&
    cur.deletedAt === null &&
    cur.authHash === u.authHash &&
    cur.recoveryAuthHash === u.recoveryAuthHash &&
    cur.wrappedAccountKey === u.wrappedAccountKey &&
    cur.wrappedAccountKeyRecovery === u.wrappedAccountKeyRecovery &&
    cur.totpLoginSecretEnc === u.totpLoginSecretEnc &&
    cur.accountKeyVersion === u.accountKeyVersion;
  if (!same) throw new AccountChanged();
  if (sessionId === undefined) return;
  // The calling session, again under the user row lock: `u` may have been read after a change on another device
  // (a re-encryption) that signed this one out, and then matches the row while the request was built against the
  // old one, e.g. a password change wrapping the old account key.
  const [s] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)));
  if (!s) throw new AccountChanged();
}
