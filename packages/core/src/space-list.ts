import { z } from "zod";
import { decrypt, encrypt, type EncString } from "./crypto/aead.js";
import { fromUtf8, utf8 } from "./crypto/encoding.js";
import { DecryptError } from "./crypto/errors.js";

/** One space this account has seen or dropped (see the design, §5.1). */
export type SpaceListEntry = {
  state: "known" | "dropped";
  kind: "team" | "personal";
  /** For "dropped": the highest team key version held. A positive integer when present. */
  highestVersion?: number;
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

/** A v1 entry, exactly: anything else (unknown code, extra field) is kept opaque. */
const WireEntry = z
  .object({
    state: z.enum(["k", "d"]),
    kind: z.enum(["t", "p"]),
    highestVersion: z.number().int().positive().optional(),
    at: z.string(),
  })
  .strict();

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
    const { state, kind, highestVersion, at } = e.data;
    entries[id] = { state: STATES[state], kind: KINDS[kind], ...(highestVersion !== undefined ? { highestVersion } : {}), at };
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

function mergeEntry(a: SpaceListEntry, b: SpaceListEntry): SpaceListEntry {
  const winner = a.at > b.at ? a : b.at > a.at ? b : a.state === "dropped" ? a : b.state === "dropped" ? b : a;
  // Both known (or an exact tie): "personal" wins the kind. Only createVault writes it, and a device
  // that has not seen the vault's entry yet may acknowledge it as a "team" later; the memberCount
  // fallback in TeamView still shows a shared "personal" vault as a team.
  const bothKnown = a.state === "known" && b.state === "known";
  const tie = a.at === b.at && a.state === b.state;
  const kind = bothKnown || tie ? personalIf(a, b) : winner.kind;
  const highest = Math.max(a.highestVersion ?? 0, b.highestVersion ?? 0);
  const rest: SpaceListEntry = { ...winner };
  delete rest.highestVersion;
  return highest > 0 ? { ...rest, kind, highestVersion: highest } : { ...rest, kind };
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
 * tie) and are kept as they are. Commutative in the entries; `version` is max + 1.
 */
export function mergeSpaceLists(a: SpaceList, b: SpaceList): SpaceList {
  const merged = slots(a);
  for (const [id, s] of slots(b)) {
    const mine = merged.get(id);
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
  };
}
