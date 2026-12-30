import { MAX_PASSWORD_HISTORY, forkedSave, olderSave, type ItemPayload } from "@vault/core";

/**
 * Whether `lost`, which goes for the save `won`, has a password that `won` never had: every save keeps the one it replaces
 * in the history. So `won` wasn't built on it: one of the two was made on an older copy, which a device had put over junk
 * (security audit 2026-12-27, twelfth round).
 */
export const missesPassword = (won: ItemPayload, lost: ItemPayload): boolean =>
  !!lost.password && lost.password !== won.password && !won.passwordHistory.some((h) => h.password === lost.password);

/** As above, for a held save that a later one replaces: with a full history it may just have been changed that often since. */
export const missesHeld = (served: ItemPayload, held: ItemPayload): boolean =>
  served.passwordHistory.length < MAX_PASSWORD_HISTORY && missesPassword(served, held);

/**
 * Whether `held` may not go for `served` without a word: it is a later save, or another one with the same count, or
 * `served` wasn't built on it.
 */
export function losesSave(held: ItemPayload, served: ItemPayload): boolean {
  try {
    return olderSave(held, served) || forkedSave(held, served) || missesHeld(served, held);
  } catch {
    return true; // can't be compared (see Vault.judge)
  }
}
