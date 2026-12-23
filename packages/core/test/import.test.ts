import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { IMPORTERS, ImportError, readMigrationBatch, VaultError, type ImportFormatId, type ImportResult } from "../src/index.js";
import aegis from "./fixtures/import/aegis.json?raw";
import bitwardenCsv from "./fixtures/import/bitwarden.csv?raw";
import bitwardenJson from "./fixtures/import/bitwarden.json?raw";
import chromeCsv from "./fixtures/import/chrome.csv?raw";
import firefoxCsv from "./fixtures/import/firefox.csv?raw";
import genericCsv from "./fixtures/import/generic.csv?raw";
import keepass from "./fixtures/import/keepass.xml?raw";
import lastpass from "./fixtures/import/lastpass.csv?raw";
import onepasswordCsv from "./fixtures/import/1password.csv?raw";
import onepuxData from "./fixtures/import/1password-export.data.json?raw";
import otpauthList from "./fixtures/import/otpauth-list.txt?raw";
import twofas from "./fixtures/import/2fas.json?raw";
import { migrationUri, SAMPLE_ENTRIES, uriFromBytes } from "./helpers/migration.js";

const NOTE = "Recovery: 1234, 5678\nsecond line";
const CAFE_TOTP = "JBSWY3DPEHPK3PXP";

type Opts = Parameters<(typeof IMPORTERS)[ImportFormatId]["parse"]>[1];
const parse = (id: ImportFormatId, input: string | Uint8Array, opts?: Opts) => IMPORTERS[id].parse(input, opts);
const byName = (r: ImportResult, name: string) => {
  const it = r.items.find((i) => i.payload.name === name);
  if (!it) throw new Error("no item " + name);
  return it;
};
const folderName = (r: ImportResult, id?: string) => r.folders.find((f) => f.tempId === id)?.name;

function make1pux(data = onepuxData, extra: Record<string, Uint8Array> = {}): Uint8Array {
  return zipSync({
    "export.attributes": strToU8('{"version":3}'),
    "export.data": strToU8(data),
    ...extra,
  });
}

describe("registry", () => {
  it("has an importer with label and accept for every format id", () => {
    const ids: ImportFormatId[] = [
      "bitwarden-json", "bitwarden-csv", "1password-csv", "1password-1pux", "lastpass-csv", "browser-csv",
      "keepass-xml", "generic-csv", "otpauth-list", "google-authenticator", "aegis-json", "2fas",
    ];
    expect(Object.keys(IMPORTERS).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      expect(IMPORTERS[id].label).not.toBe("");
      expect(IMPORTERS[id].accept).toMatch(/^\./);
    }
  });
});

describe("bitwarden-json", () => {
  it("imports logins, folders, uris, fields, totp; skips cards with a warning", async () => {
    const r = await parse("bitwarden-json", bitwardenJson);
    expect(r.folders.map((f) => f.name)).toEqual(["Work", "Personal"]);
    expect(r.items.map((i) => i.payload.name)).toEqual(["Café ☕", "Bad totp", "Wifi note"]);
    const cafe = byName(r, "Café ☕");
    expect(folderName(r, cafe.folderTempId)).toBe("Work");
    expect(cafe.payload.username).toBe("barista");
    expect(cafe.payload.password).toBe("p@ss,word");
    expect(cafe.payload.notes).toBe(NOTE);
    expect(cafe.payload.favorite).toBe(true);
    expect(cafe.payload.urls).toEqual([
      { url: "https://cafe.example.com/login", match: "host" },
      { url: "https://cafe.example.org", match: "host" },
    ]);
    expect(cafe.payload.totp?.secret).toBe(CAFE_TOTP);
    expect(cafe.payload.totp?.issuer).toBe("Cafe");
    expect(cafe.payload.fields).toEqual([
      { name: "pin", value: "0000", hidden: true },
      { name: "tag", value: "x", hidden: false },
    ]);
    const bad = byName(r, "Bad totp");
    expect(bad.payload.totp).toBeUndefined();
    expect(bad.folderTempId).toBeUndefined();
    expect(r.warnings).toHaveLength(2); // bad totp + skipped card
    expect(byName(r, "Wifi note").payload.notes).toBe("ssid, key\nline2");
  });

  it("refuses encrypted exports and non-JSON", async () => {
    await expect(parse("bitwarden-json", JSON.stringify({ encrypted: true, data: "x" }))).rejects.toBeInstanceOf(ImportError);
    await expect(parse("bitwarden-json", "{nope")).rejects.toBeInstanceOf(ImportError);
    await expect(parse("bitwarden-json", "[]")).rejects.toBeInstanceOf(ImportError);
  });
});

