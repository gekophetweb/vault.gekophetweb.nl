/**
 * Codes a sign-in fails with when it needs an answer first (KeyChangeAnswer). Written out, because a screen doesn't
 * load @vault/vault-client; key-question.test.ts holds them to its constants.
 */
export const KEY_WENT_BACK = "account_key_went_back";
export const OLD_PASSWORD_NEEDED = "old_password_needed";
/** Under the master password on the sign-in screen (the shared one's text). */
export const PASSWORD_PER_SERVER =
  "Use a master password you don't use for another Vault server or region: whoever runs that one could sign in to this account with it.";
