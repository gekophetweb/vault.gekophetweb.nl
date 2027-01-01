import { describe, expect, it } from "vitest";
import {
  DecryptError,
  EXPORT_KDF_MAX,
  MAX_EXPORT_CHARS,
  VaultError,
  inspectEncryptedExport,
  DEFAULT_KDF,
  IMPORTERS,
  ImportError,
  KdfParamsError,
  exportCsv,
  defuseFormula,
  exportEncrypted,
  exportPlainJson,
  importEncrypted,
  newItemPayload,
  type ExportData,
} from "../src/index.js";

const data: ExportData = {
  folders: [
    { id: "f-1", name: "Work", parentId: null },
    { id: "f-2", name: "Cafés", parentId: "f-1" },
  ],
  items: [
    {
      id: "i-1",
      folderId: "f-2",
      payload: newItemPayload({
        name: "Café ☕",
        username: "barista",
        password: 'p@ss,"word"',
        urls: [
          { url: "https://cafe.example.com", match: "domain" },
          { url: "https://cafe.example.org", match: "exact" },
        ],
        totp: { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30, issuer: "Cafe", label: "barista" },
        notes: "Recovery: 1234, 5678\nsecond line",
        fields: [{ name: "pin", value: "0000", hidden: true }],
        futureKey: { keep: "me" },
      }),
    },
    { id: "i-2", folderId: null, payload: newItemPayload({ name: "=SUM(A1)", password: "+1", notes: "@cmd" }) },
  ],
};

describe("encrypted export", () => {
  it("round-trips, keeping unknown payload keys, and has the documented envelope", async () => {
    const json = await exportEncrypted(data, "correct horse");
    const env = JSON.parse(json);
    expect(env.format).toBe("vault-export");
    expect(env.version).toBe(1);
    expect(env.kdf).toEqual(DEFAULT_KDF);
    expect(typeof env.salt).toBe("string");
    expect(env.data).toMatch(/^v1\./);
    expect(json).not.toContain("barista");
    const back = await importEncrypted(json, "correct horse");
    expect(back).toEqual(data);
    expect((back.items[0]!.payload as Record<string, unknown>).futureKey).toEqual({ keep: "me" });
  }, 30_000);

  it("uses a fresh salt each time", async () => {
    const a = JSON.parse(await exportEncrypted({ folders: [], items: [] }, "pw"));
    const b = JSON.parse(await exportEncrypted({ folders: [], items: [] }, "pw"));
    expect(a.salt).not.toBe(b.salt);
  }, 30_000);

  it("rejects the wrong password with DecryptError", async () => {
    const json = await exportEncrypted(data, "right");
    await expect(importEncrypted(json, "wrong")).rejects.toBeInstanceOf(DecryptError);
  }, 30_000);

  it("rejects non-JSON, wrong format and wrong version with ImportError", async () => {
    await expect(importEncrypted("{nope", "x")).rejects.toBeInstanceOf(ImportError);
    // An item nested deeper than any app writes, which nothing could save (security review 2026-12-25, seventh round).
    const deep = JSON.parse('{"0":'.repeat(40) + "1" + "}".repeat(40)) as unknown;
    const nested = await exportEncrypted({ folders: [], items: [{ id: "i", folderId: null, payload: { ...newItemPayload({ name: "P" }), x: deep } }] }, "correct horse");
    await expect(importEncrypted(nested, "correct horse")).rejects.toBeInstanceOf(ImportError);
    await expect(importEncrypted(JSON.stringify({ format: "other", version: 1 }), "x")).rejects.toBeInstanceOf(ImportError);
    const json = JSON.parse(await exportEncrypted({ folders: [], items: [] }, "x"));
    await expect(importEncrypted(JSON.stringify({ ...json, version: 2 }), "x")).rejects.toBeInstanceOf(ImportError);
  }, 30_000);

  it("rejects a weak or absurd embedded kdf before deriving anything", async () => {
    const json = JSON.parse(await exportEncrypted({ folders: [], items: [] }, "x"));
    const weak = { ...json, kdf: { alg: "argon2id", memoryKiB: 8, iterations: 1, parallelism: 1 } };
    await expect(importEncrypted(JSON.stringify(weak), "x")).rejects.toBeInstanceOf(KdfParamsError);
    const huge = { ...json, kdf: { alg: "argon2id", memoryKiB: 64 * 1024 * 1024, iterations: 3, parallelism: 1 } };
    await expect(importEncrypted(JSON.stringify(huge), "x")).rejects.toBeInstanceOf(KdfParamsError);
    const other = { ...json, kdf: { alg: "scrypt", memoryKiB: 65536, iterations: 3, parallelism: 1 } };
    await expect(importEncrypted(JSON.stringify(other), "x")).rejects.toBeInstanceOf(KdfParamsError);
  }, 30_000);
});