describe("bitwarden-csv", () => {
  it("imports logins with folders, multiple uris, fields and totp", async () => {
    const r = await parse("bitwarden-csv", bitwardenCsv);
    expect(r.items.map((i) => i.payload.name)).toEqual(["Café ☕", "Bad totp", "Wifi note"]);
    const cafe = byName(r, "Café ☕");
    expect(folderName(r, cafe.folderTempId)).toBe("Work");
    expect(cafe.payload.notes).toBe(NOTE);
    expect(cafe.payload.password).toBe("p@ss,word");
    expect(cafe.payload.urls.map((u) => u.url)).toEqual(["https://cafe.example.com/login", "https://cafe.example.org"]);
    expect(cafe.payload.totp?.secret).toBe(CAFE_TOTP);
    expect(cafe.payload.favorite).toBe(true);
    expect(cafe.payload.fields).toEqual([
      { name: "pin", value: "0000", hidden: false },
      { name: "tag", value: "x", hidden: false },
    ]);
    expect(byName(r, "Bad totp").payload.totp).toBeUndefined();
    expect(r.warnings).toHaveLength(2);
  });

  it("rejects a file without Bitwarden headers", async () => {
    await expect(parse("bitwarden-csv", "a,b\n1,2\n")).rejects.toBeInstanceOf(ImportError);
  });
});

describe("1password-csv", () => {
  it("imports title, website, otpauth and notes; invalid totp keeps the item", async () => {
    const r = await parse("1password-csv", onepasswordCsv);
    expect(r.folders).toEqual([]);
    expect(r.items).toHaveLength(2);
    const cafe = byName(r, "Café ☕");
    expect(cafe.payload.username).toBe("barista");
    expect(cafe.payload.urls).toEqual([{ url: "https://cafe.example.com", match: "host" }]);
    expect(cafe.payload.totp?.secret).toBe(CAFE_TOTP);
    expect(cafe.payload.notes).toBe(NOTE);
    expect(byName(r, "Bad totp").payload.totp).toBeUndefined();
    expect(r.warnings).toHaveLength(1);
  });
});

