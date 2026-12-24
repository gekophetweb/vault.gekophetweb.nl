import {
  checkGroups,
  checkQrPayload,
  cryptoRandom,
  halfIndex,
  pickGroups,
  safetyNumber,
  safetyQrPayload,
  type SafetyParty,
  type RosterMember,
  type SignKeys,
  type SignedRoster,
  type TeamRef,
} from "@vault/core";
import { nextRoster } from "./roster-trust.js";

/**
 * The safety-number check of one pair (design §5.4), on one device. `groups` is this person's own code: the
 * 6 groups of the number made from this device's own key, which it shows its user to read out. `ask` the
 * groups of the other person's code (indexes 0–5, ascending) it asks its own user to type, in that order, as the
 * other person reads them out from their own screen. Each side reads only its own code (eighth review): a
 * server that hands both devices one key of its own makes the two numbers share that half, so reading groups
 * of the whole number would let both read the server's half to each other and pass. A submit that doesn't match answers false and
 * asks again, for more groups (see `ASK_SIZES`); one that matches answers true once what it unlocks is done
 * (if that throws, so does the submit, and the check has neither passed nor missed). `qr` holds this device's own
 * half only; `submitQr` takes the other device's `qr` and compares it with the other person's half, all six groups,
 * at any level. So, like the typed check, a scan passes only on a side whose key for the other person is real, and a
 * device's own QR (or its user's other device's) never passes.
 */
export type CheckSession = {
  readonly groups: readonly string[];
  readonly ask: readonly number[];
  readonly qr: string;
  submit(typed: readonly string[]): Promise<boolean>;
  submitQr(payload: string): Promise<boolean>;
};

/** `VaultError` code: confirming a member before the safety-number check with them passed. */
export const CHECK_REQUIRED = "check_required";
/** A check that ended because another device of this account changed what it holds about the team meanwhile. */
export const CHECK_OVERTAKEN = "check_overtaken";
/** `VaultError` code: the server doesn't pass on the list number the admin's code is tied to (it is from before that). */
export const SERVER_OUTDATED = "server_outdated";
/** `VaultError` code: a member's check with an admin before any admin opened their confirmation (R40b). */
export const CONFIRM_NOT_STARTED = "confirm_not_started";
/** `VaultError` code: the admin confirming this member has no signing key yet (their app is old or not unlocked). */
export const ADMIN_CANT_CHECK = "admin_cant_check";
/** `VaultError` code: the member has no signing key, or their encryption key isn't signed by it (`keySig`). */
export const MEMBER_KEY_UNSIGNED = "member_key_unsigned";
/** `VaultError` code: a check with an admin while signed member lists are off (release A writes no trust). */
export const SIGNED_ROSTERS_OFF = "signed_rosters_off";
/** `VaultError` code: the team has no signed member list yet (an admin signs the first one). */
export const TEAM_NOT_SIGNED = "team_not_signed";
export { ROSTER_INVALID } from "./roster-trust.js";

/**
 * How many groups a check asks for, by the number of misses for the pair: 4, then all 6 of the other person's half
 * (the only half that can be wrong on this device). A server swapping that key needs a key of its own whose half,
 * salted with that very user's id, matches the real one in the groups that will be asked, which it can't know
 * beforehand: matching 4 of the 6 (passing 1 time in 15) is about 10^20 tries, each 100,000 PBKDF2 rounds
 * (SAFETY_ROUNDS), around 2^83 work for that one user. A miss raises the level.
 */
export const ASK_SIZES = [4, 6] as const;

/** One pair's level: how many groups to ask, and what a miss or a pass does to it (done once it resolves). */
export type CheckLevel = { size(): number; miss(): void | Promise<void>; pass(): void | Promise<void> };

/** A pair's misses as the device stores them: `userId` for an admin's check with a member, none for a member's. */
export type CheckLevelEntry = { teamId: string; userId?: string; misses: number };

/**
 * The misses per check: a new session starts at the level the last one left, so restarting the check doesn't
 * go back to two groups. A pass resets it. `persist` stores them on the device after each change (R39), so a
 * restart of the app doesn't either (`entries`, `load`).
 */
export class CheckLevels {
  private readonly misses = new Map<string, number>();

  constructor(private readonly persist?: () => Promise<void>) {}

  /** The pairs with misses, to store. */
  entries(): CheckLevelEntry[] {
    return [...this.misses].map(([key, misses]) => {
      const [teamId, other] = key.split("\n") as [string, string];
      return other === "*" ? { teamId, misses } : { teamId, userId: other, misses };
    });
  }

  /** Restores stored levels (ignoring malformed ones). */
  load(entries: readonly CheckLevelEntry[]): void {
    const top = ASK_SIZES.length - 1;
    for (const e of entries) {
      if (typeof e.teamId !== "string" || !Number.isInteger(e.misses) || e.misses <= 0) continue;
      this.misses.set(`${e.teamId}\n${e.userId ?? "*"}`, Math.min(e.misses, top));
    }
  }

  /** An admin's check with a member: per (team, member), both chosen on this device. */
  for(teamId: string, otherUserId: string): CheckLevel {
    return this.level(`${teamId}\n${otherUserId}`);
  }

  /**
   * A member's check for a team: per team alone. The server picks which admin `confirmingAdmin` names, so
   * naming another one must not reset the level.
   */
  forTeam(teamId: string): CheckLevel {
    return this.level(`${teamId}\n*`);
  }

