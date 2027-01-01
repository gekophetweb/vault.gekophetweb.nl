import { ImportError } from "../errors.js";
import { fromUtf8 } from "../crypto/encoding.js";
import { newItemPayload, type ItemPayload } from "../item.js";
import { TotpSecretError } from "../totp/base32.js";
import { parseTotpInput } from "../totp/otpauth.js";
import { TotpConfigSchema, type TotpConfig } from "../totp/schema.js";
import { DEFAULT_IMPORT_LIMITS, type ImportLimits, type ImportResult, type ParseOptions } from "./types.js";
import { withoutTrailing } from "../trailing.js";

export function resolveLimits(opts?: ParseOptions): ImportLimits {
  return { ...DEFAULT_IMPORT_LIMITS, ...opts?.limits };
}

/** Enforces the input size bound and returns text with a leading BOM removed. */
export function toText(input: string | Uint8Array, limits: ImportLimits): string {
  if (input.length > limits.maxInputBytes) throw new ImportError("The file is too large to import (over 50 MB)");
  let text: string;
  if (typeof input === "string") text = input;
  else {
    try {
      text = fromUtf8(input);
    } catch {
      throw new ImportError("The file is not valid UTF-8 text");
    }
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Most objects and lists in a JSON file: 200 for each item that fits. */
const MAX_PARTS = 2_000_000;

/**
 * Refuses a JSON file with more objects and lists than any real one. A 1Password file of 0.09 MB unpacks to 30 million empty
 * ones, which took the page 41 seconds (security audit 2026-12-31, sixteenth round).
 */
export function assertFewParts(json: string | Uint8Array): void {
  const text = typeof json === "string";
  let n = 0;
  for (let i = 0; i < json.length; i++) {
    const c = text ? json.charCodeAt(i) : json[i]!;
    if ((c === 0x7b || c === 0x5b) && ++n > MAX_PARTS) throw new ImportError("This file has too many entries to import");
  }
}

export function parseJson(text: string): unknown {
  assertFewParts(text);
  try {
    return JSON.parse(text);
  } catch {
    throw new ImportError("The file is not valid JSON");
  }
}

export function asObject(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** A non-empty string, else undefined. */
export function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** Accumulates folders, items and warnings and enforces their caps. */
export class ResultBuilder {
  readonly result: ImportResult = { folders: [], items: [], warnings: [] };
  private readonly folderKeys = new Map<string, string>();
  private nextFolder = 1;

  constructor(private readonly limits: ImportLimits) {}

  /** Not without end: a small file of only such entries kept the page busy for half a minute (security audit 2026-12-29, fifteenth round). */
  warn(message: string): void {
    if (this.result.warnings.length >= this.limits.maxWarnings) {
      throw new ImportError(`Too many entries in this file can't be imported (over ${this.limits.maxWarnings})`);
    }
    this.result.warnings.push(message);
  }

  /** The tempId of the folder at `path` (nested), creating missing ancestors. An empty path gives undefined. */
  folder(path: string[]): string | undefined {
    return path.reduce<string | undefined>((parent, name) => this.folderIn(parent, name), undefined);
  }

  /** The tempId of folder `name` in the folder `parent`, created if it is new. Without a name it is `parent` itself. */
  folderIn(parent: string | undefined, name: string): string | undefined {
    name = name.trim();
    if (name === "") return parent;
    // By its parent, not by the whole path: that took minutes for very deep folders (security review 2026-12-26, eleventh round).
    const key = `${parent ?? ""}\u0000${name}`;
    let id = this.folderKeys.get(key);
    if (id === undefined) {
      if (this.result.folders.length >= this.limits.maxFolders) {
        throw new ImportError(`Too many folders: an import can hold at most ${this.limits.maxFolders} folders`);
      }
      id = `f${this.nextFolder++}`;
      this.folderKeys.set(key, id);
      this.result.folders.push({ tempId: id, name, ...(parent ? { parentTempId: parent } : {}) });
    }
    return id;
  }

  add(payload: ItemPayload, folderTempId?: string): void {
    if (this.result.items.length >= this.limits.maxItems) {
      throw new ImportError(`Too many items: an import can hold at most ${this.limits.maxItems} items`);
    }
    this.result.items.push({ ...(folderTempId ? { folderTempId } : {}), payload });
  }
}

export type ItemDraft = {
  name?: string;
  username?: string;
  password?: string;
  urls?: (string | undefined)[];
  totp?: TotpConfig;
  notes?: string;
  fields?: { name: string; value: string; hidden: boolean }[];
  favorite?: boolean;
};

/** Trimmed, non-empty, de-duplicated. URLs are stored as given otherwise. */
export function cleanUrls(urls: (string | undefined)[] | undefined): string[] {
  // A Set: one field may hold a file's worth of addresses (security review 2026-12-23).
  const out = new Set<string>();
  for (const u of urls ?? []) {
    const t = u?.trim();
    if (t) out.add(t);
  }
  return [...out];
}

export function buildPayload(d: ItemDraft): ItemPayload {
  return newItemPayload({
    name: d.name && d.name !== "" ? d.name : "Untitled",
    ...(d.username ? { username: d.username } : {}),
    ...(d.password ? { password: d.password } : {}),
    urls: cleanUrls(d.urls).map((url) => ({ url, match: "host" as const })),
    ...(d.totp ? { totp: d.totp } : {}),
    ...(d.notes ? { notes: d.notes } : {}),
    fields: d.fields ?? [],
    favorite: d.favorite ?? false,
  });
}

/**
 * Parses a TOTP value from a source file; blank gives undefined. An invalid value or an HOTP URI
 * gives a warning (never containing the secret) and undefined, so the item is kept without TOTP.
 */
export function parseTotpField(raw: string | undefined, itemName: string, b: ResultBuilder): TotpConfig | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  if (raw.trim().toLowerCase().startsWith("steam://")) {
    b.warn(`"${itemName}": Steam Guard codes are not supported, two-factor secret skipped`);
    return undefined;
  }
  try {
    return parseTotpInput(raw);
  } catch (e) {
    const why = e instanceof TotpSecretError ? e.message : "invalid value";
    b.warn(`"${itemName}": two-factor secret skipped (${why})`);
    return undefined;
  }
}

/** True when the draft carries nothing worth importing. */
export function isEmptyDraft(d: ItemDraft): boolean {
  return !d.name && !d.username && !d.password && !d.notes && !d.totp && cleanUrls(d.urls).length === 0;
}

/** Host part of a URL-ish string, by hand (no WHATWG URL in core). */
export function hostOf(url: string): string {
  const noScheme = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const host = noScheme.split(/[/?#]/)[0] ?? "";
  return host.replace(/^[^@]*@/, "");
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Standard or URL-safe base64, padded or not. Returns undefined on invalid input. */
export function fromBase64(s: string): Uint8Array | undefined {
  const clean = withoutTrailing(s, "=").replace(/-/g, "+").replace(/_/g, "/");
  if (clean.length % 4 === 1) return undefined;
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (const ch of clean) {
    const v = B64.indexOf(ch);
    if (v < 0) return undefined;
    acc = ((acc << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

/** Validates authenticator-app entry parts into a TotpConfig. Throws TotpSecretError (the message never holds the secret). */
export function totpFromParts(parts: {
  secret: string;
  algorithm?: string;
  digits?: number;
  period?: number;
  issuer?: string;
  label?: string;
}): TotpConfig {
  const r = TotpConfigSchema.safeParse({
    secret: parts.secret,
    ...(parts.algorithm ? { algorithm: parts.algorithm.toUpperCase().replace("-", "") } : {}),
    ...(parts.digits !== undefined ? { digits: parts.digits } : {}),
    ...(parts.period !== undefined ? { period: parts.period } : {}),
    ...(parts.issuer ? { issuer: parts.issuer } : {}),
    ...(parts.label ? { label: parts.label } : {}),
  });
  if (!r.success) throw new TotpSecretError("unsupported secret, algorithm, digits or period");
  return r.data;
}

/** An authenticator entry as a login item: issuer as the name, the account as the username. */
export function authenticatorItem(totp: TotpConfig, fallbackName: string, extra: Partial<ItemDraft> = {}): ItemPayload {
  const name = totp.issuer ?? totp.label ?? fallbackName;
  const username = totp.issuer ? totp.label : undefined;
  return buildPayload({ name, username, totp, ...extra });
}