describe("1password-1pux", () => {
  it("maps vaults to folders and imports logins, urls, totp, custom fields", async () => {
    const r = await parse("1password-1pux", make1pux());
    expect(r.folders.map((f) => f.name)).toEqual(["Personal", "Shared, family"]);
    expect(r.items.map((i) => i.payload.name)).toEqual(["Café ☕", "Bad totp", "Safe note", "Router password"]);
    const cafe = byName(r, "Café ☕");
    expect(folderName(r, cafe.folderTempId)).toBe("Personal");
    expect(cafe.payload.username).toBe("barista");
    expect(cafe.payload.password).toBe("p@ss,word");
    expect(cafe.payload.notes).toBe(NOTE);
    expect(cafe.payload.urls.map((u) => u.url)).toEqual(["https://cafe.example.com/login", "https://cafe.example.org"]);
    expect(cafe.payload.totp?.secret).toBe(CAFE_TOTP);
    expect(cafe.payload.favorite).toBe(true);
    expect(cafe.payload.fields).toEqual([
      { name: "Secret pin", value: "9999", hidden: true },
      { name: "Label", value: "hello", hidden: false },
    ]);
    expect(byName(r, "Bad totp").payload.totp).toBeUndefined();
    const router = byName(r, "Router password");
    expect(folderName(r, router.folderTempId)).toBe("Shared, family");
    expect(router.payload.password).toBe("legacypw");
    expect(byName(r, "Safe note").payload).toMatchObject({ notes: "Safe, combo\n1-2-3" });
    expect(byName(r, "Safe note").payload.password).toBeUndefined();
    expect(r.items.some((i) => i.payload.name === "Old archived")).toBe(false);
    expect(r.warnings).toHaveLength(3); // bad totp + unsupported category + archived
  });

  it("rejects a corrupt zip, a zip without export.data, and text input", async () => {
    await expect(parse("1password-1pux", new Uint8Array([1, 2, 3, 4, 5]))).rejects.toBeInstanceOf(ImportError);
    await expect(parse("1password-1pux", zipSync({ "other.txt": strToU8("x") }))).rejects.toBeInstanceOf(ImportError);
    await expect(parse("1password-1pux", "{}")).rejects.toBeInstanceOf(ImportError);
    await expect(parse("1password-1pux", make1pux("{not json"))).rejects.toBeInstanceOf(ImportError);
  });

  it("aborts when the decompressed size passes the cap (zip bomb)", async () => {
    const bomb = make1pux(onepuxData, { "files/big.bin": new Uint8Array(2_000_000) });
    expect(bomb.length).toBeLessThan(100_000); // compresses to almost nothing
    await expect(parse("1password-1pux", bomb, { limits: { maxDecompressedBytes: 500_000 } })).rejects.toThrow(/too large|decompress/i);
    // the same archive is fine under the real cap
    await expect(parse("1password-1pux", bomb)).resolves.toBeDefined();
  });

  it("rejects too many zip entries", async () => {
    const many: Record<string, Uint8Array> = {};
    for (let i = 0; i < 20; i++) many[`files/${i}.txt`] = strToU8("x");
    await expect(parse("1password-1pux", make1pux(onepuxData, many), { limits: { maxZipEntries: 10 } })).rejects.toBeInstanceOf(ImportError);
  });
});

describe("lastpass-csv", () => {
  it("splits grouping paths into nested folders and treats http://sn as a note", async () => {
    const r = await parse("lastpass-csv", lastpass);
    expect(r.folders).toEqual([
      { tempId: "f1", name: "Work" },
      { tempId: "f2", name: "Cafes", parentTempId: "f1" },
      { tempId: "f3", name: "Personal" },
    ]);
    const cafe = byName(r, "Café ☕");
    expect(cafe.folderTempId).toBe("f2");
    expect(cafe.payload.notes).toBe(NOTE);
    expect(cafe.payload.totp?.secret).toBe(CAFE_TOTP);
    expect(cafe.payload.favorite).toBe(true);
    const note = byName(r, "Wifi note");
    expect(note.payload.urls).toEqual([]);
    expect(note.payload.notes).toBe("ssid, key\nline2");
    expect(byName(r, "Bad totp").payload.totp).toBeUndefined();
    expect(r.warnings).toHaveLength(1);
  });

  it("also splits on forward slashes", async () => {
    const csv = "url,username,password,totp,extra,name,grouping,fav\nhttps://a.example,u,p,,,A,One/Two,0\n";
    const r = await parse("lastpass-csv", csv);
    expect(r.folders.map((f) => f.name)).toEqual(["One", "Two"]);
  });
});

