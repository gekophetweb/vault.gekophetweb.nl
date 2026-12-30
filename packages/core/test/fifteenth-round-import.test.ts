import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { IMPORTERS, parseCsvHeaders, type ImportFormatId } from "../src/index.js";
import { DEFAULT_IMPORT_LIMITS } from "../src/import/types.js";

// Security audit 2026-12-29, fifteenth round, findings 18 and 20.
const BW = "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp";
type Row = (i: number) => string;
const CSV: [ImportFormatId, string, Row, Row][] = [
  ["bitwarden-csv", BW, (i) => `,,login,n${i},,,0,https://a${i}.example,u,p${i},`, (i) => `,,card,c${i},,,0,,,,`],
  ["browser-csv", "name,url,username,password,note", (i) => `n${i},https://a${i}.example,u,p${i},`, (i) => `n${i},,,,`],
  ["1password-csv", "Title,Website,Username,Password", (i) => `n${i},https://a${i}.example,u,p${i}`, (i) => `n${i},,,`],
  ["generic-csv", "name,url,username,password", (i) => `n${i},https://a${i}.example,u,p${i}`, () => `,,,`],
];
const names = (r: { items: { payload: { name: string } }[] }) => r.items.map((i) => i.payload.name);

describe("a CSV with more rows than an import can hold (finding 18)", () => {
  /** 20 rows of which every fifth is skipped, so 16 logins, with room for `max`. */
  const file = (head: string, good: Row, skipped: Row, between = "") => [head, ...Array.from({ length: 20 }, (_, i) => (i % 5 === 0 ? skipped(i) : good(i)) + between)].join("\n");

  it.each(CSV)("%s: is refused, instead of losing the last logins without a word", async (f, head, good, skipped) => {
    await expect(IMPORTERS[f].parse(file(head, good, skipped), { limits: { maxItems: 17 } })).rejects.toThrow(/at most 17 items, and this CSV has more rows/);
  });
  it.each(CSV)("%s, control: one that just fits loses nothing", async (f, head, good, skipped) => {
    expect((await IMPORTERS[f].parse(file(head, good, skipped), { limits: { maxItems: 20 } })).items).toHaveLength(16);
  });
  it.each(CSV)("%s: blank lines between the rows cost no login", async (f, head, good, skipped) => {
    const r = await IMPORTERS[f].parse(file(head, good, skipped, "\n"), { limits: { maxItems: 20 } });
    expect(names(r)).toContain("n19");
    expect(r.items).toHaveLength(16);
  });
  it("a file that is nearly all blank lines is refused too, not cut off", async () => {
    const [f, head, good] = CSV[1]!;
    await expect(IMPORTERS[f].parse(`${head}\n${"\n".repeat(500)}${good(1)}`, { limits: { maxItems: 20 } })).rejects.toThrow(/at most 20 items, and this CSV has more rows/);
  });
  it("control: the names of the columns are read from a file of any length", async () => {
    expect(await parseCsvHeaders(file(CSV[1]![1], CSV[1]![2], CSV[1]![3]))).toEqual(["name", "url", "username", "password", "note"]);
  });
});

describe("a file with only entries that can't be imported (finding 20)", () => {
  const many = (entry: string, n: number) => Array(n).fill(entry).join(",");
  const pux = (data: string) => zipSync({ "export.data": new TextEncoder().encode(data) });
  const onePux = (fields: string) => pux(`{"accounts":[{"vaults":[{"items":[{"item":{"categoryUuid":"001","details":{"sections":[{"fields":[${fields}]}]}}}]}]}]}`);
  const FILES: [ImportFormatId, (n: number) => string | Uint8Array][] = [
    ["aegis-json", (n) => `{"db":{"entries":[${many("{}", n)}]}}`],
    ["2fas", (n) => `{"services":[${many("{}", n)}]}`],
    ["otpauth-list", (n) => "otpauth://hotp/x\n".repeat(n)],
    ["1password-1pux", (n) => onePux(many('{"value":{"totp":"!"}}', n))],
  ];

  it.each(FILES)("%s: stops, instead of going on for as long as the file is", async (f, file) => {
    await expect(IMPORTERS[f].parse(file(300), { limits: { maxWarnings: 200 } })).rejects.toThrow(/Too many entries/);
    expect(DEFAULT_IMPORT_LIMITS.maxWarnings).toBeLessThanOrEqual(20_000);
  });
  it.each(FILES)("%s, control: a few of those are only warnings", async (f, file) => {
    expect((await IMPORTERS[f].parse(file(50))).warnings.length).toBeGreaterThanOrEqual(50);
  });
});
