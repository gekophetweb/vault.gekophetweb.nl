import { describe, expect, it } from "vitest";
import { IMPORTERS } from "../src/index.js";

// Security audit 2026-12-28, thirteenth round, finding 21: a KeePass file with long group names, deep down, froze the import page: the
// path of the folder was looked up again for each entry.
describe("many KeePass entries deep down in groups with long names", () => {
  it("are read in about the time they take in the first group", { timeout: 60_000 }, async () => {
    const [depth, length, entries] = [90, 5000, 5000];
    const list = "<Entry><String><Key>Title</Key><Value>a</Value></String></Entry>".repeat(entries);
    const read = async (at: number) => {
      const open = Array.from({ length: depth }, (_, i) => `<Group><Name>${"n".repeat(length)}${i}</Name>${i === at ? list : ""}`).join("");
      const xml = `<KeePassFile><Meta/><Root><Group><Name>r</Name>${open}${"</Group>".repeat(depth)}</Group></Root></KeePassFile>`;
      const start = performance.now();
      const r = await IMPORTERS["keepass-xml"].parse(xml);
      return { ms: performance.now() - start, r };
    };
    await read(0); // warm up
    const [first, deepest] = [await read(0), await read(depth - 1)];
    expect(deepest.r.items).toHaveLength(entries);
    // Each still lands in its own folder: the last one made.
    expect(new Set(deepest.r.items.map((i) => i.folderTempId))).toEqual(new Set([deepest.r.folders.at(-1)!.tempId]));
    expect(deepest.ms).toBeLessThan(first.ms * 3 + 300);
  });
});