describe("browser-csv", () => {
  it("keeps a quoted note with comma and newline exactly, through BOM and CRLF", async () => {
    // CRLF everywhere, including inside the quoted note (as Excel-style exporters write it)
    const crlf = "﻿" + chromeCsv.replaceAll("\n", "\r\n");
    expect(crlf).toContain("\r\n");
    const r = await parse("browser-csv", crlf);
    expect(r.folders).toEqual([]);
    expect(r.items).toHaveLength(2);
    const cafe = byName(r, "Café ☕");
    expect(cafe.payload.notes).toBe(NOTE.replace("\n", "\r\n"));
    expect(cafe.payload.password).toBe("p@ss,word");
    expect(cafe.payload.urls).toEqual([{ url: "https://cafe.example.com", match: "host" }]);
    expect(byName(r, "example.org").payload.notes).toBeUndefined();
  });

  it("keeps an LF note exactly when only the record separators are CRLF", async () => {
    const mixed = "﻿name,url,username,password,note\r\nCafé ☕,https://cafe.example.com,barista,pw,\"a, b\nsecond\"\r\n";
    const r = await parse("browser-csv", mixed);
    expect(r.items[0]!.payload.notes).toBe("a, b\nsecond");
  });

  it("also accepts bytes with a BOM", async () => {
    const bytes = new TextEncoder().encode("﻿" + chromeCsv);
    const r = await parse("browser-csv", bytes);
    expect(r.items).toHaveLength(2);
    expect(byName(r, "Café ☕").payload.notes).toBe(NOTE);
  });

  it("names Firefox rows (no name column) after the host", async () => {
    const r = await parse("browser-csv", firefoxCsv);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]!.payload.name).toBe("cafe.example.com");
    expect(r.items[0]!.payload.username).toBe("barista");
    expect(r.items[0]!.payload.urls[0]!.url).toBe("https://cafe.example.com/login");
  });
});

describe("keepass-xml", () => {
  it("builds nested folders, skips root and the Recycle Bin (with a warning)", async () => {
    const r = await parse("keepass-xml", keepass);
    expect(r.folders).toEqual([
      { tempId: "f1", name: "Work" },
      { tempId: "f2", name: "Cafes", parentTempId: "f1" },
    ]);
    expect(r.items.map((i) => i.payload.name)).toEqual(["Root entry", "Café ☕", "Nested entry"]);
    expect(byName(r, "Root entry").folderTempId).toBeUndefined();
    expect(byName(r, "Nested entry").folderTempId).toBe("f2");
    expect(r.items.some((i) => i.payload.name === "Deleted")).toBe(false);
    expect(r.warnings.some((w) => /recycle bin/i.test(w))).toBe(true);
    expect(r.warnings.some((w) => /two-factor/.test(w))).toBe(true); // nested entry's bad otp
    expect(r.warnings).toHaveLength(2);
  });

  it("imports entry fields, several urls, totp, custom fields and ignores history", async () => {
    const r = await parse("keepass-xml", keepass);
    const cafe = byName(r, "Café ☕");
    expect(folderName(r, cafe.folderTempId)).toBe("Work");
    expect(cafe.payload.username).toBe("barista");
    expect(cafe.payload.password).toBe("p@ss,word");
    expect(cafe.payload.notes).toBe(NOTE);
    expect(cafe.payload.urls.map((u) => u.url)).toEqual(["https://cafe.example.com/login", "https://cafe.example.org"]);
    expect(cafe.payload.totp?.secret).toBe(CAFE_TOTP);
    expect(cafe.payload.fields).toEqual([
      { name: "Custom", value: "plain", hidden: false },
      { name: "Hidden", value: "shh", hidden: true },
    ]);
  });

  it("rejects non-KeePass XML and garbage", async () => {
    await expect(parse("keepass-xml", "<html></html>")).rejects.toBeInstanceOf(ImportError);
    await expect(parse("keepass-xml", "not xml at all")).rejects.toBeInstanceOf(ImportError);
  });
});

