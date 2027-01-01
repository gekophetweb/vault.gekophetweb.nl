import { z } from "zod";
import { decrypt, encrypt, type EncString } from "./crypto/aead.js";
import { fromUtf8, utf8 } from "./crypto/encoding.js";
import { DecryptError } from "./crypto/errors.js";

/**
 * The team key anchor (design §5.1/§5.2): the HMAC of the team key for one key version, with its own
 * time, or a reset that clears it. Merged on its own `at`, never changing the entry's `at` or state.
 */
export type TeamKeyAnchor = { v: number; h: string; at: string } | { reset: true; at: string };

/**
 * What this account verified about a team (design §5.5): the checked admin `a` and the hash `k` of their
 * signing key, when the check was made (`at`, never changed afterwards), and optionally the newest signed
 * list verified since, by its `seq` (`s`) and hash (`h`).
 */
export type TeamTrust = { a: string; k: string; s?: number; h?: string; at: string };

/** One space this account has seen or dropped (see the design, §5.1). */
export type SpaceListEntry = {
  state: "known" | "dropped";
  kind: "team" | "personal";
  /** For "dropped": the highest team key version held. A positive integer when present. */
  highestVersion?: number;
  /** The team key anchor, on either state; it has its own time and does not change `at`. */
  anchor?: TeamKeyAnchor;
  /** What this device verified about the team admin; team entries only. Has its own time, does not change `at`. */
  trust?: TeamTrust;
  /** ISO time of the last change to this entry. */
  at: string;
};

/**
 * The spaces (teams and personal vaults) this account has seen or dropped, encrypted under the
 * account key so the server cannot read or forge it. Entries are merged per id on conflicting writes.
 *
 * `opaque` holds entries this version cannot read (written by a newer client: a new state, kind or
 * field). They are kept as they came, carried through merges and uploads, and never used for trust.
 */
export type SpaceList = {
  version: number;
  entries: Record<string, SpaceListEntry>;
  opaque?: Record<string, unknown>;
};

/*
 * Wire format (inside the ciphertext): `{"version":N,"entries":{"<id>":{"state":"k","kind":"p","at":"…"}}}`
 * then ASCII spaces up to a multiple of PAD_BYTES. States and kinds are one letter each, so every
 * value of a field encodes to the same length: the ciphertext length never tells the server whether a
 * space is a team or a personal vault (nor known or dropped), and the padding hides small changes.
 * JSON.parse ignores the trailing spaces.
 */
const STATE_CODES = { known: "k", dropped: "d" } as const;
const KIND_CODES = { team: "t", personal: "p" } as const;
const STATES = { k: "known", d: "dropped" } as const;
const KINDS = { t: "team", p: "personal" } as const;

/** The plaintext is padded with spaces to a multiple of this many bytes. */
export const SPACE_LIST_PAD_BYTES = 512;

/**
 * An anchor's time, exactly as `toISOString` writes it (UTC, milliseconds): anchors are merged by comparing
 * these as strings, and their time is used in arithmetic, so one that doesn't parse (or sorts out of order)
 * makes the entry opaque. Every client writes this form, so no valid list changes.
 */
const AnchorTime = z.iso.datetime({ precision: 3 });

const B64url43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * The dummy that takes the place of `trust` on a personal entry when trust padding is on (design §5.5:
 * "personal-vault entries get a same-sized dummy field so presence doesn't reveal the kind"). Its wire form,
 * `"dummy":"0…0"`, is exactly as long as a team's `"trust":{…}` once it holds a verified list
 * (`{a, k, s, h, at}` with a one-digit `s`), the steady state of a checked team. It carries nothing: it is
 * only ever this constant, is dropped when the list is read (never read as trust, never kept in an entry),
 * and is written again from the entry's kind on every upload. Frozen by the `withTrustPadding` vector.
 */
const TRUST_DUMMY = "0".repeat(180);

/** Options for writing a list. */
export type SpaceListEncodeOptions = {
  /**
   * Give every personal entry the trust dummy (release B, `signedRosters` on). Off by default: release A
   * writes no trust and so pads nothing; it reads, ignores and drops a dummy written by a release-B device.
   */
  padTrust?: boolean;
};

