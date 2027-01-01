import { describe, expect, it } from "vitest";
import { IMPORTERS, type ImportFormatId } from "@vault/core";
import { readImportFile, runImport } from "./import-flow";

// Security audit 2026-12-31, sixteenth round, findings 16 and 17: passwords an import changed or lost without a word. The page's own
// readImportFile, the real importers and runImport; the vault it saves into is a list.
const HEAD = "name,url,username,password";
const imported = async (format: ImportFormatId, file: Blob) => {
  const r = await IMPORTERS[format].parse(await readImportFile(format, file));
  const saved: string[] = [];
  const out = await runImport({ saveFolder: async () => "f", saveItem: async (_id, p) => String(saved.push(p.password ?? "")) }, r);
  return { passwords: saved, warnings: r.warnings, skipped: out.skipped };
};
/** Text as Windows-1252, as Excel's "CSV (Comma delimited)" writes it. */
const ansi = (s: string) => Uint8Array.from([...s].map((c) => (c === "€" ? 0x80 : c.charCodeAt(0))));

describe("a CSV that isn't UTF-8", () => {
  const rows = [HEAD, "Bank,https://bank.example,jan,Café€2024!x", "Mail,https://mail.example,jan,Zoë-Müller-88", "Shop,https://shop.example,jan,plain-ascii-1"].join("\r\n");
  const all = ["Café€2024!x", "Zoë-Müller-88", "plain-ascii-1"];
  /** Text as UTF-16 with its mark, as Excel's "Unicode Text" writes it. */
  const utf16 = (big: boolean) => {
    const view = new DataView(new ArrayBuffer(2 * rows.length + 2));
    [...("\ufeff" + rows)].forEach((c, i) => view.setUint16(2 * i, c.charCodeAt(0), !big));
    return new Blob([view.buffer]);
  };
  it("as UTF-8, with or without its mark, and as UTF-16 every password comes over", async () => {
    for (const file of [new Blob([rows]), new Blob(["\ufeff" + rows]), utf16(false), utf16(true)]) expect((await imported("browser-csv", file)).passwords).toEqual(all);
  });
  it("as Windows-1252 it is refused, and nothing is saved", async () => {
    for (const f of ["browser-csv", "generic-csv"] as const) await expect(imported(f, new Blob([ansi(rows)]))).rejects.toThrow("isn't saved as UTF-8");
  });
});

describe("a CSV with two kinds of line ends", () => {
  const login = (i: number) => `n${i},https://a${i}.example,u${i},p${i}`;
  const some = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => login(from + i));
  it.each(["\n", "\r\n"])("100 logins with %j come over", async (nl) => {
    expect((await imported("browser-csv", new Blob([[HEAD, ...some(0, 100)].join(nl)]))).passwords).toHaveLength(100);
  });
  it("60 with CRLF and 40 with LF: all of them come over", async () => {
    for (const f of ["browser-csv", "generic-csv"] as const) {
      const r = await imported(f, new Blob([`${[HEAD, ...some(0, 60)].join("\r\n")}\r\n${some(60, 100).join("\n")}`]));
      expect(r.passwords).toEqual(Array.from({ length: 100 }, (_, i) => `p${i}`));
    }
  });
});

describe("a CSV whose first line ends with LF and the others with CRLF", () => {
  it("no password gets an invisible sign at its end", async () => {
    const r = await imported("browser-csv", new Blob(["name,url,username,password\nn0,https://a0.example,u0,p0\r\nn1,https://a1.example,u1,p1\r\n"]));
    expect(r.passwords).toEqual(["p0", "p1"]);
  });
});