describe("generic-csv", () => {
  it("auto-detects common header names case-insensitively", async () => {
    const r = await parse("generic-csv", genericCsv);
    expect(r.items).toHaveLength(1);
    const it = byName(r, "Café ☕");
    expect(it.payload.username).toBe("barista");
    expect(it.payload.urls).toEqual([{ url: "https://cafe.example.com", match: "host" }]);
    expect(it.payload.totp?.secret).toBe(CAFE_TOTP);
    expect(it.payload.notes).toBe(NOTE);
    expect(r.folders).toEqual([
      { tempId: "f1", name: "Work" },
      { tempId: "f2", name: "Cafes", parentTempId: "f1" },
    ]);
    expect(it.folderTempId).toBe("f2");
    // "Secret" is not an auto-detected password header
    expect(it.payload.password).toBeUndefined();
  });

  it("honours an explicit columnMap", async () => {
    const r = await parse("generic-csv", genericCsv, {
      columnMap: { Title: "name", Login: "username", Secret: "password", Website: "url", "2FA": "totp", Extra: "notes", Group: "folder" },
    });
    const it = byName(r, "Café ☕");
    expect(it.payload.password).toBe("p@ss,word");
    expect(it.payload.notes).toBe(NOTE);
  });

  it("auto-detects the aliases for every column", async () => {
    const csv = "TITLE,User,PASSWORD,URI,OTP,Extra,Grouping\nn,u,p,https://x.example,JBSWY3DPEHPK3PXP,e,G\n";
    const r = await parse("generic-csv", csv);
    const it = r.items[0]!;
    expect([it.payload.name, it.payload.username, it.payload.password, it.payload.notes]).toEqual(["n", "u", "p", "e"]);
    expect(it.payload.urls[0]!.url).toBe("https://x.example");
    expect(it.payload.totp?.secret).toBe("JBSWY3DPEHPK3PXP");
    expect(r.folders[0]!.name).toBe("G");
  });

  it("rejects a CSV with no recognisable columns", async () => {
    await expect(parse("generic-csv", "foo,bar\n1,2\n")).rejects.toBeInstanceOf(ImportError);
  });
});

describe("otpauth-list", () => {
  it("imports one item per otpauth URI and warns about HOTP", async () => {
    const r = await parse("otpauth-list", otpauthList);
    expect(r.items).toHaveLength(2);
    const cafe = r.items[0]!.payload;
    expect(cafe.name).toBe("Café ☕");
    expect(cafe.username).toBe("barista@example.com");
    expect(cafe.totp?.secret).toBe(CAFE_TOTP);
    const gh = r.items[1]!.payload;
    expect(gh.name).toBe("GitHub");
    expect(gh.totp).toMatchObject({ algorithm: "SHA256", digits: 8, period: 60 });
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/HOTP/);
  });

  it("rejects a file with no otpauth URIs", async () => {
    await expect(parse("otpauth-list", "hello\nworld\n")).rejects.toBeInstanceOf(ImportError);
  });
});