/** A v1 entry, exactly: anything else (unknown code, extra field, malformed anchor) is kept opaque. */
const WireEntry = z
  .object({
    state: z.enum(["k", "d"]),
    kind: z.enum(["t", "p"]),
    highestVersion: z.number().int().positive().optional(),
    anchor: z
      .union([
        z.object({ v: z.number().int().positive(), h: z.string().regex(/^[A-Za-z0-9_-]{43}$/), at: AnchorTime }).strict(),
        z.object({ r: z.literal(1), at: AnchorTime }).strict(),
      ])
      .optional(),
    trust: z
      .object({
        a: z.uuid(),
        k: B64url43,
        s: z.number().int().positive().safe().optional(),
        h: B64url43.optional(),
        at: AnchorTime,
      })
      .strict()
      .optional(),
    // Only ever the constant; read and dropped. Accepted on a team entry without trust as well (also
    // dropped), so a later release may pad those too without older clients keeping them opaque.
    dummy: z.literal(TRUST_DUMMY).optional(),
    at: z.string(),
  })
  .strict()
  // Trust belongs to teams: a personal entry carrying it is not a v1 entry (kept opaque, never written).
  .refine((e) => e.trust === undefined || e.kind === "t")
  // The dummy stands in for trust: an entry never carries both.
  .refine((e) => e.trust === undefined || e.dummy === undefined);

type WireTrust = NonNullable<z.infer<typeof WireEntry>["trust"]>;
const trustToWire = (t: TeamTrust): WireTrust => ({
  a: t.a,
  k: t.k,
  ...(t.s !== undefined ? { s: t.s } : {}),
  ...(t.h !== undefined ? { h: t.h } : {}),
  at: t.at,
});

type WireAnchor = NonNullable<z.infer<typeof WireEntry>["anchor"]>;

const anchorToWire = (a: TeamKeyAnchor): WireAnchor => ("reset" in a ? { r: 1, at: a.at } : { v: a.v, h: a.h, at: a.at });
const anchorFromWire = (a: WireAnchor): TeamKeyAnchor => ("r" in a ? { reset: true, at: a.at } : { v: a.v, h: a.h, at: a.at });

/** The envelope: a malformed one (bad version, entries not an object) fails to decrypt. */
const WireList = z.object({
  version: z.number().int().nonnegative(),
  entries: z.record(z.string(), z.unknown()),
});

/*
 * A personal vault's key after an account-key change (security review 2026-12-21, finding 1). Whoever had the old
 * account key opened the vault's key, so its key links prove nothing any more: anyone who knows that key can link a
 * key of their own to it. Two opaque entries, which only the account can write, say which keys count:
 *
 * `vault-rekey:<id>` = `{"v":N,"at":…}`: the keys up to version N may be known to someone else. The vault owes a new
 * key while it is on one of them, and no device takes a newer key unless it is recorded:
 * `vault-key:<id>:<version>:<teamKeyAnchor>` = `{"at":…}`: a key one of the account's devices made. Written before the
 * key goes to the server, so a key the server accepted is always recorded; one it refused leaves an unused entry.
 */
export const VAULT_REKEY_PREFIX = "vault-rekey:";
export const VAULT_KEY_PREFIX = "vault-key:";
/**
 * `team-rekey:<id>` = `{"v":N,"at":…}`: the team was on key version N when the account last changed its account key. A
 * newer team key while the team's signed list still names the account under the keys it replaced went to those: the
 * account's devices say so (security review 2026-12-22, second round). Same shape as `vault-rekey:`, never read as one.
 */
export const TEAM_REKEY_PREFIX = "team-rekey:";
/**
 * `team-key-known:<id>` = `{"v":N,"at":…}`: the team keys up to version N may be known to whoever had an account key a
 * member replaced (one was sealed to that member's old keys, or they held it at the change). Written by the member who
 * finds that out, and by an admin who re-confirms a member's new keys: that admin owes the team a new key while it is on
 * one of those versions, whatever the server says (security review 2026-12-23). Same shape as `team-rekey:`.
 */
export const TEAM_KEY_KNOWN_PREFIX = "team-key-known:";
/**
 * `team-list-floor:<id>` = `{"v":N,"at":…}`: the newest member list (`seq`) the account had verified for the team when a
 * check after a new invite replaced its trust. That check starts at a later list only, or a server could put the member
 * back on the team as it was before they left (security review 2026-12-23). Same shape as `team-rekey:`.
 */
