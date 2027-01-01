import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { EXPORT_TOO_LARGE, IMPORTERS, MAX_EXPORT_CHARS, createTeamKey, decryptTeamNotes, encryptTeamNotes, exportEncrypted, importEncrypted, newItemPayload } from "../src/index.js";
import { encrypt, randomBytes } from "../src/crypto/aead.js";
import { deriveMasterKey } from "../src/crypto/kdf.js";
import { toB64url, utf8 } from "../src/crypto/encoding.js";
import { teamNotesAad } from "../src/team.js";

// Security audit 2026-12-31, sixteenth round. Times are far above what the fixed code needs, and far below what it took before.
const ms = async (f: () => Promise<unknown>) => {
  const t = performance.now();
  const error = await f().then(() => null, (e: Error) => e.message);
  return { took: performance.now() - t, error };
};

describe("an encrypted export of a full vault (finding 18)", () => {
  const data = (n: number, notes: number) => ({
    folders: [],
    items: Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, folderId: null, payload: newItemPayload({ name: "n" + i, password: "p" + i, notes: "x".repeat(notes) }) })),
  });
  it("of over 50 MB can be opened again", async () => {
    const file = await exportEncrypted(data(1_100, 36_000), "pw");
    expect(file.length).toBeGreaterThan(50 * 1024 * 1024);
    expect((await importEncrypted(file, "pw")).items).toHaveLength(1_100);
  }, 60_000);
  it("is refused when it is made, where it would be too large to open", async () => {
    const one = newItemPayload({ name: "n", notes: "x".repeat(1_000_000) });
    const items = Array.from({ length: Math.ceil((MAX_EXPORT_CHARS * 0.75) / 1_000_000) + 1 }, (_, i) => ({ id: String(i), folderId: null, payload: one }));
    await expect(exportEncrypted({ folders: [], items }, "pw")).rejects.toMatchObject({ code: EXPORT_TOO_LARGE });
  }, 60_000);
});

describe("files with very many empty entries (finding 19)", () => {
  it("an encrypted export of 1.2 million is refused at once", async () => {
    const kdf = { alg: "argon2id", memoryKiB: 65536, iterations: 3, parallelism: 1 } as const;
    const salt = randomBytes(16);
    const key = await deriveMasterKey("pw", salt, kdf);
    const inner = `{"folders":[],"items":[${"{},".repeat(1_200_000)}{}]}`;
    const file = JSON.stringify({ format: "vault-export", version: 1, kdf, salt: toB64url(salt), data: await encrypt(key, utf8(inner), utf8("vault-export")) });
    const r = await ms(() => importEncrypted(file, "pw"));
    expect(r.error).not.toBeNull();
    expect(r.took).toBeLessThan(5_000);
  }, 60_000);
  it("a 1Password file of 30 million is refused before it is parsed", async () => {
    const zip = zipSync({ "export.data": utf8(`{"accounts":[{"vaults":[{"items":[${"{},".repeat(30_000_000)}{}]}]}]}`) }, { level: 1 });
    const r = await ms(() => IMPORTERS["1password-1pux"].parse(zip));
    expect(r.error).not.toBeNull();
    expect(r.took).toBeLessThan(8_000);
  }, 60_000);
});

describe("a team's list of passwords to change (finding 4)", () => {
  const ref = { teamId: "00000000-0000-4000-8000-000000000001", keyVersion: 1 };
  it("keeps each item once", async () => {
    const key = createTeamKey();
    const enc = await encryptTeamNotes(key, ref, { removals: [{ email: "a@b.example", at: "x", itemIds: Array(20_000).fill(ref.teamId), done: Array(20_000).fill(ref.teamId) }] });
    const [r] = (await decryptTeamNotes(key, ref, enc)).removals;
    expect([r!.itemIds, r!.done]).toEqual([[ref.teamId], [ref.teamId]]);
  });
  it("with 370,000 empty removals is refused at once", async () => {
    const key = createTeamKey();
    const enc = await encrypt(key, utf8(`{"removals":[${"{},".repeat(370_000)}{}]}`), teamNotesAad(ref));
    const r = await ms(() => decryptTeamNotes(key, ref, enc));
    expect(r.error).not.toBeNull();
    expect(r.took).toBeLessThan(3_000);
  });
});

describe("a CSV with more than one kind of line end (finding 17)", () => {
  const HEAD = "name,url,username,password";
  const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `n${from + i},https://a${from + i}.example,u,p${from + i}`);
  const passwords = async (text: string) => (await IMPORTERS["browser-csv"].parse(text)).items.map((i) => i.payload.password);
  const all = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
  it.each([
    ["60 rows with CRLF and 40 with LF", `${[HEAD, ...rows(0, 60)].join("\r\n")}\r\n${rows(60, 100).join("\n")}`],
    ["CRLF after the header only", `${HEAD}\r\n${rows(0, 100).join("\n")}`],
    ["LF after the header only", `${HEAD}\n${rows(0, 100).join("\r\n")}\r\n`],
    ["CR alone", [HEAD, ...rows(0, 100)].join("\r")],
  ])("%s: every row comes over as it is", async (_, text) => {
    expect(await passwords(text)).toEqual(all(100));
  });
  it("keeps the line ends inside quotes", async () => {
    expect(await passwords(`${HEAD}\nn0,https://a.example,u,"p\r\n0"\r\n`)).toEqual(["p\r\n0"]);
  });
  it("says so when a row has more values than the header has names", async () => {
    await expect(passwords(`${HEAD}\nn0,https://a.example,u,p0,extra,more`)).rejects.toThrow("more values");
  });
});