describe("google-authenticator", () => {
  it("decodes the migration URI: 2 TOTP items and 1 HOTP warning", async () => {
    const r = await parse("google-authenticator", migrationUri(SAMPLE_ENTRIES));
    expect(r.items).toHaveLength(2);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/HOTP/);
    const [a, b] = r.items.map((i) => i.payload);
    expect(a!.name).toBe("Café ☕");
    expect(a!.username).toBe("barista@example.com");
    expect(a!.totp).toMatchObject({ secret: CAFE_TOTP, algorithm: "SHA1", digits: 6, period: 30, issuer: "Café ☕", label: "barista@example.com" });
    expect(b!.name).toBe("GitHub");
    expect(b!.username).toBe("octocat");
    expect(b!.totp).toMatchObject({ secret: "GEZDGNBVGY3TQOJQ", algorithm: "SHA256", digits: 8 });
  });

  it("accepts several URIs on separate lines and surrounding whitespace", async () => {
    const one = migrationUri([SAMPLE_ENTRIES[0]!]);
    const two = migrationUri([SAMPLE_ENTRIES[1]!]);
    const r = await parse("google-authenticator", `\n  ${one}  \r\n${two}\n`);
    expect(r.items.map((i) => i.payload.name)).toEqual(["Café ☕", "GitHub"]);
  });

  it("rejects text that is not a migration URI or has broken data", async () => {
    await expect(parse("google-authenticator", "hello")).rejects.toBeInstanceOf(ImportError);
    await expect(parse("google-authenticator", "otpauth-migration://offline?data=%%%")).rejects.toBeInstanceOf(ImportError);
    // truncated protobuf: a length-delimited field claiming more bytes than exist
    await expect(parse("google-authenticator", "otpauth-migration://offline?data=CjEKCkhlbGxv")).rejects.toBeInstanceOf(ImportError);
  });

  it("reads the batch position of a link (which of several QR codes it is)", () => {
    expect(readMigrationBatch(migrationUri(SAMPLE_ENTRIES))).toEqual({ index: 0, size: 1, id: 123456 });
    expect(readMigrationBatch(migrationUri(SAMPLE_ENTRIES, { index: 1, size: 3, id: 9 }))).toEqual({ index: 1, size: 3, id: 9 });
    expect(readMigrationBatch("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP")).toBeNull();
    expect(readMigrationBatch("otpauth-migration://offline?data=CjEKCkhlbGxv")).toBeNull();
  });

  it("warns about unsupported algorithms instead of failing", async () => {
    const r = await parse("google-authenticator", migrationUri([{ ...SAMPLE_ENTRIES[0]!, algorithm: 4 }, SAMPLE_ENTRIES[1]!]));
    expect(r.items).toHaveLength(1);
    expect(r.warnings).toHaveLength(1);
  });
});

describe("aegis-json", () => {
  it("imports TOTP entries with groups and notes; hotp and steam give warnings", async () => {
    const r = await parse("aegis-json", aegis);
    expect(r.items.map((i) => i.payload.name)).toEqual(["Café ☕", "GitHub"]);
    const cafe = byName(r, "Café ☕");
    expect(cafe.payload.username).toBe("barista");
    expect(cafe.payload.notes).toBe("Backup: 1234, 5678\nsecond line");
    expect(cafe.payload.totp).toMatchObject({ secret: CAFE_TOTP, algorithm: "SHA1", digits: 6, period: 30, issuer: "Café ☕", label: "barista" });
    expect(cafe.payload.favorite).toBe(true);
    expect(folderName(r, cafe.folderTempId)).toBe("Social");
    expect(byName(r, "GitHub").payload.totp).toMatchObject({ algorithm: "SHA256", digits: 8, period: 60 });
    expect(r.warnings).toHaveLength(2);
  });

  it("refuses encrypted Aegis vaults", async () => {
    const enc = JSON.stringify({ version: 1, header: { slots: [{ type: 1 }], params: {} }, db: "base64ciphertext" });
    await expect(parse("aegis-json", enc)).rejects.toThrow(/encrypted/i);
  });
});

describe("2fas", () => {
  it("imports services with groups; HOTP gives a warning", async () => {
    const r = await parse("2fas", twofas);
    expect(r.items.map((i) => i.payload.name)).toEqual(["Café ☕", "GitHub"]);
    const cafe = byName(r, "Café ☕");
    expect(cafe.payload.username).toBe("barista");
    expect(cafe.payload.totp).toMatchObject({ secret: CAFE_TOTP, issuer: "Café ☕", label: "barista", digits: 6, period: 30 });
    expect(folderName(r, cafe.folderTempId)).toBe("Social");
    expect(byName(r, "GitHub").payload.totp).toMatchObject({ algorithm: "SHA256", digits: 8, period: 60 });
    expect(r.warnings).toHaveLength(1);
  });

  it("refuses password-protected backups", async () => {
    const enc = JSON.stringify({ schemaVersion: 4, services: [], servicesEncrypted: "abc:def:ghi" });
    await expect(parse("2fas", enc)).rejects.toThrow(/encrypted|password/i);
  });
});

