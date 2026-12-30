import { KEYS_LEFT_BEHIND_MESSAGE, REMOVED_BACK_MESSAGE, REMOVED_MEMBER_BACK } from "./rotation.js";
import { ROSTER_UNTRUSTED } from "./roster-trust.js";
import { looksLike, quotedName } from "./shown-name.js";
import { TEAM_KEY_ANCHOR_MISMATCH, TEAM_KEY_UNTRUSTED, TEAM_TRUST_CONFLICT } from "./team-space.js";

/** What the apps call a team of `VaultAccount.closedWarnings`: its name isn't known here. */
export const CLOSED_TEAM_NAME = "A team that isn't shown here";

/**
 * Said where a master password is chosen or typed for a server: with the same address and password on two servers, whoever
 * runs one of them gets a login that works on the other (security audit 2026-12-27, twelfth round).
 */
export const PASSWORD_PER_SERVER =
  "Use a master password you don't use for another Vault server or region: whoever runs that one could sign in to this account with it.";

const WARNINGS: ReadonlySet<string> = new Set([TEAM_KEY_UNTRUSTED, ROSTER_UNTRUSTED, TEAM_KEY_ANCHOR_MISMATCH, TEAM_TRUST_CONFLICT, REMOVED_MEMBER_BACK]);

/**
 * True for a team's error that says someone may be reading along, or that the server showed something false: an app
 * shows it next to a sync error, never instead of one or behind one, or a server could hide it by failing something
 * else (security review 2026-12-23).
 */
export const isTeamWarning = (e: { code: string } | null | undefined): boolean => !!e && WARNINGS.has(e.code);

/**
 * What an app says about a team whatever else is wrong: its warning, and that someone who was removed is a member again. A
 * team shows one error at a time, so that one could be behind any other (security audit 2026-12-27, twelfth round).
 */
export function teamWarnings(t: { lastError?: { code: string; message: string } | null; removedBack?: readonly string[]; renamedFrom?: string; keysLeftBehind?: boolean }): string[] {
  return [
    ...(t.lastError && isTeamWarning(t.lastError) ? [t.lastError.message] : []),
    ...(t.removedBack?.length && t.lastError?.code !== REMOVED_MEMBER_BACK ? [REMOVED_BACK_MESSAGE] : []),
    ...(t.keysLeftBehind ? [KEYS_LEFT_BEHIND_MESSAGE] : []),
    ...(t.renamedFrom !== undefined ? [renamedMessage(t.renamedFrom)] : []),
  ];
}

/** A team got another name: its admin can take that of another team of the user (security audit 2026-12-28, thirteenth round). */
const renamedMessage = (from: string): string =>
  `${looksLike(from) === "" ? "This team had a name that shows nothing until an admin changed it." : `This team was called “${quotedName(from)}” until an admin changed its name.`} Check that it's the team you mean before you save something in it.`;
