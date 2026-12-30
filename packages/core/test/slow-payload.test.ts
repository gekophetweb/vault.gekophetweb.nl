import { describe, expect, it } from "vitest";
import { DecryptError, utf8 } from "../src/index.js";
import { decodePayload } from "../src/item.js";

/*
 * Security audit 2026-12-29, fifteenth round, finding 17: a payload with thousands of wrong entries took 45 ms to refuse, as
 * each of them got an error of its own. With one in every item, a team took a minute to unlock.
 */
describe("a payload with thousands of wrong entries", () => {
  const list = (key: string, entry: string, n: number, last = entry) => utf8(`{"name":"a","${key}":[${[...Array<string>(n - 1).fill(entry), last].join(",")}]}`);
  /** The fastest of five times, in ms. */
  const time = (f: () => unknown) => {
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      f();
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };
  const refused = (bytes: Uint8Array) => () => expect(() => decodePayload(bytes)).toThrow(DecryptError);
  const good = list("fields", '{"name":"a","value":"b","hidden":false}', 1200);

  it.each(["fields", "urls", "passwordHistory"])("is refused at the first of them: %s", (key) => {
    const whole = time(() => decodePayload(good));
    expect(time(refused(list(key, "{}", 16_000)))).toBeLessThan(5 * whole + 5);
  });

  it("one wrong entry at the end of a long list is still found, and a good list still opens", () => {
    refused(list("fields", '{"name":"a","value":"b","hidden":false}', 1200, "{}"))();
    refused(list("urls", '{"url":"https://a.example"}', 1200, '{"url":""}'))();
    expect(decodePayload(good).fields).toHaveLength(1200);
  });
});