describe("plain exports", () => {
  it("one item with half a character in its 2FA label doesn't stop the CSV (security review 2026-12-24, fifth round)", () => {
    const totp = { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1" as const, digits: 6 as const, period: 30, label: "a\ud800b", issuer: "Bank" };
    const item = { ...data.items[0]!, payload: { ...data.items[0]!.payload, totp } };
    const csv = exportCsv({ folders: [], items: [item, data.items[0]!] });
    expect(csv).toContain("otpauth://totp/Bank:a%EF%BF%BDb?secret=JBSWY3DPEHPK3PXP");
  });

  it("exportPlainJson is the ExportData as JSON", () => {
    expect(JSON.parse(exportPlainJson(data))).toEqual(JSON.parse(JSON.stringify(data)));
  });

  it("exportCsv writes the documented columns, urls newline-joined, totp as otpauth URI, folder path", () => {
    const csv = exportCsv(data);
    expect(csv.split("\n")[0]).toBe("folder,name,username,password,url,totp,notes");
    expect(csv).toContain("Work/Cafés");
    expect(csv).toContain("otpauth://totp/Cafe:barista?secret=JBSWY3DPEHPK3PXP");
    expect(csv).toContain("https://cafe.example.com\nhttps://cafe.example.org");
  });

  it("does not alter values that look like spreadsheet formulas", () => {
    const rows = exportCsv(data).split("\n");
    expect(rows.some((r) => r.startsWith(",=SUM(A1),,+1,"))).toBe(true);
  });

  it("with defuseFormulas, a cell that would start a formula gets a leading ' (and nothing else changes)", () => {
    const rows = exportCsv(data, { defuseFormulas: true }).split("\n");
    expect(rows.some((r) => r.startsWith(",'=SUM(A1),,'+1,"))).toBe(true);
    expect(defuseFormula("-x")).toBe("'-x");
    expect(defuseFormula("@x")).toBe("'@x");
    expect(defuseFormula("\tx")).toBe("'\tx");
    expect(defuseFormula("a=b")).toBe("a=b");
    expect(defuseFormula("")).toBe("");
    // The header and every other value are as without it.
    const plain = exportCsv(data).split("\n");
    expect(rows[0]).toBe(plain[0]);
    expect(rows.length).toBe(plain.length);
  });

  it("defuseFormula covers a formula that starts a cell only when the file is split on ; (as Excel does in many countries)", () => {
    expect(defuseFormula("Shop;=cmd()")).toBe("Shop;'=cmd()");
    expect(defuseFormula("a; +1;-2;b")).toBe("a;' +1;'-2;b");
    // Then a quote in the middle of a line protects nothing: a new line in the notes starts a row, a quote a cell.
    expect(defuseFormula("note\n=cmd()\r\n@x")).toBe("note\n'=cmd()\r\n'@x");
    expect(defuseFormula('a;"=cmd()"')).toBe(`a;'"=cmd()"`);
    expect(defuseFormula("a\t=cmd()")).toBe("a\t'=cmd()");
    // Nothing that starts no formula changes.
    for (const v of ["a;b=c;d-e", "x\ny-z", "user@example.com", "p;", "a;;b"]) expect(defuseFormula(v)).toBe(v);
  });

  it("a team's CSV read as ;-separated has no cell that starts a formula", () => {
    const evil = "x;=1+1;\"=2+2\"\n=3+3\r\n\"@y\";\t-4";
    const base = data.items[0]!;
    const csv = exportCsv(
      { ...data, folders: data.folders.map((f) => ({ ...f, name: evil })), items: data.items.map((i) => ({ ...i, payload: { ...i.payload, name: evil, username: evil, password: evil, notes: evil } })) },
      { defuseFormulas: true },
    );
    expect(base).toBeDefined();
    // A quote only means something at the start of a cell; what follows the closing one is kept as text.
    const cells: string[] = [];
    for (let i = 0; i <= csv.length; ) {
      let cell = "";
      if (csv[i] === '"') {
        for (i++; i < csv.length; i++) {
          if (csv[i] !== '"') cell += csv[i];
          else if (csv[i + 1] === '"') cell += csv[i++];
          else {
            i++;
            break;
          }
        }
      }
      while (i < csv.length && !";\r\n".includes(csv[i]!)) cell += csv[i++];
      cells.push(cell);
      i++;
    }
    expect(cells.length).toBeGreaterThan(10);
    expect(cells.filter((c) => /^\s*[=+\-@]/.test(c))).toEqual([]);
  });

  it("exportCsv -> generic-csv import keeps every CSV column (and only those)", async () => {
    const r = await IMPORTERS["generic-csv"].parse(exportCsv(data));
    expect(r.warnings).toEqual([]);
    expect(r.items).toHaveLength(2);
    const [a, b] = r.items.map((i) => i.payload);
    expect(a!.name).toBe("Café ☕");
    expect(a!.username).toBe("barista");
    expect(a!.password).toBe('p@ss,"word"');
    expect(a!.urls.map((u) => u.url)).toEqual(["https://cafe.example.com", "https://cafe.example.org"]);
    expect(a!.totp).toMatchObject({ secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30, issuer: "Cafe", label: "barista" });
    expect(a!.notes).toBe("Recovery: 1234, 5678\nsecond line");
    expect(r.folders).toEqual([
      { tempId: "f1", name: "Work" },
      { tempId: "f2", name: "Cafés", parentTempId: "f1" },
    ]);
    expect(r.items[0]!.folderTempId).toBe("f2");
    expect(b).toMatchObject({ name: "=SUM(A1)", password: "+1", notes: "@cmd" });
    expect(r.items[1]!.folderTempId).toBeUndefined();
    // known lossiness: not CSV columns
    expect(a!.fields).toEqual([]);
    expect(a!.favorite).toBe(false);
    expect(a!.passwordHistory).toEqual([]);
    expect(a!.urls.map((u) => u.match)).toEqual(["host", "host"]);
    expect((a as Record<string, unknown>).futureKey).toBeUndefined();
  });
});

describe("export hardening", () => {
  const empty: ExportData = { folders: [], items: [] };
  const kdf = (o: Partial<typeof DEFAULT_KDF>) => ({ ...DEFAULT_KDF, ...o });

  it("keeps unknown keys on the top level, folders and items", async () => {
    const withExtras = {
      futureTop: 1,
      folders: [{ id: "f", name: "n", parentId: null, futureFolder: "x" }],
      items: [{ id: "i", folderId: "f", futureItem: [1], payload: newItemPayload({ name: "a" }) }],
    } as unknown as ExportData;
    const back = (await importEncrypted(await exportEncrypted(withExtras, "pw"), "pw")) as unknown as { futureTop: number; folders: { futureFolder: string }[]; items: { futureItem: number[] }[] };
    expect(back.futureTop).toBe(1);
    expect(back.folders[0]!.futureFolder).toBe("x");
    expect(back.items[0]!.futureItem).toEqual([1]);
  }, 30_000);

  it("export refuses params outside the range import accepts, and an empty password", async () => {
    await expect(exportEncrypted(empty, "pw", kdf({ memoryKiB: 1024 }))).rejects.toBeInstanceOf(KdfParamsError);
    await expect(exportEncrypted(empty, "pw", kdf({ iterations: EXPORT_KDF_MAX.iterations + 1 }))).rejects.toBeInstanceOf(KdfParamsError);
    await expect(exportEncrypted(empty, "pw", kdf({ parallelism: EXPORT_KDF_MAX.parallelism + 1 }))).rejects.toBeInstanceOf(KdfParamsError);
    await expect(exportEncrypted(empty, "pw", kdf({ memoryKiB: EXPORT_KDF_MAX.memoryKiB + 1 }))).rejects.toBeInstanceOf(KdfParamsError);
    const e = await exportEncrypted(empty, "", DEFAULT_KDF).catch((x) => x);
    expect(e).toBeInstanceOf(VaultError);
    expect(e.code).toBe("export_password");
  });

  it("import refuses iteration and parallelism caps before deriving, and inspect shows the kdf", async () => {
    const json = JSON.parse(await exportEncrypted(empty, "x"));
    for (const k of [kdf({ iterations: 11 }), kdf({ parallelism: 17 }), kdf({ parallelism: 0 })]) {
      const s = JSON.stringify({ ...json, kdf: k });
      await expect(importEncrypted(s, "x")).rejects.toBeInstanceOf(KdfParamsError);
      expect(() => inspectEncryptedExport(s)).toThrow(KdfParamsError);
    }
    expect(inspectEncryptedExport(JSON.stringify(json)).kdf).toEqual(DEFAULT_KDF);
    expect(() => inspectEncryptedExport("nope")).toThrow(ImportError);
    expect(Object.isFrozen(EXPORT_KDF_MAX)).toBe(true);
    expect(EXPORT_KDF_MAX).toEqual({ memoryKiB: 524_288, iterations: 10, parallelism: 16 });
  }, 30_000);

  it("importEncrypted enforces the 256 MB input cap", async () => {
    await expect(importEncrypted("x".repeat(MAX_EXPORT_CHARS + 1), "x")).rejects.toThrow(/too large/);
  });
});
