import { newItemPayload, parseTotpInput, toOtpauthUri, type ItemPayload, type TotpConfig } from "@vault/core";
import type { VaultChoice } from "./platform/settings";
import { PERSONAL, type ItemRow } from "./views";

// Ported from the web app's item editor and the extension's save path (apps/web/src/routes/item-editor.tsx,
// apps/web/src/qr.ts): the form is plain values; the payload is built from them on save.

export type UrlMatchRule = ItemPayload["urls"][number]["match"];

/** The match rules of a website, with the extension's labels. */
export const MATCH_RULES: { id: UrlMatchRule; name: string }[] = [
  { id: "domain", name: "Same domain" },
  { id: "host", name: "Same host" },
  { id: "exact", name: "Exact address" },
  { id: "never", name: "Never" },
];

export type ItemFormValues = {
  name: string;
  username: string;
  password: string;
  urls: { url: string; match: UrlMatchRule }[];
  /** What the user typed or scanned: an otpauth:// link or a bare base32 secret. Empty for none. */
  totp: string;
  notes: string;
  folderId: string | null;
  vault: string;
  favorite: boolean;
};

export type FormResult = { ok: true; values: ItemFormValues } | { ok: false; message: string };

export const NOT_A_2FA_QR = "This QR code is not a 2FA setup code";
export const UNREADABLE_2FA = "This is not a valid 2FA secret or setup link";
const UNREADABLE_2FA_QR = "This 2FA setup code can't be read";
export const NEEDS_NAME = "Give the item a name.";

export function newItemDefaults(choice: VaultChoice): ItemFormValues {
  return { name: "", username: "", password: "", urls: [], totp: "", notes: "", folderId: null, vault: choice === "all" ? PERSONAL : choice, favorite: false };
}

/** The form for editing a row: its values as they are now. */
export function formFromRow(row: ItemRow): ItemFormValues {
  const p = row.payload;
  return {
    name: p.name,
    username: p.username ?? "",
    password: p.password ?? "",
    urls: p.urls.map((u) => ({ url: u.url, match: u.match })),
    totp: p.totp ? toOtpauthUri(p.totp) : "",
    notes: p.notes ?? "",
    folderId: row.folderId,
    vault: row.vault,
    favorite: p.favorite,
  };
}

function parseTotp(text: string): TotpConfig | null {
  try {
    return parseTotpInput(text);
  } catch {
    return null;
  }
}

/** Takes a TOTP secret or otpauth link into the form. A new item gets its name and username from the issuer and account. */
function withTotp(v: ItemFormValues, text: string, config: TotpConfig): ItemFormValues {
  return {
    ...v,
    totp: text,
    name: v.name.trim() === "" && config.issuer ? config.issuer : v.name,
    username: v.username.trim() === "" && config.label ? config.label : v.username,
  };
}

/** Pasted or typed: an otpauth link or a bare secret; empty clears the code. */
export function applyTotpInput(v: ItemFormValues, input: string): FormResult {
  const text = input.trim();
  if (text === "") return { ok: true, values: { ...v, totp: "" } };
  const config = parseTotp(text);
  return config ? { ok: true, values: withTotp(v, text, config) } : { ok: false, message: UNREADABLE_2FA };
}

/** The text of a scanned QR code: only a time-based (otpauth://totp) setup code counts. */
export function fromScannedQr(v: ItemFormValues, text: string): FormResult {
  const s = text.trim();
  if (!/^otpauth:\/\/totp[/?]/i.test(s)) return { ok: false, message: NOT_A_2FA_QR };
  const config = parseTotp(s);
  return config ? { ok: true, values: withTotp(v, s, config) } : { ok: false, message: UNREADABLE_2FA_QR };
}

/** What stops a save, or null. */
export function validateItemForm(v: ItemFormValues): string | null {
  if (v.name.trim() === "") return NEEDS_NAME;
  if (v.totp.trim() !== "" && !parseTotp(v.totp.trim())) return UNREADABLE_2FA;
  return null;
}

/**
 * The payload to save. `base` is the item being edited: what the form has no field for (custom fields, password
 * history, keys a newer client wrote) stays as it is. The vault adds the old password to the history on a change.
 * Throws when the 2FA secret is unreadable (validateItemForm says so first).
 */
export function payloadFromValues(v: ItemFormValues, base?: ItemPayload): ItemPayload {
  const text = v.totp.trim();
  // An untouched code keeps its stored config as it is (the link shows it, and parses back to the same).
  const totp = text === "" ? undefined : base?.totp && toOtpauthUri(base.totp) === text ? base.totp : parseTotpInput(text);
  // Everything of the base except what the form sets again (an emptied field must not come back from the base).
  const rest: Record<string, unknown> = { ...base };
  for (const key of ["username", "password", "totp", "notes"]) delete rest[key];
  return newItemPayload({
    ...rest,
    name: v.name.trim(),
    ...(v.username !== "" ? { username: v.username } : {}),
    ...(v.password !== "" ? { password: v.password } : {}),
    urls: v.urls.map((u) => ({ ...u, url: u.url.trim() })).filter((u) => u.url !== ""),
    ...(totp ? { totp } : {}),
    ...(v.notes !== "" ? { notes: v.notes } : {}),
    favorite: v.favorite,
  });
}
