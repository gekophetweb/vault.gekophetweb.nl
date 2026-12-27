import { REMOVED_BACK_MESSAGE, REMOVED_MEMBER_BACK } from "./rotation.js";
import { ROSTER_UNTRUSTED } from "./roster-trust.js";
import { TEAM_KEY_ANCHOR_MISMATCH, TEAM_KEY_UNTRUSTED, TEAM_TRUST_CONFLICT } from "./team-space.js";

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
export function teamWarnings(t: { lastError?: { code: string; message: string } | null; removedBack?: readonly string[] }): string[] {
  const own = t.lastError && isTeamWarning(t.lastError) ? [t.lastError.message] : [];
  return t.removedBack?.length && t.lastError?.code !== REMOVED_MEMBER_BACK ? [...own, REMOVED_BACK_MESSAGE] : own;
}
