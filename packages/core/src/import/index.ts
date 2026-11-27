import type { ImportFormatId, Importer, ImportResult, ParseOptions } from "./types.js";

export type { GenericColumns, ImportFormatId, ImportResult, Importer, ParseOptions } from "./types.js";

type Parse = (input: string | Uint8Array, opts?: ParseOptions) => Promise<ImportResult>;

/** Each format (and its library: papaparse, fast-xml-parser, fflate) is loaded on first use, not with core's index. */
const lazy =
  (load: () => Promise<Parse>): Parse =>
  async (input, opts) =>
    (await load())(input, opts);

/**
 * Every importer is a pure function over the file's text or bytes: no storage, no network.
 * Parse on the client; the server never sees plaintext.
 */
export const IMPORTERS: Record<ImportFormatId, Importer> = {
  "bitwarden-json": {
    label: "Bitwarden (.json)",
    accept: ".json,application/json",
    parse: lazy(async () => (await import("./formats/bitwarden-json.js")).parseBitwardenJson),
  },
  "bitwarden-csv": {
    label: "Bitwarden (.csv)",
    accept: ".csv,text/csv",
    parse: lazy(async () => (await import("./formats/bitwarden-csv.js")).parseBitwardenCsv),
  },
  "1password-csv": {
    label: "1Password (.csv)",
    accept: ".csv,text/csv",
    parse: lazy(async () => (await import("./formats/onepassword-csv.js")).parseOnePasswordCsv),
  },
  "1password-1pux": {
    label: "1Password (.1pux)",
    accept: ".1pux",
    parse: lazy(async () => (await import("./formats/onepassword-1pux.js")).parseOnePassword1pux),
  },
  "lastpass-csv": {
    label: "LastPass (.csv)",
    accept: ".csv,text/csv",
    parse: lazy(async () => (await import("./formats/lastpass-csv.js")).parseLastPassCsv),
  },
  "browser-csv": {
    label: "Chrome, Edge or Firefox (.csv)",
    accept: ".csv,text/csv",
    parse: lazy(async () => (await import("./formats/browser-csv.js")).parseBrowserCsv),
  },
  "keepass-xml": {
    label: "KeePass / KeePassXC (.xml)",
    accept: ".xml,text/xml,application/xml",
    parse: lazy(async () => (await import("./formats/keepass-xml.js")).parseKeepassXml),
  },
  "generic-csv": {
    label: "Other CSV",
    accept: ".csv,text/csv",
    parse: lazy(async () => (await import("./formats/generic-csv.js")).parseGenericCsv),
  },
  "otpauth-list": {
    label: "List of otpauth:// links (.txt)",
    accept: ".txt,text/plain",
    parse: lazy(async () => (await import("./formats/otpauth-list.js")).parseOtpauthList),
  },
  "google-authenticator": {
    label: "Google Authenticator (export link)",
    accept: ".txt,text/plain",
    parse: lazy(async () => (await import("./formats/google-authenticator.js")).parseGoogleAuthenticator),
  },
  "aegis-json": {
    label: "Aegis (.json, unencrypted)",
    accept: ".json,application/json",
    parse: lazy(async () => (await import("./formats/aegis-json.js")).parseAegisJson),
  },
  "2fas": {
    label: "2FAS (.2fas, no password)",
    accept: ".2fas,.json,application/json",
    parse: lazy(async () => (await import("./formats/twofas.js")).parseTwoFas),
  },
};

/** Column names of a CSV file, read with the same parser the importers use (papaparse loads on first call). */
export async function parseCsvHeaders(text: string): Promise<string[]> {
  return (await import("./csv.js")).csvHeaderNames(text);
}
