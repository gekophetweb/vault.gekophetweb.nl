import { describe, expect, it } from "vitest";
import { IMPORTERS, exportCsv, matchUrl, newItemPayload } from "../src/index.js";
import { fromBase64 } from "../src/import/util.js";

// Security review 2026-12-23, fourth round (L12): input someone else wrote must not freeze or break the tab.
// The old code took many seconds on these; the limit is wide so that a busy computer doesn't fail it.
const LIMIT_MS = 1500;
const timed = async (f: () => unknown) => {
  const start = performance.now();
  await f();
  return performance.now() - start;
};

describe("input that took far too long", () => {
  it("base64 with very many = signs before the end", async () => {
    const data = "=".repeat(200_000) + "x";
    expect(await timed(() => expect(fromBase64(data)).toBeUndefined())).toBeLessThan(LIMIT_MS);
    const parse = () => IMPORTERS["google-authenticator"].parse(`otpauth-migration://offline?data=${data}`).catch(() => undefined);
    expect(await timed(parse)).toBeLessThan(LIMIT_MS);
  }, 120_000);

  it("base64 is still read with and without padding", () => {
    for (const s of ["aGk=", "aGk", "aGk=="]) expect(fromBase64(s)).toEqual(new Uint8Array([104, 105]));
    expect(fromBase64("a=Gk")).toBeUndefined();
    expect(fromBase64("====")).toEqual(new Uint8Array(0));
  });

  it("a web address with very many slashes", async () => {
    const url = `https://a.example/${"/".repeat(200_000)}x`;
    expect(await timed(() => matchUrl("https://a.example/login", url, "exact"))).toBeLessThan(LIMIT_MS);
  }, 120_000);
});

describe("folder paths in a CSV export", () => {
  const chain = (names: string[]) => names.map((name, i) => ({ id: `f${i}`, name, parentId: i ? `f${i - 1}` : null }));
  const item = (id: string, folderId: string) => ({ id, folderId, payload: newItemPayload({ name: id }) });
  const pathOf = (names: string[]) => exportCsv({ folders: chain(names), items: [item("x", `f${names.length - 1}`)] } as never).split("\n")[1]!.split(",")[0]!;

  it("very deep folders with long names don't blow it up", async () => {
    const folders = chain(Array.from({ length: 2000 }, () => "n".repeat(3000)));
    const items = Array.from({ length: 20 }, (_, i) => item(`i${i}`, "f1999"));
    let csv = "";
    expect(await timed(() => (csv = exportCsv({ folders, items } as never)))).toBeLessThan(LIMIT_MS);
    expect(csv.split("\n")).toHaveLength(21);
    expect(csv.length).toBeLessThan(20 * 1200);
  }, 120_000);

  it("an ordinary path is whole; a far too long one keeps the folders nearest to the item", () => {
    expect(pathOf(["Work", "Clients", "Bakery"])).toBe("Work/Clients/Bakery");
    const names = Array.from({ length: 300 }, (_, i) => `folder ${i}`);
    const path = pathOf(names);
    expect(path.startsWith("…/")).toBe(true);
    expect(path.endsWith("/folder 298/folder 299")).toBe(true);
    expect(path.length).toBeLessThanOrEqual(1002);
    expect(pathOf(["n".repeat(5000)]).length).toBeLessThanOrEqual(1002);
  });

  it("folders that hold each other still end", () => {
    const folders = [{ id: "a", name: "A", parentId: "b" }, { id: "b", name: "B", parentId: "a" }];
    expect(exportCsv({ folders, items: [item("x", "a")] } as never).split("\n")[1]).toMatch(/^B\/A,/);
  });
});
