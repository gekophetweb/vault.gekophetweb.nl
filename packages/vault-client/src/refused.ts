import { quotedName } from "./shown-name.js";
import type { RefusedChange } from "./vault.js";

/** One of `Vault.refused()` as a list over several vaults shows it: with its vault, by id and as shown (vaultLabel). */
export type RefusedRow = RefusedChange & { vault: string; vaultName: string };

/** How many of them the popup and the phone list at once; the rest is told as a number. */
export const REFUSED_SHOWN = 20;

/**
 * What each app asks before it drops one (security audit 2026-12-27, twelfth round). Someone else in the team can have named
 * the item: a quote in it ended the name, and the rest read as the app's own words (security audit 2026-12-31, sixteenth round).
 */
export const discardQuestion = (r: { name: string | null }): string =>
  `Discard your version of ${r.name === null ? "this" : `"${quotedName(r.name) || "Untitled"}"`}? This device may have the only good copy of it. It can't be undone.`;
