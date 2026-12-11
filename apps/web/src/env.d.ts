/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "true": signed member lists on (release B). Set at build time; unset in release A builds. */
  readonly VITE_SIGNED_ROSTERS?: string;
}