describe("bounds", () => {
  it("rejects inputs over 50 MB (text and bytes)", async () => {
    const big = new Uint8Array(50 * 1024 * 1024 + 1);
    await expect(parse("browser-csv", big)).rejects.toBeInstanceOf(ImportError);
    await expect(parse("browser-csv", "x".repeat(50 * 1024 * 1024 + 1))).rejects.toThrow(/too large/i);
    await expect(parse("1password-1pux", big)).rejects.toBeInstanceOf(ImportError);
  });

  it("rejects more than 10 000 items with a clear message", async () => {
    let csv = "name,url,username,password\n";
    for (let i = 0; i < 10_001; i++) csv += `n${i},https://x.example,u,p\n`;
    await expect(parse("browser-csv", csv)).rejects.toThrow(/10000 items/);
    const ok = csv.split("\n").slice(0, 10_001).join("\n") + "\n";
    expect((await parse("browser-csv", ok)).items).toHaveLength(10_000);
  });

  it("ImportError is a VaultError with code import", () => {
    const e = new ImportError("x");
    expect(e).toBeInstanceOf(VaultError);
    expect(e.code).toBe("import");
  });
});

describe("round 1 hardening", () => {
  it("bitwarden: steam:// totp keeps the item with a specific warning; folders nest on /", async () => {
    const json = JSON.stringify({
      folders: [{ id: "a", name: "Work/Cafes" }],
      items: [{ type: 1, name: "Steam", folderId: "a", login: { username: "u", password: "p", totp: "steam://ABCDEFGH" } }],
    });
    const r = await parse("bitwarden-json", json);
    expect(r.items[0]!.payload.totp).toBeUndefined();
    expect(r.warnings).toEqual(['"Steam": Steam Guard codes are not supported, two-factor secret skipped']);
    expect(r.folders).toEqual([
      { tempId: "f1", name: "Work" },
      { tempId: "f2", name: "Cafes", parentTempId: "f1" },
    ]);
    expect(r.items[0]!.folderTempId).toBe("f2");
    const csv = "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\nA/B,0,login,n,,,0,,u,p,\n";
    const rc = await parse("bitwarden-csv", csv);
    expect(rc.folders.map((f) => f.name)).toEqual(["A", "B"]);
  });

  it("folder cap: more than 2000 folders is an ImportError", async () => {
    let csv = "name,folder\n";
    for (let i = 0; i < 12; i++) csv += `n${i},f${i}\n`;
    await expect(parse("generic-csv", csv, { limits: { maxFolders: 10 } })).rejects.toThrow(/folders/);
  });

  it("csv parsing stops early past the item cap", async () => {
    let csv = "name,url,username,password\n";
    for (let i = 0; i < 50; i++) csv += `n${i},https://x.example,u,p\n`;
    await expect(parse("browser-csv", csv, { limits: { maxItems: 5 } })).rejects.toThrow(/at most 5 items/);
  });

  it("generic csv keeps name-only rows", async () => {
    const r = await parse("generic-csv", "name,url\nJust a name,\n,\n");
    expect(r.items.map((i) => i.payload.name)).toEqual(["Just a name"]);
  });

  it("keepass: rejects DTDs and entity declarations", async () => {
    const evil = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><KeePassFile><Root><Group><Name>&a;</Name></Group></Root></KeePassFile>';
    await expect(parse("keepass-xml", evil)).rejects.toThrow(/DTD/);
    await expect(parse("keepass-xml", "<KeePassFile><!ENTITY a 'b'></KeePassFile>")).rejects.toThrow(/DTD/);
  });

  it("keepass: deep nesting becomes an ImportError, not a crash", async () => {
    const depth = 20_000;
    const xml = "<KeePassFile><Root>" + "<Group><Name>g</Name>".repeat(depth) + "</Group>".repeat(depth) + "</Root></KeePassFile>";
    await expect(parse("keepass-xml", xml)).rejects.toBeInstanceOf(ImportError);
  });

  it("keepass: maps KeePassXC TimeOtp-* attributes and expands entities in values", async () => {
    const xml = `<KeePassFile><Root><Group><Name>R</Name><Entry>
      <String><Key>Title</Key><Value>T &amp; Co</Value></String>
      <String><Key>TimeOtp-Secret-Base32</Key><Value>JBSWY3DPEHPK3PXP</Value></String>
      <String><Key>TimeOtp-Length</Key><Value>8</Value></String>
      <String><Key>TimeOtp-Period</Key><Value>60</Value></String>
      <String><Key>TimeOtp-Algorithm</Key><Value>HMAC-SHA-256</Value></String>
    </Entry></Group></Root></KeePassFile>`;
    const r = await parse("keepass-xml", xml);
    expect(r.items[0]!.payload.name).toBe("T & Co");
    expect(r.items[0]!.payload.totp).toMatchObject({ secret: CAFE_TOTP, digits: 8, period: 60, algorithm: "SHA256" });
    expect(r.items[0]!.payload.fields).toEqual([]);
  });

  it("google-authenticator: unknown digits warn and skip", async () => {
    const r = await parse("google-authenticator", migrationUri([{ ...SAMPLE_ENTRIES[0]!, digits: 7 as 2 }, SAMPLE_ENTRIES[1]!]));
    expect(r.items).toHaveLength(1);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/digits/);
  });

  it("google-authenticator: empty secret warns; overlong varint and unknown wire type are ImportErrors", async () => {
    const r = await parse("google-authenticator", migrationUri([{ ...SAMPLE_ENTRIES[0]!, secretBase32: "" }, SAMPLE_ENTRIES[1]!]));
    expect(r.items).toHaveLength(1);
    expect(r.warnings).toHaveLength(1);
    // field 1, wire 0 (varint) with 11 continuation bytes
    await expect(parse("google-authenticator", uriFromBytes([0x08, ...new Array(11).fill(0xff), 0x01]))).rejects.toBeInstanceOf(ImportError);
    // field 7 with wire type 3 (start group), not supported
    await expect(parse("google-authenticator", uriFromBytes([(7 << 3) | 3, 0x01]))).rejects.toBeInstanceOf(ImportError);
  });
});

