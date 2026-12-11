import {
  VaultError,
  checkGroups,
  checkQrPayload,
  cryptoRandom,
  pickGroups,
  rosterHash,
  safetyNumber,
  safetyQrPayload,
  signRoster,
  verifyRosterStep,
  type RosterMember,
  type SignKeys,
  type SignedRoster,
  type TeamRef,
} from "@vault/core";

/**
 * The safety-number check of one pair (design §5.4), on one device. `groups` is the pair's number, which
 * this device shows the other person; `ask` the two groups (indexes 0–11) it asks its own user to type as
 * the other person reads them out. A submit that doesn't match answers false and picks new groups; one
 * that matches answers true once what it unlocks is done (if that throws, so does the submit, and the
 * check has not passed). `submitQr` takes the other device's `qr` and compares the whole number.
 */
export type CheckSession = {
  groups: string[];
  ask: [number, number];
  qr: string;
  submit(typed: [string, string]): Promise<boolean>;
  submitQr(payload: string): Promise<boolean>;
};

/** `VaultError` code: confirming a member before the safety-number check with them passed. */
export const CHECK_REQUIRED = "check_required";
/** `VaultError` code: the member has no signing key, or their encryption key isn't signed by it (`keySig`). */
export const MEMBER_KEY_UNSIGNED = "member_key_unsigned";
/** `VaultError` code: a check with an admin while signed member lists are off (release A writes no trust). */
export const SIGNED_ROSTERS_OFF = "signed_rosters_off";
/** `VaultError` code: the team has no signed member list yet (an admin signs the first one). */
export const TEAM_NOT_SIGNED = "team_not_signed";
/** `VaultError` code: the team's newest member list can't be read, or the next one wouldn't follow from it. */
export const ROSTER_INVALID = "roster_invalid";

/**
 * Starts the check between this device's signing key (`mine`) and the other person's (`theirs`, as this
 * device got it). The groups to ask are picked only now, after both keys are fixed. `onPass` runs on a
 * matching submit; `random` is for tests.
 */
export async function startCheck(
  mine: Uint8Array,
  theirs: Uint8Array,
  onPass: () => Promise<void>,
  random: () => number = cryptoRandom,
): Promise<CheckSession> {
  const number = await safetyNumber(mine, theirs);
  const settle = async (ok: boolean): Promise<boolean> => {
    if (!ok) {
      session.ask = pickGroups(random);
      return false;
    }
    await onPass();
    return true;
  };
  const session: CheckSession = {
    groups: [...number],
    ask: pickGroups(random),
    qr: safetyQrPayload(number),
    submit: (typed) => settle(checkGroups(number, session.ask, typed)),
    submitQr: (payload) => settle(checkQrPayload(number, payload)),
  };
  return session;
}

/** With signed member lists off (release A) there is nothing to check: no groups, and nothing passes. */
export const noCheck = (): CheckSession => ({
  groups: [],
  ask: [0, 1],
  qr: "",
  submit: async () => false,
  submitQr: async () => false,
});

/**
 * The list after `current` with `member` added as a `member` (design §5.3, confirm), signed by `signer`
 * under the team key `key` it is sealed with. Throws ROSTER_INVALID unless it passes `verifyRosterStep`
 * against `current` (e.g. the signer isn't an admin there, with this signing key).
 */
export async function rosterAdding(
  current: SignedRoster,
  member: Omit<RosterMember, "role">,
  signer: { userId: string; keys: SignKeys },
  key: Uint8Array,
  ref: TeamRef,
): Promise<SignedRoster> {
  const next = await signRoster(
    {
      teamId: ref.teamId,
      seq: current.body.seq + 1,
      keyVersion: ref.keyVersion,
      prevHash: await rosterHash(current),
      members: [
        ...current.body.members.filter((m) => m.userId !== member.userId),
        { ...member, role: "member" },
      ],
      signer: signer.userId,
    },
    key,
    signer.keys,
  );
  const step = await verifyRosterStep(current, next, key);
  if (!step.ok)
    throw new VaultError(
      ROSTER_INVALID,
      `The team's member list can't be extended here (${step.reason})`,
    );
  return next;
}
