import { describe, expect, it } from "vitest";
import vector from "../test-vectors/space-list.json";
import { encryptWithIv } from "../src/crypto/aead.js";
import { fromB64url } from "../src/crypto/encoding.js";
import { encodeSpaceList, spaceListAad } from "../src/space-list.js";
import { mergeAnchors, mergeTrust, type TeamKeyAnchor } from "../src/index";
import {
  DecryptError,
  decryptSpaceList,
  encrypt,
  encryptSpaceList,
  generateKey,
  mergeSpaceLists,
  utf8,
  type SpaceList,
  type SpaceListEntry,
} from "../src/index";

const list: SpaceList = {
  version: 3,
  entries: {
    a: { state: "known", kind: "personal", highestVersion: 2, at: "2026-01-01T00:00:00.000Z" },
    b: { state: "dropped", kind: "team", at: "2026-01-02T00:00:00.000Z" },
  },
};

describe("space list", () => {
  it("round trips", async () => {
    const key = generateKey();
    const enc = await encryptSpaceList(key, "u1", list);
    expect(await decryptSpaceList(key, "u1", enc)).toEqual(list);
  });

  it("wrong userId fails", async () => {
    const key = generateKey();
    const enc = await encryptSpaceList(key, "u1", list);
    await expect(decryptSpaceList(key, "u2", enc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("wrong key fails", async () => {
    const enc = await encryptSpaceList(generateKey(), "u1", list);
    await expect(decryptSpaceList(generateKey(), "u1", enc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("rejects junk", async () => {
    const key = generateKey();
    const enc = await encrypt(key, utf8(JSON.stringify({ version: "x" })), utf8("space-list:u1"));
    await expect(decryptSpaceList(key, "u1", enc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("rejects a malformed envelope", async () => {
    const key = generateKey();
    for (const junk of ["[]", "null", '"x"', '{"version":-1,"entries":{}}', '{"version":1,"entries":[]}', '{"version":1}', "{"]) {
      const enc = await encrypt(key, utf8(junk), utf8("space-list:u1"));
      await expect(decryptSpaceList(key, "u1", enc)).rejects.toBeInstanceOf(DecryptError);
    }
  });
});

describe("space list padding", () => {
  const encLength = async (l: SpaceList) => (await encryptSpaceList(generateKey(), "u1", l)).length;

  it("a list that differs only in kind encrypts to the same length", async () => {
    const team: SpaceList = { version: 1, entries: { x: { state: "known", kind: "team", at: "2026-01-01T00:00:00.000Z" } } };
    const personal: SpaceList = { version: 1, entries: { x: { state: "known", kind: "personal", at: "2026-01-01T00:00:00.000Z" } } };
    expect(encodeSpaceList(team).length).toBe(encodeSpaceList(personal).length);
    expect(await encLength(team)).toBe(await encLength(personal));
  });

  it("every kind and state encodes to the same length, also at a bucket edge", () => {
    // Grow a list until one more byte would cross the first bucket: the kind still must not tip it.
    const at = "2026-01-01T00:00:00.000Z";
    for (let n = 1; n < 12; n++) {
      const ids = Array.from({ length: n }, (_, i) => `id-${i}`);
      const sizes = new Set<number>();
      for (const state of ["known", "dropped"] as const) {
        for (const kind of ["team", "personal"] as const) {
          sizes.add(encodeSpaceList({ version: 1, entries: Object.fromEntries(ids.map((id) => [id, { state, kind, at }])) }).length);
        }
      }
      expect(sizes.size).toBe(1);
    }
  });

  it("small size changes within a bucket do not change the length", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const lengths = new Set<number>();
    const variants: Record<string, SpaceListEntry>[] = [
      {},
      { a: { state: "known" as const, kind: "team" as const, at } },
      { a: { state: "known" as const, kind: "personal" as const, at }, b: { state: "dropped" as const, kind: "team" as const, at } },
      { a: { state: "dropped" as const, kind: "personal" as const, highestVersion: 12, at } },
    ];
    for (const entries of variants) {
      expect(encodeSpaceList({ version: 3, entries }).length).toBe(512);
      lengths.add(await encLength({ version: 3, entries }));
    }
    expect(lengths.size).toBe(1);
  });

  it("pads to a multiple of 512 bytes, and the padding is ignored on decrypt", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const big: SpaceList = {
      version: 2,
      entries: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`team-${i}`, { state: "known" as const, kind: "team" as const, at }])),
    };
    const plain = encodeSpaceList(big);
    expect(plain.length % 512).toBe(0);
    expect(plain.length).toBeGreaterThan(512);
    expect(plain[plain.length - 1]).toBe(0x20);
    const key = generateKey();
    expect(await decryptSpaceList(key, "u1", await encryptSpaceList(key, "u1", big))).toEqual(big);
  });
});

describe("space list forward compatibility", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const encRaw = (key: Uint8Array, json: unknown) => encrypt(key, utf8(JSON.stringify(json)), utf8("space-list:u1"));

  it("an entry with an unknown kind, state or field is kept opaque; the others apply", async () => {
    const key = generateKey();
    const enc = await encRaw(key, {
      version: 4,
      entries: {
        ok: { state: "k", kind: "p", at },
        newKind: { state: "k", kind: "shared", at },
        newState: { state: "archived", kind: "t", at },
        newField: { state: "k", kind: "t", at, color: "red" },
        notAnObject: 5,
      },
    });
    const list = await decryptSpaceList(key, "u1", enc);
    expect(list.version).toBe(4);
    expect(list.entries).toEqual({ ok: { state: "known", kind: "personal", at } });
    expect(list.opaque).toEqual({
      newKind: { state: "k", kind: "shared", at },
      newState: { state: "archived", kind: "t", at },
      newField: { state: "k", kind: "t", at, color: "red" },
      notAnObject: 5,
    });
  });

  it("opaque entries survive a merge and an upload round trip unchanged", async () => {
    const key = generateKey();
    const future = { state: "k", kind: "shared", at: "2026-03-01T00:00:00.000Z", extra: [1, 2] };
    const remote = await decryptSpaceList(key, "u1", await encRaw(key, { version: 2, entries: { f: future, x: { state: "k", kind: "t", at } } }));
    const local: SpaceList = { version: 2, entries: { y: { state: "dropped", kind: "team", at } } };
    const merged = mergeSpaceLists(local, remote);
    expect(merged.opaque).toEqual({ f: future });
    expect(Object.keys(merged.entries).sort()).toEqual(["x", "y"]);
    const again = await decryptSpaceList(key, "u1", await encryptSpaceList(key, "u1", merged));
    expect(again).toEqual(merged);
  });

  it("a later opaque entry replaces a readable one, an older one does not", () => {
    const known = { state: "known" as const, kind: "team" as const, at: "2026-02-01T00:00:00.000Z" };
    const later = { state: "k", kind: "shared", at: "2026-03-01T00:00:00.000Z" };
    const earlier = { state: "k", kind: "shared", at: "2026-01-01T00:00:00.000Z" };
    const a: SpaceList = { version: 1, entries: { x: known } };
    for (const [raw, wins] of [[later, true], [earlier, false]] as const) {
      const b: SpaceList = { version: 1, entries: {}, opaque: { x: raw } };
      for (const m of [mergeSpaceLists(a, b), mergeSpaceLists(b, a)]) {
        if (wins) {
          expect(m.entries.x).toBeUndefined();
          expect(m.opaque).toEqual({ x: raw });
        } else {
          expect(m.entries.x).toEqual(known);
          expect(m.opaque).toBeUndefined();
        }
      }
    }
  });
});

describe("frozen space list vector", () => {
  const hex = (s: string): Uint8Array => new Uint8Array((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));

  it("decrypts to the frozen list (the unknown entry kept opaque)", async () => {
    expect(await decryptSpaceList(hex(vector.accountKeyHex), vector.userId, vector.enc)).toEqual(vector.list);
  });

  it("encodes byte-identically (wire format and padding are frozen)", async () => {
    const plain = encodeSpaceList(vector.list as SpaceList);
    expect(plain.length).toBe(vector.plaintextLength);
    expect(new TextDecoder().decode(plain).trimEnd()).toBe(vector.plaintextJson);
    const iv = fromB64url(vector.enc.split(".")[1]!);
    expect(await encryptWithIv(hex(vector.accountKeyHex), iv, plain, spaceListAad(vector.userId))).toBe(vector.enc);
  });
});

describe("mergeSpaceLists", () => {
  const e = (state: "known" | "dropped", at: string, highestVersion?: number) => ({
    state,
    kind: "team" as const,
    at,
    ...(highestVersion === undefined ? {} : { highestVersion }),
  });

  it("merge: later at wins", () => {
    const a: SpaceList = { version: 1, entries: { x: e("dropped", "2026-01-01") } };
    const b: SpaceList = { version: 1, entries: { x: e("known", "2026-02-01") } };
    expect(mergeSpaceLists(a, b).entries.x?.state).toBe("known");
    expect(mergeSpaceLists(b, a).entries.x?.state).toBe("known");
  });

  it("merge: tie prefers dropped", () => {
    const a: SpaceList = { version: 1, entries: { x: e("known", "2026-01-01") } };
    const b: SpaceList = { version: 1, entries: { x: e("dropped", "2026-01-01") } };
    expect(mergeSpaceLists(a, b).entries.x?.state).toBe("dropped");
    expect(mergeSpaceLists(b, a).entries.x?.state).toBe("dropped");
  });

  it("merge: highestVersion is max", () => {
    const a: SpaceList = { version: 1, entries: { x: e("known", "2026-02-01", 2) } };
    const b: SpaceList = { version: 1, entries: { x: e("dropped", "2026-01-01", 5) } };
    expect(mergeSpaceLists(a, b).entries.x?.highestVersion).toBe(5);
    const c: SpaceList = { version: 1, entries: { x: e("known", "2026-01-01") } };
    expect(mergeSpaceLists(a, c).entries.x?.highestVersion).toBe(2);
    expect(mergeSpaceLists(c, c).entries.x).not.toHaveProperty("highestVersion");
  });

  it("merge: version is max+1", () => {
    expect(mergeSpaceLists({ version: 4, entries: {} }, { version: 7, entries: {} }).version).toBe(8);
  });

  it("merge: when both are known, personal wins the kind (commutative)", () => {
    const team = { state: "known" as const, kind: "team" as const, at: "2026-03-01" };
    const personal = { state: "known" as const, kind: "personal" as const, at: "2026-01-01" };
    const a: SpaceList = { version: 1, entries: { x: team } };
    const b: SpaceList = { version: 1, entries: { x: personal } };
    expect(mergeSpaceLists(a, b).entries.x).toEqual({ state: "known", kind: "personal", at: "2026-03-01" });
    expect(mergeSpaceLists(b, a).entries).toEqual(mergeSpaceLists(a, b).entries);
  });

  it("merge: kind is commutative for every pair of entries", () => {
    const all: SpaceListEntry[] = [];
    for (const state of ["known", "dropped"] as const)
      for (const kind of ["team", "personal"] as const)
        for (const at of ["2026-01-01", "2026-02-01"]) all.push({ state, kind, at });
    for (const x of all) {
      for (const y of all) {
        const a: SpaceList = { version: 1, entries: { id: x } };
        const b: SpaceList = { version: 1, entries: { id: y } };
        expect(mergeSpaceLists(a, b).entries).toEqual(mergeSpaceLists(b, a).entries);
      }
    }
  });

  it("merge: a later drop keeps its own kind", () => {
    const a: SpaceList = { version: 1, entries: { x: { state: "known", kind: "personal", at: "2026-01-01" } } };
    const b: SpaceList = { version: 1, entries: { x: { state: "dropped", kind: "team", at: "2026-02-01" } } };
    expect(mergeSpaceLists(a, b).entries.x).toEqual({ state: "dropped", kind: "team", at: "2026-02-01" });
  });

  it("merge keeps entries only in one side", () => {
    const a: SpaceList = { version: 1, entries: { x: e("known", "2026-01-01") } };
    const b: SpaceList = { version: 1, entries: { y: e("dropped", "2026-01-01") } };
    expect(Object.keys(mergeSpaceLists(a, b).entries).sort()).toEqual(["x", "y"]);
  });
});

const H = "A".repeat(43);
const H2 = "B".repeat(43);
const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";
const T2 = "2026-01-03T00:00:00.000Z";
const T5 = "2026-01-06T00:00:00.000Z";

describe("space list anchors", () => {
  const encRaw = (key: Uint8Array, json: unknown) => encrypt(key, utf8(JSON.stringify(json)), utf8("space-list:u1"));

  it("an entry with an anchor round trips, known and dropped", async () => {
    const l: SpaceList = {
      version: 1,
      entries: {
        a: { state: "known", kind: "team", anchor: { v: 2, h: H, at: T1 }, at: T0 },
        b: { state: "dropped", kind: "personal", highestVersion: 3, anchor: { reset: true, at: T1 }, at: T0 },
      },
    };
    const key = generateKey();
    expect(await decryptSpaceList(key, "u1", await encryptSpaceList(key, "u1", l))).toEqual(l);
  });

  it("a malformed anchor makes the entry opaque", async () => {
    const key = generateKey();
    const bad = [
      { v: 0, h: H, at: T1 },
      { v: 1, h: "short", at: T1 },
      { v: 1, h: H },
      { r: 2, at: T1 },
      { v: 1, h: H, at: T1, x: 1 },
      // An anchor time must be what toISOString writes: one that doesn't parse, or sorts out of order, is refused.
      { v: 1, h: H, at: "garbage" },
      { r: 1, at: "not a date" },
      { v: 1, h: H, at: "2026-01-02" },
      { r: 1, at: "2026-01-02T00:00:00Z" },
    ];
    const entries: Record<string, unknown> = { ok: { state: "k", kind: "t", at: T0 } };
    bad.forEach((anchor, i) => (entries[`bad${i}`] = { state: "k", kind: "t", anchor, at: T0 }));
    const l = await decryptSpaceList(key, "u1", await encRaw(key, { version: 1, entries }));
    expect(Object.keys(l.entries)).toEqual(["ok"]);
    expect(Object.keys(l.opaque ?? {}).sort()).toEqual(bad.map((_, i) => `bad${i}`));
  });

  it("anchors are padded like everything else", async () => {
    const mk = (kind: "team" | "personal"): SpaceList => ({
      version: 1,
      entries: Object.fromEntries(
        ["x", "y", "z"].map((id) => [id, { state: "known" as const, kind, anchor: { v: 1, h: H, at: T1 }, at: T0 }]),
      ),
    });
    expect(encodeSpaceList(mk("team")).length).toBe(encodeSpaceList(mk("personal")).length);
    const len = async (l: SpaceList) => (await encryptSpaceList(generateKey(), "u1", l)).length;
    expect(await len(mk("team"))).toBe(await len(mk("personal")));
  });

  it("the withAnchors vector decrypts and encodes byte-identically", async () => {
    const v = vector.withAnchors;
    const hex = (s: string): Uint8Array => new Uint8Array((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));
    expect(await decryptSpaceList(hex(v.accountKeyHex), v.userId, v.enc)).toEqual(v.list);
    const plain = encodeSpaceList(v.list as SpaceList);
    expect(plain.length).toBe(v.plaintextLength);
    expect(new TextDecoder().decode(plain).trimEnd()).toBe(v.plaintextJson);
    const iv = fromB64url(v.enc.split(".")[1]!);
    expect(await encryptWithIv(hex(v.accountKeyHex), iv, plain, spaceListAad(v.userId))).toBe(v.enc);
  });
});

it.each(["team-key-known:", "team-rekey:", "vault-rekey:", "team-list-floor:"])("merging keeps the highest version of a %s entry, whichever is later", (prefix) => {
  const id = prefix + "0190a0a0-0000-7000-8000-0000000000a1";
  const list = (v: number, at: string) => ({ version: 4, entries: {}, opaque: { [id]: { v, at } } });
  const high = list(7, "2026-12-23T10:00:00.000Z");
  const late = list(6, "2026-12-23T11:00:00.000Z");
  const want = { [id]: { v: 7, at: "2026-12-23T11:00:00.000Z" } };
  expect(mergeSpaceLists(high, late).opaque).toEqual(want);
  expect(mergeSpaceLists(late, high).opaque).toEqual(want);
});

describe("mergeAnchors", () => {
  const real = (v: number, h: string, at: string): TeamKeyAnchor => ({ v, h, at });
  const reset = (at: string): TeamKeyAnchor => ({ reset: true, at });

  it("only one side has one: it is kept", () => {
    const a = real(1, H, T1);
    expect(mergeAnchors(a, undefined)).toEqual({ anchor: a, conflict: false });
    expect(mergeAnchors(undefined, a)).toEqual({ anchor: a, conflict: false });
    expect(mergeAnchors(undefined, undefined)).toEqual({ conflict: false });
  });

  it("two real anchors: the earlier at wins", () => {
    expect(mergeAnchors(real(1, H, T1), real(2, H2, T2)).anchor).toEqual(real(1, H, T1));
    expect(mergeAnchors(real(2, H2, T2), real(1, H, T1)).anchor).toEqual(real(1, H, T1));
  });

  it("same at, real anchors: larger h, then larger v", () => {
    expect(mergeAnchors(real(1, H, T1), real(2, H2, T1)).anchor).toEqual(real(2, H2, T1));
    expect(mergeAnchors(real(2, H2, T1), real(1, H, T1)).anchor).toEqual(real(2, H2, T1));
    expect(mergeAnchors(real(1, H, T1), real(2, H, T1)).anchor).toEqual(real(2, H, T1));
    expect(mergeAnchors(real(2, H, T1), real(1, H, T1)).anchor).toEqual(real(2, H, T1));
  });

  it("a reset beats a real anchor written at or before it", () => {
    expect(mergeAnchors(real(1, H, T1), reset(T1)).anchor).toEqual(reset(T1));
    expect(mergeAnchors(reset(T1), real(1, H, T1)).anchor).toEqual(reset(T1));
    expect(mergeAnchors(real(1, H, T1), reset(T2)).anchor).toEqual(reset(T2));
    expect(mergeAnchors(reset(T2), real(1, H, T1)).anchor).toEqual(reset(T2));
  });

  it("a real anchor written after a reset beats it", () => {
    expect(mergeAnchors(reset(T1), real(2, H2, T2)).anchor).toEqual(real(2, H2, T2));
    expect(mergeAnchors(real(2, H2, T2), reset(T1)).anchor).toEqual(real(2, H2, T2));
  });

  it("two resets: the later wins", () => {
    expect(mergeAnchors(reset(T1), reset(T2)).anchor).toEqual(reset(T2));
    expect(mergeAnchors(reset(T2), reset(T1)).anchor).toEqual(reset(T2));
  });

  it("a forged later anchor no longer replaces the first", () => {
    const first = real(1, H, T1);
    const forged = real(1, H2, T5);
    expect(mergeAnchors(first, forged)).toEqual({ anchor: first, conflict: true });
    expect(mergeAnchors(forged, first)).toEqual({ anchor: first, conflict: true });
  });

  it("merge stays commutative", () => {
    const all = [
      real(1, H, T1),
      real(2, H2, T2),
      real(1, H2, T5),
      real(2, H, T1),
      real(2, H2, T1),
      reset(T1),
      reset(T2),
      reset(T5),
    ];
    for (const x of all) for (const y of all) expect(mergeAnchors(x, y)).toEqual(mergeAnchors(y, x));
  });

  it("conflict detection unchanged: same v, different h, whatever the at", () => {
    expect(mergeAnchors(real(1, H, T1), real(1, H2, T2))).toEqual({ anchor: real(1, H, T1), conflict: true });
    expect(mergeAnchors(real(1, H, T1), real(1, H2, T1)).conflict).toBe(true);
    expect(mergeAnchors(real(1, H, T1), real(1, H, T2)).conflict).toBe(false);
    expect(mergeAnchors(real(1, H, T1), real(2, H2, T1)).conflict).toBe(false);
    expect(mergeAnchors(real(1, H, T1), reset(T2)).conflict).toBe(false);
  });
});

describe("mergeSpaceLists anchors", () => {
  const entry = (state: "known" | "dropped", at: string, anchor?: TeamKeyAnchor): SpaceListEntry => ({
    state,
    kind: "team",
    at,
    ...(anchor ? { anchor } : {}),
  });
  const one = (e: SpaceListEntry): SpaceList => ({ version: 1, entries: { x: e } });

  it("an anchor on one side is kept, whichever entry wins on at", () => {
    const anchored = one(entry("known", T0, { v: 1, h: H, at: T1 }));
    const plainLater = one(entry("dropped", T2));
    for (const m of [mergeSpaceLists(anchored, plainLater), mergeSpaceLists(plainLater, anchored)]) {
      expect(m.entries.x).toEqual(entry("dropped", T2, { v: 1, h: H, at: T1 }));
    }
  });

  it("the earlier real anchor wins even when the other entry wins the state", () => {
    const a = one(entry("known", T2, { v: 1, h: H, at: T0 }));
    const b = one(entry("dropped", T1, { v: 2, h: H2, at: T5 }));
    for (const m of [mergeSpaceLists(a, b), mergeSpaceLists(b, a)]) {
      expect(m.entries.x).toEqual(entry("known", T2, { v: 1, h: H, at: T0 }));
    }
  });

  it("an anchor write never changes the winner of the state", () => {
    const a = one(entry("known", T1, { v: 1, h: H, at: T5 }));
    const b = one(entry("dropped", T2));
    for (const m of [mergeSpaceLists(a, b), mergeSpaceLists(b, a)]) {
      expect(m.entries.x).toEqual(entry("dropped", T2, { v: 1, h: H, at: T5 }));
    }
  });

  it("same v, different h puts the team id in conflicts; otherwise conflicts is absent", () => {
    const a = one(entry("known", T0, { v: 1, h: H, at: T1 }));
    const b = one(entry("known", T0, { v: 1, h: H2, at: T2 }));
    expect(mergeSpaceLists(a, b).conflicts).toEqual(["x"]);
    expect(mergeSpaceLists(b, a).conflicts).toEqual(["x"]);
    expect(mergeSpaceLists(a, a)).not.toHaveProperty("conflicts");
    expect(mergeSpaceLists(a, one(entry("known", T0)))).not.toHaveProperty("conflicts");
  });

  it("conflicts is never encoded", async () => {
    const a = one(entry("known", T0, { v: 1, h: H, at: T1 }));
    const b = one(entry("known", T0, { v: 1, h: H2, at: T2 }));
    const merged = mergeSpaceLists(a, b);
    expect(new TextDecoder().decode(encodeSpaceList(merged))).not.toContain("conflicts");
    const key = generateKey();
    const again = await decryptSpaceList(key, "u1", await encryptSpaceList(key, "u1", merged));
    expect(again).not.toHaveProperty("conflicts");
  });
});

describe("space list trust", () => {
  const encRaw = (key: Uint8Array, json: unknown) => encrypt(key, utf8(JSON.stringify(json)), utf8("space-list:u1"));
  const A = "123e4567-e89b-42d3-a456-426614174000";
  const A2 = "123e4567-e89b-42d3-a456-426614174001";
  const K = "C".repeat(43);
  const K2 = "D".repeat(43);

  it("a team entry with trust round trips", async () => {
    const key = generateKey();
    const l: SpaceList = {
      version: 1,
      entries: {
        t1: { state: "known", kind: "team", trust: { a: A, k: K, at: T1 }, at: T0 },
        t2: { state: "known", kind: "team", trust: { a: A, k: K, s: 4, h: H, at: T1 }, at: T0 },
      },
    };
    expect(await decryptSpaceList(key, "u1", await encryptSpaceList(key, "u1", l))).toEqual(l);
  });

  it("malformed trust makes the entry opaque", async () => {
    const key = generateKey();
    const bad: unknown[] = [
      { a: "nope", k: K, at: T1 },
      { a: A, k: "short", at: T1 },
      { a: A, k: K, s: 0, at: T1 },
      { a: A, k: K, s: 1.5, at: T1 },
      { a: A, k: K, s: Number.MAX_SAFE_INTEGER + 1, at: T1 },
      { a: A, k: K, h: "short", at: T1 },
      { a: A, k: K, at: "yesterday" },
      { a: A, k: K, at: T1, extra: 1 },
      { k: K, at: T1 },
    ];
    const entries: Record<string, unknown> = {};
    bad.forEach((trust, i) => (entries[`bad${i}`] = { state: "k", kind: "t", trust, at: T0 }));
    const got = await decryptSpaceList(key, "u1", await encRaw(key, { version: 1, entries }));
    expect(got.entries).toEqual({});
    expect(Object.keys(got.opaque ?? {}).sort()).toEqual(Object.keys(entries).sort());
  });

  it("a personal entry carrying trust stays opaque", async () => {
    const key = generateKey();
    const raw = { state: "k", kind: "p", trust: { a: A, k: K, at: T1 }, at: T0 };
    const got = await decryptSpaceList(key, "u1", await encRaw(key, { version: 1, entries: { p: raw } }));
    expect(got.entries).toEqual({});
    expect(got.opaque).toEqual({ p: raw });
  });

  it("refuses to encode trust on a personal entry", () => {
    expect(() =>
      encodeSpaceList({ version: 1, entries: { p: { state: "known", kind: "personal", trust: { a: A, k: K, at: T1 }, at: T0 } } }),
    ).toThrow(TypeError);
  });

  it("the withTrust vector decrypts and encodes byte-identically", async () => {
    const v = vector.withTrust;
    const hex = (s: string) => Uint8Array.from(s.match(/../g)!, (x) => parseInt(x, 16));
    expect(await decryptSpaceList(hex(vector.accountKeyHex), vector.userId, v.enc)).toEqual(v.list);
    const plain = encodeSpaceList(v.list as SpaceList);
    expect(new TextDecoder().decode(plain).trimEnd()).toBe(v.plaintextJson);
    const iv = fromB64url(v.enc.split(".")[1]!);
    expect(await encryptWithIv(hex(vector.accountKeyHex), iv, plain, spaceListAad(vector.userId))).toBe(v.enc);
  });

  it("merging lists keeps trust on a team entry and reports the flags", () => {
    const a: SpaceList = { version: 1, entries: { t: { state: "known", kind: "team", trust: { a: A, k: K, s: 3, h: H, at: T1 }, at: T0 } } };
    const b: SpaceList = { version: 1, entries: { t: { state: "known", kind: "team", trust: { a: A, k: K, s: 3, h: H2, at: T1 }, at: T1 } } };
    const m = mergeSpaceLists(a, b);
    expect(m.entries.t!.trust).toEqual(a.entries.t!.trust);
    expect(m.trustConflicts).toEqual(["t"]);
    const c: SpaceList = { version: 1, entries: { t: { state: "known", kind: "team", at: T0 } } };
    expect(mergeSpaceLists(c, a).entries.t!.trust).toEqual(a.entries.t!.trust);
    expect(mergeSpaceLists(a, c).entries.t!.trust).toEqual(a.entries.t!.trust);
    const d: SpaceList = { version: 1, entries: { t: { state: "known", kind: "team", trust: { a: A, k: K, s: 5, h: H2, at: T1 }, at: T0 } } };
    expect(mergeSpaceLists(a, d).needsChainCheck).toEqual(["t"]);
    // A newer check of the same admin replaces the record: no conflict, no chain check.
    const e: SpaceList = { version: 1, entries: { t: { state: "known", kind: "team", trust: { a: A, k: K, s: 3, h: H2, at: T2 }, at: T0 } } };
    const me = mergeSpaceLists(a, e);
    expect(me.entries.t!.trust).toEqual(e.entries.t!.trust);
    expect(me.trustConflicts).toBeUndefined();
    expect(me.needsChainCheck).toBeUndefined();
  });

  describe("mergeTrust", () => {
    const base = { a: A, k: K, at: T1 };
    it("one side lacking trust never loses it", () => {
      expect(mergeTrust(base, undefined)).toEqual({ trust: base, needsChainCheck: false, conflict: false });
      expect(mergeTrust(undefined, base)).toEqual({ trust: base, needsChainCheck: false, conflict: false });
      expect(mergeTrust(undefined, undefined)).toEqual({ needsChainCheck: false, conflict: false });
    });
    it("a trust the account gave itself (at 1970) never replaces a real check; two of them compare by their place in the chain", () => {
      const at = "1970-01-01T00:00:00.000Z";
      const self = { a: A2, k: K, s: 9, h: H, at };
      const check = { a: A, k: K, at: T1 };
      expect(mergeTrust(check, self)).toEqual({ trust: check, needsChainCheck: false, conflict: false });
      expect(mergeTrust(self, check)).toEqual({ trust: check, needsChainCheck: false, conflict: false });
      const lower = { ...self, s: 3 };
      expect(mergeTrust(lower, self)).toEqual({ trust: self, needsChainCheck: true, conflict: false });
    });
    it("a new check replaces an older one", () => {
      const older = { a: A, k: K, s: 2, h: H, at: T1 };
      const newer = { a: A2, k: K, at: T2 };
      expect(mergeTrust(older, newer)).toEqual({ trust: newer, needsChainCheck: false, conflict: false });
      expect(mergeTrust(newer, older)).toEqual({ trust: newer, needsChainCheck: false, conflict: false });
      const newerK = { a: A, k: K2, at: T2 };
      expect(mergeTrust(older, newerK).trust).toEqual(newerK);
    });
    it("two checks of the same admin merge without conflict", () => {
      const x = { a: A, k: K, at: T1 };
      const y = { a: A, k: K, at: T2 };
      expect(mergeTrust(x, y)).toEqual({ trust: y, needsChainCheck: false, conflict: false });
      expect(mergeTrust(y, x)).toEqual({ trust: y, needsChainCheck: false, conflict: false });
    });
    it("same check (same at): same s with different h is a conflict, whichever side comes first", () => {
      const x = { a: A, k: K, s: 3, h: H, at: T1 };
      const y = { a: A, k: K, s: 3, h: H2, at: T1 };
      const r = mergeTrust(x, y);
      expect(r).toEqual(mergeTrust(y, x));
      expect(r.conflict).toBe(true);
      expect(r.needsChainCheck).toBe(false);
      expect([x, y]).toContainEqual(r.trust);
    });
    it("same check: a higher s needs a chain check", () => {
      const lo = { a: A, k: K, s: 3, h: H, at: T1 };
      const hi = { a: A, k: K, s: 5, h: H2, at: T1 };
      expect(mergeTrust(lo, hi)).toEqual({ trust: hi, needsChainCheck: true, conflict: false });
      expect(mergeTrust(hi, lo)).toEqual({ trust: hi, needsChainCheck: true, conflict: false });
    });
    it("same check: only one side having s keeps that one and needs a chain check", () => {
      const withS = { a: A, k: K, s: 3, h: H, at: T1 };
      const without = { a: A, k: K, at: T1 };
      expect(mergeTrust(withS, without)).toEqual({ trust: withS, needsChainCheck: true, conflict: false });
      expect(mergeTrust(without, withS)).toEqual({ trust: withS, needsChainCheck: true, conflict: false });
    });
    it("a newer check of the same admin replaces an older one, whatever s each holds (spec §5.5)", () => {
      const old = { a: A, k: K, s: 5, h: H, at: T1 };
      const recheck = { a: A, k: K, at: T2 };
      expect(mergeTrust(old, recheck)).toEqual({ trust: recheck, needsChainCheck: false, conflict: false });
      expect(mergeTrust(recheck, old)).toEqual({ trust: recheck, needsChainCheck: false, conflict: false });
      // A re-check that already rooted at the same s with another h wins too: it resolves the conflict.
      const rooted = { a: A, k: K, s: 5, h: H2, at: T2 };
      expect(mergeTrust(old, rooted)).toEqual({ trust: rooted, needsChainCheck: false, conflict: false });
      expect(mergeTrust(rooted, old)).toEqual({ trust: rooted, needsChainCheck: false, conflict: false });
    });
  });
});

describe("space list trust padding (design §5.5)", () => {
  const encRaw = (key: Uint8Array, json: unknown) => encrypt(key, utf8(JSON.stringify(json)), utf8("space-list:u1"));
  const A = "123e4567-e89b-42d3-a456-426614174000";
  const K = "C".repeat(43);
  const json = (l: SpaceList, padTrust?: boolean) =>
    new TextDecoder().decode(encodeSpaceList(l, padTrust === undefined ? undefined : { padTrust })).trimEnd();
  const one = (e: SpaceListEntry): SpaceList => ({ version: 1, entries: { x: e } });
  const personal: SpaceListEntry = { state: "known", kind: "personal", at: T0 };
  const checked: SpaceListEntry = { state: "known", kind: "team", trust: { a: A, k: K, s: 1, h: H, at: T1 }, at: T0 };

  it("is off by default (release A): no entry gets a dummy", () => {
    expect(json(one(personal))).not.toContain("dummy");
    expect(json(one(personal), false)).not.toContain("dummy");
  });

  it("gives a personal entry a dummy the size of a team's trust, so its presence doesn't reveal the kind", () => {
    const padded = json(one(personal), true);
    expect(padded).toContain('"dummy":');
    expect(padded.length).toBe(json(one(checked), true).length);
    // Dropped personal entries too; a team entry never gets one (it holds trust, or none yet).
    expect(json(one({ ...personal, state: "dropped" }), true)).toContain('"dummy":');
    expect(json(one(checked), true)).not.toContain("dummy");
    expect(json(one({ state: "known", kind: "team", at: T0 }), true)).not.toContain("dummy");
  });

  it("a dummy is never read as trust, nor kept in the entry", async () => {
    const key = generateKey();
    const l: SpaceList = { version: 2, entries: { p: personal, t: checked } };
    const back = await decryptSpaceList(key, "u1", await encryptSpaceList(key, "u1", l, { padTrust: true }));
    expect(back).toEqual(l);
    expect(back.entries.p!.trust).toBeUndefined();
    expect(back.opaque).toBeUndefined();
  });

  it("an entry with a dummy that isn't the dummy, or with trust as well, is not a v1 entry (kept opaque)", async () => {
    const key = generateKey();
    const dummy = JSON.parse(json(one(personal), true)).entries.x.dummy as string;
    const entries: Record<string, unknown> = {
      ok: { state: "k", kind: "p", dummy, at: T0 },
      // Accepted (and ignored) on a team entry without trust, so a later release may pad those too.
      team: { state: "k", kind: "t", dummy, at: T0 },
      short: { state: "k", kind: "p", dummy: dummy.slice(1), at: T0 },
      other: { state: "k", kind: "p", dummy: "x".repeat(dummy.length), at: T0 },
      object: { state: "k", kind: "p", dummy: { a: A, k: K, at: T1 }, at: T0 },
      both: { state: "k", kind: "t", dummy, trust: { a: A, k: K, at: T1 }, at: T0 },
    };
    const got = await decryptSpaceList(key, "u1", await encRaw(key, { version: 1, entries }));
    expect(got.entries).toEqual({ ok: personal, team: { state: "known", kind: "team", at: T0 } });
    expect(Object.keys(got.opaque ?? {}).sort()).toEqual(["both", "object", "other", "short"]);
  });

  it("merges keep working: padded and unpadded lists merge, and trust from either side is kept", async () => {
    const key = generateKey();
    const fromB = await decryptSpaceList(
      key,
      "u1",
      await encryptSpaceList(key, "u1", { version: 4, entries: { p: personal, t: checked } }, { padTrust: true }),
    );
    const fromA: SpaceList = { version: 5, entries: { p: personal, t: { state: "known", kind: "team", at: T0 } } };
    for (const m of [mergeSpaceLists(fromA, fromB), mergeSpaceLists(fromB, fromA)]) {
      expect(m.entries).toEqual({ p: personal, t: checked });
      expect(json(m, true)).toContain('"dummy":');
      expect(json(m, false)).not.toContain("dummy");
    }
  });

  it("the withTrustPadding vector decrypts and encodes byte-identically", async () => {
    const v = (vector as unknown as { withTrustPadding: typeof vector.withAnchors }).withTrustPadding;
    const hex = (s: string) => Uint8Array.from(s.match(/../g)!, (x) => parseInt(x, 16));
    expect(await decryptSpaceList(hex(v.accountKeyHex), v.userId, v.enc)).toEqual(v.list);
    const plain = encodeSpaceList(v.list as SpaceList, { padTrust: true });
    expect(plain.length).toBe(v.plaintextLength);
    expect(new TextDecoder().decode(plain).trimEnd()).toBe(v.plaintextJson);
    const iv = fromB64url(v.enc.split(".")[1]!);
    expect(await encryptWithIv(hex(v.accountKeyHex), iv, plain, spaceListAad(v.userId))).toBe(v.enc);
  });
});