export const TEAM_LIST_FLOOR_PREFIX = "team-list-floor:";
/**
 * `team-invited:<id>` = `{"at":…}`: the account came into the team by an invite, so a member list it signed itself is from
 * before, and says nothing about who is in the team now: no device trusts the team by one. A server could say that an
 * invite was for a team the user made, and show it as it was before someone was removed (security audit 2026-12-31, sixteenth round).
 */
export const TEAM_INVITED_PREFIX = "team-invited:";

/** The `v` of a `vault-rekey:` (or `team-rekey:`) entry; 0 when it isn't one. */
export function vaultRekeyVersion(raw: unknown): number {
  const v = typeof raw === "object" && raw !== null ? (raw as { v?: unknown }).v : undefined;
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0;
}

/** The `vault-rekey:` entry after `prev`: never a lower version, always a later time (the later one wins a merge). */
export function nextVaultRekey(prev: unknown, version: number, now: string): { v: number; at: string } {
  const before = Date.parse(opaqueAt(prev));
  const at = before >= Date.parse(now) ? new Date(before + 1).toISOString() : now;
  return { v: Math.max(vaultRekeyVersion(prev), version), at };
}

/** The newest key version of vault `id` with a `vault-key:` entry in `entries`; 0 when it has none. */
export function recordedVaultKey(entries: Record<string, unknown>, id: string): number {
  const prefix = `${VAULT_KEY_PREFIX}${id}:`;
  let newest = 0;
  for (const k of Object.keys(entries)) {
    if (!k.startsWith(prefix)) continue;
    const v = Number(k.slice(prefix.length).split(":")[0]);
    if (Number.isSafeInteger(v) && v > newest) newest = v;
  }
  return newest;
}

/**
 * Internal (account-key change): the plaintext of a list with a `vault-rekey:` entry for each personal vault in it, at
 * the key version in `versions` (by lowercased id), or the newest one the account recorded (`vault-key:`) when that is
 * higher: a server can show the device making the change an older key, and bring the newer one back after it (security
 * review 2026-12-22, fourth round). One taken off the list is marked too, at the highest version the account knows of
 * (at least 1): a server that only hid it can show it again, still on the key the old account key opened. Each known
 * team gets its `team-rekey:` entry, at its version in `teams` (by lowercased id) or its anchor's when that is higher:
 * a server can hide a team from the device making the change (security review 2026-12-23). Everything else stays as it
 * was written.
 */
export function markVaultRekeys(
  plaintext: Uint8Array,
  versions: ReadonlyMap<string, number>,
  now: string,
  teams: ReadonlyMap<string, number> = new Map(),
): Uint8Array {
  const list = decodeSpaceList(plaintext);
  const raw = JSON.parse(fromUtf8(plaintext)) as { version: number; entries: Record<string, unknown> };
  let changed = false;
  for (const [id, e] of Object.entries(list.entries)) {
    if (e.kind !== "personal") {
      if (e.state !== "known") continue;
      const held = Math.max(teams.get(id.toLowerCase()) ?? 0, e.anchor && "v" in e.anchor ? e.anchor.v : 0);
      if (held === 0) continue;
      raw.entries[TEAM_REKEY_PREFIX + id] = nextVaultRekey(raw.entries[TEAM_REKEY_PREFIX + id], held, now);
      changed = true;
      continue;
    }
    const listed = versions.get(id.toLowerCase());
    const v = Math.max(listed ?? 0, recordedVaultKey(raw.entries, id), e.state === "dropped" ? (e.highestVersion ?? 1) : 0);
    if (v === 0) continue;
    raw.entries[VAULT_REKEY_PREFIX + id] = nextVaultRekey(raw.entries[VAULT_REKEY_PREFIX + id], v, now);
    changed = true;
  }
  return pad(utf8(JSON.stringify(changed ? { ...raw, version: raw.version + 1 } : raw)));
}

/** `json` with spaces up to a multiple of SPACE_LIST_PAD_BYTES. */
function pad(json: Uint8Array): Uint8Array {
  const padded = new Uint8Array(Math.max(1, Math.ceil(json.length / SPACE_LIST_PAD_BYTES)) * SPACE_LIST_PAD_BYTES);
  padded.fill(0x20);
  padded.set(json);
  return padded;
}

