import { z } from "zod";
import { decrypt, encrypt, randomBytes } from "../crypto/aead.js";
import { fromB64url, fromUtf8, toB64url, utf8 } from "../crypto/encoding.js";
import { DEFAULT_KDF, assertKdfParams, deriveMasterKey, type KdfParams } from "../crypto/kdf.js";
import { ImportError, KdfParamsError } from "../errors.js";
import { ItemPayloadSchema, type ItemPayload } from "../item.js";

const AAD = utf8("vault-export");
const SALT_BYTES = 16;
/** Ceilings so a hostile file can't make the client allocate gigabytes or spin for hours. */
const KDF_MAX = { memoryKiB: 1024 * 1024, iterations: 64, parallelism: 16 };

export type ExportData = {
  folders: { id: string; name: string; parentId: string | null }[];
  items: { id: string; folderId: string | null; payload: ItemPayload }[];
};

const ExportDataSchema = z.object({
  folders: z.array(z.object({ id: z.string(), name: z.string(), parentId: z.string().nullable() })),
  items: z.array(z.object({ id: z.string(), folderId: z.string().nullable(), payload: ItemPayloadSchema })),
});

const EnvelopeSchema = z.object({
  format: z.literal("vault-export"),
  version: z.literal(1),
  kdf: z.object({
    alg: z.string(),
    memoryKiB: z.number().int(),
    iterations: z.number().int(),
    parallelism: z.number().int().min(1),
  }),
  salt: z.string(),
  data: z.string(),
});

/**
 * Password-encrypted export: JSON envelope `{ format, version, kdf, salt, data }`.
 * The Argon2id output (via deriveMasterKey, so setArgon2id is honoured) is the AES-256-GCM key directly; AAD "vault-export".
 */
export async function exportEncrypted(data: ExportData, password: string, kdf: KdfParams = DEFAULT_KDF): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveMasterKey(password, salt, kdf);
  const enc = await encrypt(key, utf8(JSON.stringify(data)), AAD);
  return JSON.stringify({ format: "vault-export", version: 1, kdf, salt: toB64url(salt), data: enc });
}

/**
 * Reads an encrypted export. Throws ImportError for a file that is not one, KdfParamsError for embedded
 * KDF params below the minimum or above sane ceilings (checked before any key derivation),
 * and DecryptError for a wrong password or tampered data.
 */
export async function importEncrypted(json: string, password: string): Promise<ExportData> {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new ImportError("This is not a valid export file");
  }
  const env = EnvelopeSchema.safeParse(raw);
  if (!env.success) throw new ImportError("This is not a supported vault export (wrong format or version)");
  const { kdf: k, salt: saltB64, data: enc } = env.data;
  const kdf = k as KdfParams;
  assertKdfParams(kdf);
  if (kdf.memoryKiB > KDF_MAX.memoryKiB || kdf.iterations > KDF_MAX.iterations || kdf.parallelism > KDF_MAX.parallelism) {
    throw new KdfParamsError("KDF parameters in this file are unreasonably high");
  }
  let salt: Uint8Array;
  try {
    salt = fromB64url(saltB64);
  } catch {
    throw new ImportError("This is not a valid export file");
  }
  const key = await deriveMasterKey(password, salt, kdf);
  const plain = await decrypt(key, enc, AAD);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromUtf8(plain));
  } catch {
    throw new ImportError("The export file's contents are corrupt");
  }
  const data = ExportDataSchema.safeParse(parsed);
  if (!data.success) throw new ImportError("The export file's contents are corrupt");
  return data.data;
}

/** The same ExportData as plain, UNENCRYPTED JSON. The UI must warn before offering this. */
export function exportPlainJson(data: ExportData): string {
  return JSON.stringify(data, null, 2);
}
