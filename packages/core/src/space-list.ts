import { z } from "zod";
import { decrypt, encrypt, type EncString } from "./crypto/aead.js";
import { fromUtf8, utf8 } from "./crypto/encoding.js";
import { DecryptError } from "./crypto/errors.js";

/**
 * The team key anchor (design §5.1/§5.2): the HMAC of the team key for one key version, with its own
 * time, or a reset that clears it. Merged on its own `at`, never changing the entry's `at` or state.
 */
export type TeamKeyAnchor = { v: number; h: string; at: string } | { reset: true; at: string };

/** One space this account has seen or dropped (see the design, §5.1). */
export type SpaceListEntry = {
  state: "known" | "dropped";
  kind: "team" | "personal";
  /** For "dropped": the highest team key version held. A positive integer when present. */
  highestVersion?: number;
  /** The team key anchor, on either state; it has its own time and does not change `at`. */
  anchor?: TeamKeyAnchor;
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
    at: z.string(),
  })
  .strict();

type WireAnchor = NonNullable<z.infer<typeof WireEntry>["anchor"]>;

const anchorToWire = (a: TeamKeyAnchor): WireAnchor => ("reset" in a ? { r: 1, at: a.at } : { v: a.v, h: a.h, at: a.at });
const anchorFromWire = (a: WireAnchor): TeamKeyAnchor => ("r" in a ? { reset: true, at: a.at } : { v: a.v, h: a.h, at: a.at });

/** The envelope: a malformed one (bad version, entries not an object) fails to decrypt. */
const WireList = z.object({
  version: z.number().int().nonnegative(),
  entries: z.record(z.string(), z.unknown()),
});

export const spaceListAad = (userId: string) => utf8(`space-list:${userId}`);

function toWire(e: SpaceListEntry): Record<string, unknown> {
  return {
    state: STATE_CODES[e.state],
    kind: KIND_CODES[e.kind],
    ...(e.highestVersion !== undefined ? { highestVersion: e.highestVersion } : {}),
    ...(e.anchor !== undefined ? { anchor: anchorToWire(e.anchor) } : {}),
    at: e.at,
  };
}

/** Internal (and for test vectors): the padded plaintext of a list. */
export function encodeSpaceList(list: SpaceList): Uint8Array {
  const entries: Record<string, unknown> = { ...(list.opaque ?? {}) };
  for (const [id, e] of Object.entries(list.entries)) {
    const wire = toWire(e);
    if (!WireEntry.safeParse(wire).success) throw new TypeError(`invalid space list entry ${id}`);
    entries[id] = wire;
  }
  if (!Number.isInteger(list.version) || list.version < 0) throw new TypeError("invalid space list version");
  const json = utf8(JSON.stringify({ version: list.version, entries }));
  const padded = new Uint8Array(Math.max(1, Math.ceil(json.length / SPACE_LIST_PAD_BYTES)) * SPACE_LIST_PAD_BYTES);
  padded.fill(0x20);
  padded.set(json);
  return padded;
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
    const { state, kind, highestVersion, anchor, at } = e.data;
    entries[id] = {
      state: STATES[state],
      kind: KINDS[kind],
      ...(highestVersion !== undefined ? { highestVersion } : {}),
      ...(anchor !== undefined ? { anchor: anchorFromWire(anchor) } : {}),
      at,
    };
  }
  return { version: parsed.data.version, entries, ...(Object.keys(opaque).length > 0 ? { opaque } : {}) };
}

export function encryptSpaceList(accountKey: Uint8Array, userId: string, list: SpaceList): Promise<EncString> {
  return encrypt(accountKey, encodeSpaceList(list), spaceListAad(userId));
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
  const rest: SpaceListEntry = { ...winner };
  delete rest.highestVersion;
  delete rest.anchor;
  return { ...rest, kind, ...(highest > 0 ? { highestVersion: highest } : {}), ...(anchor ? { anchor } : {}) };
}

/** The `at` of an opaque entry ("" when it has none: then a readable entry wins). */
const opaqueAt = (raw: unknown): string =>
  typeof raw === "object" && raw !== null && typeof (raw as { at?: unknown }).at === "string" ? (raw as { at: string }).at : "";

type Slot = { entry: SpaceListEntry } | { raw: unknown };

function slotAt(s: Slot): string {
  return "entry" in s ? s.entry.at : opaqueAt(s.raw);
}

function mergeSlot(a: Slot, b: Slot): Slot {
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
 */
export function mergeSpaceLists(a: SpaceList, b: SpaceList): SpaceList & { conflicts?: string[] } {
  const merged = slots(a);
  const conflicts: string[] = [];
  for (const [id, s] of slots(b)) {
    const mine = merged.get(id);
    if (mine && "entry" in mine && "entry" in s && mergeAnchors(mine.entry.anchor, s.entry.anchor).conflict) conflicts.push(id);
    merged.set(id, mine ? mergeSlot(mine, s) : s);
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
  };
}
