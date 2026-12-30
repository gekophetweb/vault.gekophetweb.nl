import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/index.js";

/* Security audit 2026-12-29, fifteenth round, finding 17: refusing an answer of 1 MB with only wrong rows took 7 s and 1 GB. */
describe("an answer with hundreds of thousands of wrong rows", () => {
  const ROW = '{"id":"0190a0a0-0000-7000-8000-0000000000e5","folderId":null,"wrappedItemKey":"v1.a","payloadEnc":"v1.a","revision":1,"updatedAt":"a","deletedAt":null}';
  const rows = (row: string, chars = 1_000_000) => Array<string>(Math.floor(chars / (row.length + 1))).fill(row).join(",");
  const answer = (o: { items?: string; teams?: string }) => `{"revision":1,"epoch":"a","reset":false,"folders":[],"items":[${o.items ?? ""}]${o.teams === undefined ? "" : `,"teams":[${o.teams}]`}}`;
  const sync = async (body: string) => {
    const api = createApiClient({ baseUrl: "https://x.test", getTokens: () => ({ accessToken: "a", refreshToken: "b" }), setTokens: () => undefined, onLoggedOut: () => undefined, fetch: async () => new Response(body) });
    const start = performance.now();
    const out = await api.sync().then(
      (r) => r.items.length,
      (e: Error) => e.message,
    );
    return { ms: performance.now() - start, out };
  };

  it("is refused about as fast as a good one is read", { timeout: 120_000 }, async () => {
    await sync(answer({ items: rows(ROW) }));
    const good = await sync(answer({ items: rows(ROW) }));
    expect(good.out).toBe(Math.floor(1_000_000 / (ROW.length + 1)));
    for (const bad of [answer({ items: rows("{}") }), answer({ items: `${ROW},${rows("{}")}` }), answer({ teams: rows("{}") })]) {
      const r = await sync(bad);
      expect(r.out).toBe("Unexpected response shape");
      expect(r.ms).toBeLessThan(good.ms * 5 + 500);
    }
  });
});
