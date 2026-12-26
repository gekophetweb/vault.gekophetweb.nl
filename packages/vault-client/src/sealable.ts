import { VaultError, canSealTo } from "@vault/core";

/** VaultError code: a member's encryption key is one nothing can be sealed to. */
export const MEMBER_KEY_UNUSABLE = "member_key_unusable";

/**
 * Throws, by name, for a member whose encryption key can't be used: the team key can't be given to them, so while they are in
 * the team it can't change either (security review 2026-12-26, tenth round).
 */
export function assertSealable(publicKey: Uint8Array, who: string): void {
  if (canSealTo(publicKey)) return;
  throw new VaultError(
    MEMBER_KEY_UNUSABLE,
    `The encryption key of ${who} can't be used, so the team key can't be given to them. Ask them to re-encrypt their vault, or remove them from the team.`,
  );
}