export const spaceListAad = (userId: string) => utf8(`space-list:${userId}`);

function toWire(e: SpaceListEntry, padTrust: boolean): Record<string, unknown> {
  return {
    state: STATE_CODES[e.state],
    kind: KIND_CODES[e.kind],
    ...(e.highestVersion !== undefined ? { highestVersion: e.highestVersion } : {}),
    ...(e.anchor !== undefined ? { anchor: anchorToWire(e.anchor) } : {}),
    ...(e.trust !== undefined ? { trust: trustToWire(e.trust) } : {}),
    // In the place trust takes on a team entry, so both encode to the same length.
    ...(padTrust && e.kind === "personal" ? { dummy: TRUST_DUMMY } : {}),
    at: e.at,
  };
}

/**
 * Internal (and for test vectors): the padded plaintext of a list. With `padTrust`, personal entries get the
 * trust dummy (see `SpaceListEncodeOptions`).
 */
export function encodeSpaceList(list: SpaceList, opts: SpaceListEncodeOptions = {}): Uint8Array {
  const entries: Record<string, unknown> = { ...(list.opaque ?? {}) };
  for (const [id, e] of Object.entries(list.entries)) {
    const wire = toWire(e, opts.padTrust === true);
    if (!WireEntry.safeParse(wire).success) throw new TypeError(`invalid space list entry ${id}`);
    entries[id] = wire;
  }
  if (!Number.isInteger(list.version) || list.version < 0) throw new TypeError("invalid space list version");
  return pad(utf8(JSON.stringify({ version: list.version, entries })));
}

/** Internal: a list from its (padded) plaintext; throws DecryptError when the envelope is malformed. */
export function decodeSpaceList(plaintext: Uint8Array): SpaceList {
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(plaintext));
  } catch {
    throw new DecryptError("invalid space list");
  }
  const parsed = WireList.safeParse(json);
  if (!parsed.success) throw new DecryptError("invalid space list");
  const entries: Record<string, SpaceListEntry> = {};
  const opaque: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(parsed.data.entries)) {
    const e = WireEntry.safeParse(raw);
    if (!e.success) {
      opaque[id] = raw;
      continue;
    }
    // `dummy` is dropped here: it is never trust, and the writer adds it again from the kind.
    const { state, kind, highestVersion, anchor, trust, at } = e.data;
    entries[id] = {
      state: STATES[state],
      kind: KINDS[kind],
      ...(highestVersion !== undefined ? { highestVersion } : {}),
      ...(anchor !== undefined ? { anchor: anchorFromWire(anchor) } : {}),
      ...(trust !== undefined ? { trust: trustToWire(trust) } : {}),
      at,
    };
  }
  return { version: parsed.data.version, entries, ...(Object.keys(opaque).length > 0 ? { opaque } : {}) };
}

export function encryptSpaceList(
  accountKey: Uint8Array,
  userId: string,
  list: SpaceList,
  opts: SpaceListEncodeOptions = {},
): Promise<EncString> {
  return encrypt(accountKey, encodeSpaceList(list, opts), spaceListAad(userId));
}

export async function decryptSpaceList(accountKey: Uint8Array, userId: string, enc: string): Promise<SpaceList> {
  return decodeSpaceList(await decrypt(accountKey, enc, spaceListAad(userId)));
}

const personalIf = (a: SpaceListEntry, b: SpaceListEntry): SpaceListEntry["kind"] =>
  a.kind === "personal" || b.kind === "personal" ? "personal" : "team";

/**
 * Merges two anchors on their own time. The first real anchor wins: of two real anchors the earlier `at`
 * wins (the same `at`: the larger `h`, then the larger `v`, to stay deterministic), so a later forged
 * anchor cannot replace it. A reset is an explicit user action: it beats a real anchor written at or
 * before it (`reset.at >= real.at`); a real anchor written after it wins; of two resets the later wins.
 * One side lacking an anchor never loses it. `conflict` is true when both are real anchors for the same
 * `v` with a different `h`: a correct client cannot produce that.
 */
