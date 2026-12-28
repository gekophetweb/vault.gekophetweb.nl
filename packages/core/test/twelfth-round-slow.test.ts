import { describe, expect, it } from "vitest";
import { IMPORTERS, matchItem, matchUrl, type UrlRule } from "../src/index.js";

// Security audit 2026-12-26, eleventh round, finding 8: what a team member saves, or a file someone was sent, must not freeze the app.
// The old code took 27 and 24 seconds on these; the limit is wide so that a busy computer doesn't fail it.
const LIMIT_MS = 3000;
const timed = (f: () => unknown) => {
  const start = performance.now();
  f();
  return performance.now() - start;
};

describe("addresses of very many items", () => {
  it.each(["domain", "host", "exact"] as const)("1,000 items with 3,480 addresses each are compared quickly (%s)", (match) => {
    // In half of them the site's own name, where it doesn't count: the address must be read to know.
    const urls = Array.from({ length: 3480 }, (_, i) => ({ url: i % 2 ? `a${i}.io` : `b${i}.io/x.example`, match }));
    expect(timed(() => { for (let n = 0; n < 1000; n++) expect(matchItem("https://login.x.example/a", urls)).toBeNull(); })).toBeLessThan(LIMIT_MS);
  }, 120_000);

  it("also when every address is of the site itself", () => {
    const urls = Array.from({ length: 3480 }, (_, i) => ({ url: `a${i}.x.example`, match: "domain" as const }));
    expect(timed(() => { for (let n = 0; n < 1000; n++) expect(matchItem("https://login.x.example/a", urls)).toBe("domain"); })).toBeLessThan(LIMIT_MS);
  }, 120_000);

  it("an item is matched by its first 500 addresses", () => {
    const at = (n: number) => [...Array.from({ length: n }, (_, i) => ({ url: `https://a${i}.example`, match: "host" as const })), { url: "https://x.test", match: "host" as const }];
    expect(matchItem("https://x.test/", at(499))).toBe("host");
    expect(matchItem("https://x.test/", at(500))).toBeNull();
  });

  it("the best match is still found, as when each address is compared by itself", () => {
    const tabs = ["https://login.x.example/a", "https://X.example.:443/a/", "http://10.0.0.1:81/", "http://[::1]/", "https://a.github.io/", "https://localhost/", "about:blank", "https://xn--bcher-kva.example/"];
    const urls = ["https://x.example", "LOGIN.X.example/a", "https://login.x.example/a", "http://10.0.0.1", "[::1]", "https://b.a.github.io", "https://b.github.io", "https://github.io", "localhost:3000", "https://x.example@evil.test", "https://evil.test/x.example", "https://notx.example", "https://b\u00fccher.example", "https://login.x.example%2f", "https://\u212aevin.example", ""];
    const rank = { exact: 3, host: 2, domain: 1 };
    for (const tab of tabs) {
      for (const rules of [["domain", "host", "exact"], ["exact", "domain", "never"], ["host", "never", "domain"]] as UrlRule[][]) {
        const list = urls.map((url, i) => ({ url, match: rules[i % 3]! }));
        const one = list.map((u) => matchUrl(tab, u.url, u.match)).reduce((a, b) => ((b ? rank[b] : 0) > (a ? rank[a] : 0) ? b : a), null);
        expect([tab, matchItem(tab, list)]).toEqual([tab, one]);
      }
    }
  });
});

describe("a file with folders in folders in folders", () => {
  it("1 MB with 500 entries, each in its own part of a very deep tree, is read quickly", async () => {
    const deep = Array.from({ length: 1000 }, () => "a").join("/");
    const csv = ["folder,name,username,password", ...Array.from({ length: 500 }, (_, i) => `${deep}/${i},n${i},u,p`)].join("\n");
    const start = performance.now();
    const r = await IMPORTERS["generic-csv"].parse(csv);
    expect(performance.now() - start).toBeLessThan(LIMIT_MS);
    expect(r.folders).toHaveLength(1500);
    expect(r.items.map((i) => i.folderTempId)).toEqual(Array.from({ length: 500 }, (_, i) => `f${1001 + i}`));
  }, 120_000);

  it("folders with the same name in different places stay apart", async () => {
    const r = await IMPORTERS["generic-csv"].parse("folder,name,username,password\na/b,1,u,p\nc/b,2,u,p\na/b,3,u,p\nb,4,u,p\n");
    const path = (id: string | undefined): string => {
      const f = r.folders.find((x) => x.tempId === id)!;
      return f.parentTempId ? `${path(f.parentTempId)}/${f.name}` : f.name;
    };
    expect(r.items.map((i) => path(i.folderTempId))).toEqual(["a/b", "c/b", "a/b", "b"]);
    expect(r.folders).toHaveLength(5);
  });
});
