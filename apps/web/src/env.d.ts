/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "true": signed member lists on (release B). Set at build time; unset in release A builds. */
  readonly VITE_SIGNED_ROSTERS?: string;
  /** "1" or "true": an account-key change replaces the signing key too. Unset: off. */
  readonly VITE_ROTATE_SIGN_KEY?: string;
}