  /**
   * An admin's check with a member while confirming them (ninth review): the higher of the team's level and the
   * member's. A miss raises both; a pass lowers them only when it is this member's own misses that it clears, so
   * confirming someone else doesn't lower the level for a member whose key didn't match (nor a new id for them).
   */
  forAdmin(teamId: string, userId: string): CheckLevel {
    const team = `${teamId}\n*admin`;
    const member = `${teamId}\n${userId}`;
    const top = ASK_SIZES.length - 1;
    const at = (key: string) => this.misses.get(key) ?? 0;
    return {
      size: () => ASK_SIZES[Math.min(Math.max(at(team), at(member)), top)]!,
      miss: () => {
        this.misses.set(team, Math.min(at(team) + 1, top));
        this.misses.set(member, Math.min(at(member) + 1, top));
        return this.persist?.();
      },
      pass: () => {
        if (!this.misses.delete(member)) return;
        this.misses.delete(team);
        return this.persist?.();
      },
    };
  }

  private level(key: string): CheckLevel {
    const top = ASK_SIZES.length - 1;
    return {
      size: () => ASK_SIZES[Math.min(this.misses.get(key) ?? 0, top)]!,
      miss: () => {
        this.misses.set(key, Math.min((this.misses.get(key) ?? 0) + 1, top));
        return this.persist?.();
      },
      pass: () => {
        if (!this.misses.delete(key)) return;
        return this.persist?.();
      },
    };
  }
}

/**
 * Starts the check between this device's signing key (`mine`) and the other person's (`theirs`, as this
 * device got it), at the pair's `level`. The groups to ask are picked only now, after both keys are fixed.
 * `onPass` runs on a matching submit; `random` is for tests.
 */
export async function startCheck(
  mine: SafetyParty,
  theirs: SafetyParty,
  onPass: () => Promise<void>,
  level: CheckLevel,
  random: () => number = cryptoRandom,
): Promise<CheckSession> {
  // Only the other person's half is asked: this device's own half comes from its own key and can't be wrong here.
  return checkSession(await safetyNumber(mine, theirs), onPass, level, random, halfIndex(theirs, mine));
}

/** The session over a computed number (`startCheck`; exported for tests). */
export function checkSession(
  number: readonly string[],
  onPass: () => Promise<void>,
  level: CheckLevel,
  random: () => number = cryptoRandom,
  theirHalf: 0 | 1 = 1,
): CheckSession {
  return new Check(number, onPass, level, random, theirHalf);
}

class Check implements CheckSession {
  readonly groups: readonly string[];
  readonly qr: string;
  #ask: readonly number[];

  constructor(
    private readonly number: readonly string[],
    private readonly onPass: () => Promise<void>,
    private readonly level: CheckLevel,
    private readonly random: () => number,
    private readonly theirHalf: 0 | 1,
  ) {
    this.groups = Object.freeze(number.slice((1 - theirHalf) * 6, (1 - theirHalf) * 6 + 6));
    // Only this device's own half: the other person's device checks it against the half it computed for this user.
    this.qr = safetyQrPayload(number, (1 - theirHalf) as 0 | 1);
    this.#ask = this.pick();
  }

  get ask(): readonly number[] {
    return this.#ask;
  }

  async submit(typed: readonly string[]): Promise<boolean> {
    // Another session for the pair missed since these groups were picked: ask again, at the new level.
    if (this.#ask.length < this.level.size()) {
      this.#ask = this.pick();
      return false;
    }
    return this.settle(checkGroups(this.number.slice(this.theirHalf * 6, this.theirHalf * 6 + 6), this.#ask, typed));
  }

  submitQr(payload: string): Promise<boolean> {
    return this.settle(checkQrPayload(this.number, this.theirHalf, payload));
  }

  private async settle(ok: boolean): Promise<boolean> {
    if (!ok) {
      await this.level.miss();
      this.#ask = this.pick();
      return false;
    }
    await this.onPass();
    await this.level.pass();
    return true;
  }

  private pick(): readonly number[] {
    return Object.freeze(pickGroups(this.random, this.level.size(), 0).sort((a, b) => a - b));
  }
}

/** With signed member lists off (release A) there is nothing to check: no groups, and nothing passes. */
export const noCheck = (): CheckSession => ({
  get groups(): readonly string[] {
    return NOTHING;
  },
  get ask(): readonly number[] {
    return NOTHING;
  },
  get qr(): string {
    return "";
  },
  submit: async () => false,
  submitQr: async () => false,
});

const NOTHING: readonly never[] = Object.freeze([]);

/**
 * The list after `current` with `member` added as a `member` (design §5.3, confirm), signed by `signer`
 * under the team key `key` it is sealed with (`nextRoster`: ROSTER_INVALID unless it follows from `current`).
 */
export function rosterAdding(
  current: SignedRoster,
  member: Omit<RosterMember, "role">,
  signer: { userId: string; keys: SignKeys },
  key: Uint8Array,
  ref: TeamRef,
): Promise<SignedRoster> {
  const members: RosterMember[] = [...current.body.members.filter((m) => m.userId !== member.userId), { ...member, role: "member" }];
  return nextRoster(current, members, signer, key, ref);
}
