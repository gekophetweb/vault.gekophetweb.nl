import type { ItemPayload } from "../item.js";

export type ImportFormatId =
  | "bitwarden-json"
  | "bitwarden-csv"
  | "1password-csv"
  | "1password-1pux"
  | "lastpass-csv"
  | "browser-csv"
  | "keepass-xml"
  | "generic-csv"
  | "otpauth-list"
  | "google-authenticator"
  | "aegis-json"
  | "2fas";

export type GenericColumns = {
  name: string;
  username: string;
  password: string;
  url: string;
  totp: string;
  notes: string;
  folder: string;
};

export type ImportResult = {
  folders: { tempId: string; name: string; parentTempId?: string }[];
  items: { folderTempId?: string; payload: ItemPayload }[];
  warnings: string[];
};

/** Bounds against malicious or huge files. */
export type ImportLimits = {
  maxInputBytes: number;
  maxItems: number;
  maxDecompressedBytes: number;
  maxZipEntries: number;
  maxFolders: number;
  /** Entries that can't be imported, or not all of it, before the file is refused. */
  maxWarnings: number;
};

export const DEFAULT_IMPORT_LIMITS: Readonly<ImportLimits> = Object.freeze({
  maxInputBytes: 50 * 1024 * 1024,
  maxItems: 10_000,
  maxDecompressedBytes: 100 * 1024 * 1024,
  maxZipEntries: 1000,
  maxFolders: 2000,
  maxWarnings: 20_000,
});

export type ParseOptions = {
  /** Generic CSV only: source header -> target column. */
  columnMap?: Record<string, keyof GenericColumns>;
  /** Internal: lower the bounds (tests). */
  limits?: Partial<ImportLimits>;
};

export type Importer = {
  label: string;
  /** Value for the file input's `accept` attribute. */
  accept: string;
  parse(input: string | Uint8Array, opts?: ParseOptions): Promise<ImportResult>;
};
