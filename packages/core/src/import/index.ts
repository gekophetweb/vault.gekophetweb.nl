import { parseAegisJson } from "./formats/aegis-json.js";
import { parseBitwardenCsv } from "./formats/bitwarden-csv.js";
import { parseBitwardenJson } from "./formats/bitwarden-json.js";
import { parseBrowserCsv } from "./formats/browser-csv.js";
import { parseGenericCsv } from "./formats/generic-csv.js";
import { parseGoogleAuthenticator } from "./formats/google-authenticator.js";
import { parseKeepassXml } from "./formats/keepass-xml.js";
import { parseLastPassCsv } from "./formats/lastpass-csv.js";
import { parseOnePassword1pux } from "./formats/onepassword-1pux.js";
import { parseOnePasswordCsv } from "./formats/onepassword-csv.js";
import { parseOtpauthList } from "./formats/otpauth-list.js";
import { parseTwoFas } from "./formats/twofas.js";
import type { ImportFormatId, Importer } from "./types.js";

export type { GenericColumns, ImportFormatId, ImportResult, Importer, ParseOptions } from "./types.js";

/**
 * Every importer is a pure function over the file's text or bytes: no storage, no network.
 * Parse on the client; the server never sees plaintext.
 */
export const IMPORTERS: Record<ImportFormatId, Importer> = {
  "bitwarden-json": { label: "Bitwarden (.json)", accept: ".json,application/json", parse: parseBitwardenJson },
  "bitwarden-csv": { label: "Bitwarden (.csv)", accept: ".csv,text/csv", parse: parseBitwardenCsv },
  "1password-csv": { label: "1Password (.csv)", accept: ".csv,text/csv", parse: parseOnePasswordCsv },
  "1password-1pux": { label: "1Password (.1pux)", accept: ".1pux", parse: parseOnePassword1pux },
  "lastpass-csv": { label: "LastPass (.csv)", accept: ".csv,text/csv", parse: parseLastPassCsv },
  "browser-csv": { label: "Chrome, Edge or Firefox (.csv)", accept: ".csv,text/csv", parse: parseBrowserCsv },
  "keepass-xml": { label: "KeePass / KeePassXC (.xml)", accept: ".xml,text/xml,application/xml", parse: parseKeepassXml },
  "generic-csv": { label: "Other CSV", accept: ".csv,text/csv", parse: parseGenericCsv },
  "otpauth-list": { label: "List of otpauth:// links (.txt)", accept: ".txt,text/plain", parse: parseOtpauthList },
  "google-authenticator": {
    label: "Google Authenticator (export link)",
    accept: ".txt,text/plain",
    parse: parseGoogleAuthenticator,
  },
  "aegis-json": { label: "Aegis (.json, unencrypted)", accept: ".json,application/json", parse: parseAegisJson },
  "2fas": { label: "2FAS (.2fas, no password)", accept: ".2fas,.json,application/json", parse: parseTwoFas },
};