export function mergeAnchors(a?: TeamKeyAnchor, b?: TeamKeyAnchor): { anchor?: TeamKeyAnchor; conflict: boolean } {
  if (!a || !b) return a || b ? { anchor: (a ?? b)!, conflict: false } : { conflict: false };
  const aReset = "reset" in a;
  const bReset = "reset" in b;
  const conflict = !aReset && !bReset && a.v === b.v && a.h !== b.h;
  if (aReset && bReset) return { anchor: a.at >= b.at ? a : b, conflict };
  if (aReset) return { anchor: a.at >= b.at ? a : b, conflict };
  if (bReset) return { anchor: b.at >= a.at ? b : a, conflict };
  if (a.at !== b.at) return { anchor: a.at < b.at ? a : b, conflict };
  if (a.h !== b.h) return { anchor: a.h > b.h ? a : b, conflict };
  return { anchor: a.v >= b.v ? a : b, conflict };
}

/**
 * Merges two trust records (design §5.5). `at` is the time of the check and never changes when `s`/`h`
 * move forward, so a different admin, key or `at` is a different check: the later `at` wins (a newer
 * check replaces an older one, also one of the same admin; this is how a conflict is resolved). One side
 * missing: the other. The same check (same `a`, `k` and `at`): with `s` on both, equal `s` and different
 * `h` is a `conflict`, different `s` keeps the higher and asks for a chain check; with `s` on one side
 * that one is kept, also with a chain check. Ties are broken on the text so the result does not depend on
 * the argument order.
 */
export function mergeTrust(a?: TeamTrust, b?: TeamTrust): { trust?: TeamTrust; needsChainCheck: boolean; conflict: boolean } {
  if (!a || !b) return a || b ? { trust: (a ?? b)!, needsChainCheck: false, conflict: false } : { needsChainCheck: false, conflict: false };
  const later = (x: TeamTrust, y: TeamTrust) => (x.at !== y.at ? (x.at > y.at ? x : y) : JSON.stringify(x) >= JSON.stringify(y) ? x : y);
  const first = (x: TeamTrust, y: TeamTrust) => (JSON.stringify(x) <= JSON.stringify(y) ? x : y);
  if (a.a !== b.a || a.k !== b.k || a.at !== b.at) return { trust: later(a, b), needsChainCheck: false, conflict: false };
  if (a.s !== undefined && b.s !== undefined) {
    if (a.s === b.s) {
      const conflict = a.h !== b.h;
      return { trust: conflict ? first(a, b) : later(a, b), needsChainCheck: false, conflict };
    }
    return { trust: a.s > b.s ? a : b, needsChainCheck: true, conflict: false };
  }
  if (a.s !== undefined || b.s !== undefined) return { trust: a.s !== undefined ? a : b, needsChainCheck: true, conflict: false };
  return { trust: later(a, b), needsChainCheck: false, conflict: false };
}

function mergeEntry(a: SpaceListEntry, b: SpaceListEntry): SpaceListEntry {
  const winner = a.at > b.at ? a : b.at > a.at ? b : a.state === "dropped" ? a : b.state === "dropped" ? b : a;
  // Both known (or an exact tie): "personal" wins the kind. Only createVault writes it, and a device
  // that has not seen the vault's entry yet may acknowledge it as a "team" later; the memberCount
  // fallback in TeamView still shows a shared "personal" vault as a team.
  const bothKnown = a.state === "known" && b.state === "known";
  const tie = a.at === b.at && a.state === b.state;
  const kind = bothKnown || tie ? personalIf(a, b) : winner.kind;
  const highest = Math.max(a.highestVersion ?? 0, b.highestVersion ?? 0);
  const { anchor } = mergeAnchors(a.anchor, b.anchor);
  // A personal entry never carries trust (it would not encode), whichever side had it.
  const { trust } = kind === "team" ? mergeTrust(a.trust, b.trust) : { trust: undefined };
  const rest: SpaceListEntry = { ...winner };
  delete rest.highestVersion;
  delete rest.anchor;
  delete rest.trust;
  return {
    ...rest,
    kind,
    ...(highest > 0 ? { highestVersion: highest } : {}),
    ...(anchor ? { anchor } : {}),
    ...(trust ? { trust } : {}),
  };
}

