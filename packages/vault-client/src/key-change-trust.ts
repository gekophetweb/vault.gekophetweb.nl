import type { TeamKeyLinkDto } from "@vault/api-client";
import { rosterHash, unwrapTeamKeyLink, type SignedRoster } from "@vault/core";
import { openList, type RosterListDto } from "./roster-trust.js";

/**
 * True when the signing key `signPublicKey` that `list` (a list this device trusts) holds for `userId` came into the
 * team's lists through a confirm: walking back from `list` over the lists the server serves, each one checked to be
 * the one the next names (`prevHash`), the first list holding that user with that signing key is a later one than
 * `seq 1`. Only a confirm adds someone to a signed list, and a confirm needs the confirming admin's safety-number check
 * of that signing key (design §5.4). In `seq 1` only its signer's own key counts: everyone else in the `seq 1` of a team
 * switched over came from the server's members view, unchecked (§5.6.2). False whenever the walk can't be finished
 * (a list missing, one that doesn't open or doesn't match): nobody can tell then that the key was checked.
 *
 * `key` is the team key of `list.body.keyVersion`; older ones are opened through the key links. The copies made
 * here are wiped before it returns.
 */
export async function signKeyFromConfirm(i: {
  teamId: string;
  list: SignedRoster;
  key: Uint8Array;
  userId: string;
  signPublicKey: string;
  rosters: () => Promise<RosterListDto[]>;
  keyLinks: () => Promise<TeamKeyLinkDto[]>;
}): Promise<boolean> {
  const id = i.userId.toLowerCase();
  const holds = (l: SignedRoster) => l.body.members.some((m) => m.userId.toLowerCase() === id && m.signPublicKey === i.signPublicKey);
  if (!holds(i.list)) return false;
  const keys = new Map<number, Uint8Array>([[i.list.body.keyVersion, new Uint8Array(i.key)]]);
  let lists: Map<number, RosterListDto> | null = null;
  let links: Map<number, string> | null = null;
  /** The team key of version `v`, down the key links from the lowest one held (null: none). */
  const keyAt = async (v: number): Promise<Uint8Array | null> => {
    const held = keys.get(v);
    if (held) return held;
    let u = Math.min(...keys.keys());
    if (v > u) return null;
    links ??= new Map((await i.keyLinks()).map((l) => [l.keyVersion, l.linkEnc]));
    for (; u > v; u--) {
      const link = links.get(u);
      if (!link) return null;
      try {
        keys.set(u - 1, await unwrapTeamKeyLink(keys.get(u)!, link, { teamId: i.teamId, keyVersion: u }));
      } catch {
        return null;
      }
    }
    return keys.get(v) ?? null;
  };
  try {
    let cur = i.list;
    for (;;) {
      if (cur.body.seq === 1) return cur.body.signer.toLowerCase() === id;
      lists ??= new Map((await i.rosters()).map((l) => [l.seq, l]));
      const dto = lists.get(cur.body.seq - 1);
      if (!dto || dto.keyVersion > cur.body.keyVersion) return false;
      const key = await keyAt(dto.keyVersion);
      const prev = key ? await openList(i.teamId, dto, key) : null;
      if (!prev || cur.body.prevHash === null || (await rosterHash(prev)) !== cur.body.prevHash) return false;
      // `cur` added them (or their new signing key): a confirm.
      if (!holds(prev)) return true;
      cur = prev;
    }
  } finally {
    for (const k of keys.values()) k.fill(0);
  }
}