describe("csv headers", () => {
  it("parseCsvHeaders reads a quoted multi-line first record and uniquifies repeated names", async () => {
    const { parseCsvHeaders } = await import("../src/index.js");
    expect(await parseCsvHeaders('﻿"Na,me";Pass;Pass;Pass\n1;2;3;4')).toEqual(["Na,me", "Pass", "Pass (2)", "Pass (3)"]);
    expect(await parseCsvHeaders('"multi\nline",b\n1,2')).toEqual(["multi\nline", "b"]);
  });
});

describe("files made to be slow (security review 2026-12-23)", () => {
  it("refuses a CSV with more than 1000 columns", async () => {
    const header = (n: number) => `${Array.from({ length: n - 2 }, (_, i) => `h${i}`).join(",")},url,password\nx\n`;
    await expect(parse("browser-csv", header(1001))).rejects.toThrow(ImportError);
    await expect(parse("browser-csv", header(1000))).resolves.toBeDefined();
  });

  it("reads many columns and many web addresses quickly", async () => {
    const start = performance.now();
    const names = Array.from({ length: 997 }, (_, i) => `h${i}`).join(",");
    const wide = await parse("browser-csv", `${names},name,url,password\n` + `${",".repeat(997)}a,https://a.example,p\n`.repeat(2_000));
    expect(wide.items).toHaveLength(2_000);
    const urls = Array.from({ length: 120_000 }, (_, i) => `u${i}`).join("\n");
    const one = await parse("generic-csv", `name,url\na,"${urls}"`, { columnMap: { name: "name", url: "url" } });
    expect(one.items).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(4_000);
  });
});
