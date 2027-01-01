import { z } from "zod";
import { decrypt, encrypt, randomBytes } from "../crypto/aead.js";
import { fromB64url, fromUtf8, toB64url, utf8 } from "../crypto/encoding.js";
import { DEFAULT_KDF, assertKdfParams, deriveMasterKey, type KdfParams } from "../crypto/kdf.js";
import { ImportError, KdfParamsError, VaultError } from "../errors.js";
import { wrongInList } from "../first-wrong.js";
import { ItemPayloadSchema, nestedTooDeep, type ItemPayload } from "../item.js";
import { DEFAULT_IMPORT_LIMITS } from "../import/types.js";

const AAD = utf8("vault-export");
const SALT_BYTES = 16;

/**
 * The longest export file, for both directions: what we write can always be opened again. A full vault makes about 150 million
 * characters: what the server stores of a team's items can get twice as long when it is read. With the 50 MB of other
 * files, a vault at 79% of its room made an export nobody could open (security audit 2026-12-31, sixteenth round).
 */
export const MAX_EXPORT_CHARS = 256 * 1024 * 1024;
export const EXPORT_TOO_LARGE = "export_too_large";

/** Ceilings for the KDF in an export file: a hostile file can't make the client allocate gigabytes or spin for hours. */
export const EXPORT_KDF_MAX: Readonly<{ memoryKiB: number; iterations: number; parallelism: number }> = Object.freeze({
  memoryKiB: 524_288,
  iterations: 10,
  parallelism: 16,
});

export type ExportData = {
  folders: { id: string; name: string; parentId: string | null }[];
  items: { id: string; folderId: string | null; payload: ItemPayload }[];
};

// passthrough everywhere: a newer client's extra keys survive an import/export round trip in an older one.
const ExportDataSchema = z
  .object({
    folders: z.array(z.object({ id: z.string(), name: z.string(), parentId: z.string().nullable() }).passthrough()),
    items: z.array(
      z.object({ id: z.string(), folderId: z.string().nullable(), payload: ItemPayloadSchema }).passthrough(),
    ),
  })
  .passthrough();

const EnvelopeSchema = z.object({
  format: z.literal("vault-export"),
  version: z.literal(1),
  kdf: z.object({
    alg: z.string(),
    memoryKiB: z.number().int(),
    iterations: z.number().int(),
    parallelism: z.number().int(),
  }),
  salt: z.string(),
  data: z.string(),
});

/**
 * The one KDF check for both directions: Argon2id at or above the account minimums (assertKdfParams)
 * and at or below EXPORT_KDF_MAX. Export never writes a file import would refuse.
 */
export function assertExportKdf(kdf: KdfParams): void {
  assertKdfParams(kdf);
  if (
    kdf.memoryKiB > EXPORT_KDF_MAX.memoryKiB ||
    kdf.iterations > EXPORT_KDF_MAX.iterations ||
    !(kdf.parallelism >= 1 && kdf.parallelism <= EXPORT_KDF_MAX.parallelism)
  ) {
    throw new KdfParamsError("KDF parameters are outside the range supported for exports");
  }
}

/**
 * Password-encrypted export: JSON envelope `{ format, version, kdf, salt, data }`.
 * The Argon2id output (via deriveMasterKey, so setArgon2id is honoured) is the AES-256-GCM key directly; AAD "vault-export".
 * Throws KdfParamsError for params import would refuse, VaultError "export_password" for an empty password, and
 * EXPORT_TOO_LARGE for more than import would read.
 */
export async function exportEncrypted(data: ExportData, password: string, kdf: KdfParams = DEFAULT_KDF): Promise<string> {
  if (password === "") throw new VaultError("export_password", "An export needs a password");
  assertExportKdf(kdf);
  const tooLarge = () => new VaultError(EXPORT_TOO_LARGE, "This vault is too large for one export file, so none was made: it couldn't be opened again");
  let plain: Uint8Array;
  try {
    plain = utf8(JSON.stringify(data));
  } catch (e) {
    if (e instanceof RangeError) throw tooLarge(); // longer than a text can be
    throw e;
  }
  // Base64 makes it a third longer; the rest of the file is a few hundred characters.
  if ((plain.length * 4) / 3 + 1024 > MAX_EXPORT_CHARS) throw tooLarge();
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveMasterKey(password, salt, kdf);
  let enc: string;
  try {
    enc = await encrypt(key, plain, AAD);
  } finally {
    key.fill(0);
  }
  return JSON.stringify({ format: "vault-export", version: 1, kdf, salt: toB64url(salt), data: enc });
}

function parseEnvelope(json: string): z.infer<typeof EnvelopeSchema> {
  if (json.length > MAX_EXPORT_CHARS) throw new ImportError("The file is too large to import (over 256 MB)");
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new ImportError("This is not a valid export file");
  }
  const env = EnvelopeSchema.safeParse(raw);
  if (!env.success) throw new ImportError("This is not a supported vault export (wrong format or version)");
  assertExportKdf(env.data.kdf as KdfParams);
  return env.data;
}

/** Parses and validates the envelope (including the KDF bounds) without deriving a key, so the UI can show what a file asks for. */
export function inspectEncryptedExport(json: string): { kdf: KdfParams } {
  return { kdf: parseEnvelope(json).kdf as KdfParams };
}

/**
 * Reads an encrypted export. Throws ImportError for a file that is not one, KdfParamsError for embedded
 * KDF params outside the allowed range (checked before any key derivation),
 * and DecryptError for a wrong password or tampered data.
 */
export async function importEncrypted(json: string, password: string): Promise<ExportData> {
  const { kdf, salt: saltB64, data: enc } = parseEnvelope(json);
  let salt: Uint8Array;
  try {
    salt = fromB64url(saltB64);
  } catch {
    throw new ImportError("This is not a valid export file");
  }
  const key = await deriveMasterKey(password, salt, kdf as KdfParams);
  let plain: Uint8Array;
  try {
    plain = await decrypt(key, enc, AAD);
  } finally {
    key.fill(0);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromUtf8(plain));
  } catch {
    throw new ImportError("The export file's contents are corrupt");
  }
  // More than twice what a vault holds is no export of one. Nothing may be described for each of a million wrong entries either
  // (wrongInList; security audit 2026-12-31, sixteenth round).
  const over = (key: "items" | "folders", max: number) => {
    const list = (parsed as Record<string, unknown> | null)?.[key];
    return Array.isArray(list) && list.length > 2 * max;
  };
  if (over("items", DEFAULT_IMPORT_LIMITS.maxItems) || over("folders", DEFAULT_IMPORT_LIMITS.maxFolders) || wrongInList(ExportDataSchema, parsed)) {
    throw new ImportError("The export file's contents are corrupt");
  }
  const data = ExportDataSchema.safeParse(parsed);
  if (!data.success || data.data.items.some((i) => nestedTooDeep(i.payload))) throw new ImportError("The export file's contents are corrupt");
  return data.data;
}

/** The same ExportData as plain, UNENCRYPTED JSON. The UI must warn before offering this. */
export function exportPlainJson(data: ExportData): string {
  return JSON.stringify(data, null, 2);
}