/** The `at` of an opaque entry ("" when it has none: then a readable entry wins). */
const opaqueAt = (raw: unknown): string =>
  typeof raw === "object" && raw !== null && typeof (raw as { at?: unknown }).at === "string" ? (raw as { at: string }).at : "";

type Slot = { entry: SpaceListEntry } | { raw: unknown };

function slotAt(s: Slot): string {
  return "entry" in s ? s.entry.at : opaqueAt(s.raw);
}

/** The entries whose `v` only goes up: the highest wins a merge, whichever was written later (security review 2026-12-23). */
const RISING_PREFIXES = [VAULT_REKEY_PREFIX, TEAM_REKEY_PREFIX, TEAM_KEY_KNOWN_PREFIX, TEAM_LIST_FLOOR_PREFIX];

function mergeSlot(id: string, a: Slot, b: Slot): Slot {
  const won = laterSlot(a, b);
  if (!("raw" in a && "raw" in b && "raw" in won) || !RISING_PREFIXES.some((p) => id.startsWith(p))) return won;
  const v = Math.max(vaultRekeyVersion(a.raw), vaultRekeyVersion(b.raw));
  return v > vaultRekeyVersion(won.raw) ? { raw: { ...(won.raw as object), v } } : won;
}

function laterSlot(a: Slot, b: Slot): Slot {
  if ("entry" in a && "entry" in b) return { entry: mergeEntry(a.entry, b.entry) };
  const at = slotAt(a);
  const bt = slotAt(b);
  if (at !== bt) return at > bt ? a : b;
  // Same time: a readable entry wins over an opaque one; two opaque ones are ordered by their text.
  if ("entry" in a) return a;
  if ("entry" in b) return b;
  return JSON.stringify(a.raw) >= JSON.stringify(b.raw) ? a : b;
}

function slots(list: SpaceList): Map<string, Slot> {
  const m = new Map<string, Slot>();
  for (const [id, raw] of Object.entries(list.opaque ?? {})) m.set(id, { raw });
  for (const [id, entry] of Object.entries(list.entries)) m.set(id, { entry });
  return m;
}

/**
 * Per id: the later `at` wins (tie: `dropped`), `highestVersion` is the max of both, and when both
 * are `known` a `personal` kind wins. Opaque entries take part by their `at` (a readable entry wins a
 * tie) and are kept as they are. The anchor is merged by its own rule (the first real anchor wins; see `mergeAnchors`), whichever
 * entry wins the state. Commutative in the entries; `version` is max + 1.
 *
 * `conflicts` (not encoded) lists the ids whose anchors disagree: same key version, different hash.
 * `trustConflicts` lists ids whose trust records disagree (the same check, same `s`, different `h`), and
 * `needsChainCheck` those whose trust now rests on a roster position this device has not verified.
 */
export function mergeSpaceLists(
  a: SpaceList,
  b: SpaceList,
): SpaceList & { conflicts?: string[]; trustConflicts?: string[]; needsChainCheck?: string[] } {
  const merged = slots(a);
  const conflicts: string[] = [];
  const trustConflicts: string[] = [];
  const needsChainCheck: string[] = [];
  for (const [id, s] of slots(b)) {
    const mine = merged.get(id);
    if (mine && "entry" in mine && "entry" in s && mergeAnchors(mine.entry.anchor, s.entry.anchor).conflict) conflicts.push(id);
    if (mine && "entry" in mine && "entry" in s) {
      const t = mergeTrust(mine.entry.trust, s.entry.trust);
      if (t.conflict) trustConflicts.push(id);
      if (t.needsChainCheck) needsChainCheck.push(id);
    }
    merged.set(id, mine ? mergeSlot(id, mine, s) : s);
  }
  const entries: Record<string, SpaceListEntry> = {};
  const opaque: Record<string, unknown> = {};
  for (const [id, s] of merged) {
    if ("entry" in s) entries[id] = s.entry;
    else opaque[id] = s.raw;
  }
  return {
    version: Math.max(a.version, b.version) + 1,
    entries,
    ...(Object.keys(opaque).length > 0 ? { opaque } : {}),
    ...(conflicts.length > 0 ? { conflicts } : {}),
    ...(trustConflicts.length > 0 ? { trustConflicts } : {}),
    ...(needsChainCheck.length > 0 ? { needsChainCheck } : {}),
  };
}
