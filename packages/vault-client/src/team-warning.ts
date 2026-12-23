import { ROSTER_UNTRUSTED } from "./roster-trust.js";
import { TEAM_KEY_ANCHOR_MISMATCH, TEAM_KEY_UNTRUSTED, TEAM_TRUST_CONFLICT } from "./team-space.js";

const WARNINGS: ReadonlySet<string> = new Set([TEAM_KEY_UNTRUSTED, ROSTER_UNTRUSTED, TEAM_KEY_ANCHOR_MISMATCH, TEAM_TRUST_CONFLICT]);

/**
 * True for a team's error that says someone may be reading along, or that the server showed something false: an app
 * shows it next to a sync error, never instead of one or behind one, or a server could hide it by failing something
 * else (security review 2026-12-23).
 */
export const isTeamWarning = (e: { code: string } | null | undefined): boolean => !!e && WARNINGS.has(e.code);
