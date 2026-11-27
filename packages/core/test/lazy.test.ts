import { describe, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => ({ papaparse: 0, fxp: 0, fflate: 0 }));
vi.mock("papaparse", async (orig) => {
  loaded.papaparse++;
  return orig();
});
vi.mock("fast-xml-parser", async (orig) => {
  loaded.fxp++;
  return orig();
});
vi.mock("fflate", async (orig) => {
  loaded.fflate++;
  return orig();
});

describe("lazy importers", () => {
  it("importing @vault/core evaluates none of the parser libraries; a parse loads only its own", async () => {
    const core = await import("../src/index.js");
    expect(loaded).toEqual({ papaparse: 0, fxp: 0, fflate: 0 });
    const csv = "name,url,username,password\nA,https://a.example,u,p\n";
    expect((await core.IMPORTERS["browser-csv"].parse(csv)).items).toHaveLength(1);
    expect(loaded).toEqual({ papaparse: 1, fxp: 0, fflate: 0 });
    core.exportCsv({ folders: [], items: [] });
    expect(loaded.fxp + loaded.fflate).toBe(0);
    // Cold runs transform the whole core module graph (incl. the EFF wordlist) on first import.
  }, 60_000);
});
