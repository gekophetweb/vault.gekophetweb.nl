import { afterEach, describe, expect, it } from "vitest";
import { setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, teamWorld, type U } from "./helpers/team.js";
import { HostLookup, MAX_HOST_ADDRESSES, hostLookup, ipAllowed, parseEntry } from "../src/teams/ip-allowlist.js";

const HOST = "remote.example.com";
const temporary = () => Object.assign(new Error("queryA ESERVFAIL"), { code: "ESERVFAIL" });
const noSuchName = () => Object.assign(new Error("queryA ENOTFOUND"), { code: "ENOTFOUND" });

describe("parseEntry", () => {
  it("keeps a comment behind an address, range or host name", () => {
    expect(parseEntry(" 203.0.113.10   #  Office ")).toEqual({ value: "203.0.113.10/32", host: false, comment: "Office", text: "203.0.113.10/32 # Office" });
    expect(parseEntry("10.1.2.3/8#VPN # old")?.text).toBe("10.0.0.0/8 # VPN # old");
    expect(parseEntry("Remote.Example.com. # RDP")).toEqual({ value: HOST, host: true, comment: "RDP", text: `${HOST} # RDP` });
    expect(parseEntry("203.0.113.10 #")?.text).toBe("203.0.113.10/32");
    // What is stored reads back as itself.
    for (const e of ["203.0.113.10/32 # Office", "2001:db8::/32 # v6", `${HOST} # RDP`]) expect(parseEntry(e)?.text).toBe(e);
  });

  it("a comment can't hold a line break or hidden characters", () => {
    expect(parseEntry("203.0.113.10 # a\n0.0.0.0/0")?.text).toBe("203.0.113.10/32 # a 0.0.0.0/0");
    expect(parseEntry("203.0.113.10 # a\u202eb\u0000c")?.text).toBe("203.0.113.10/32 # a b c");
  });

  it("refuses what is not an address, range or full host name", () => {
    for (const bad of ["", "# Office", "nope", "localhost", "db", "1.2.3.999", "1.2.3", "10.0.0.0/33", "a b.example.com", "https://a.example.com",
      "a.example.com/24", "a.example.com:443", "*.example.com", "-a.example.com", "a..example.com", `${"a".repeat(64)}.example.com`, `${"a.".repeat(130)}com`]) {
      expect(parseEntry(bad), bad).toBeNull();
    }
  });
});

describe("HostLookup", () => {
  const make = (answer: (host: string, family: 4 | 6) => Promise<string[]>) => {
    const t = { now: 1_000_000, asked: 0 };
    const l = new HostLookup({ clock: () => t.now, timeoutMs: 30, resolve: (h, f) => (t.asked++, answer(h, f)) });
    return { l, t };
  };

  it("asks once a minute, and requests at the same moment share one lookup", async () => {
    let ip = "203.0.113.10";
    const { l, t } = make(async () => [ip]);
    const all = await Promise.all([1, 2, 3].map(() => l.addresses(HOST, 4)));
    expect(all.every((a) => a.has("203.0.113.10/32"))).toBe(true);
    expect(t.asked).toBe(1);
    ip = "203.0.113.11";
    t.now += 59_000;
    expect([...(await l.addresses(HOST, 4))]).toEqual(["203.0.113.10/32"]);
    t.now += 2_000;
    expect([...(await l.addresses(HOST, 4))]).toEqual(["203.0.113.11/32"]);
  });

  it("a DNS outage keeps the last addresses for an hour, then none", async () => {
    let down = false;
    const { l, t } = make(async () => { if (down) throw temporary(); return ["203.0.113.10"]; });
    await l.addresses(HOST, 4);
    down = true;
    t.now += 30 * 60_000;
    expect((await l.addresses(HOST, 4)).size).toBe(1);
    t.now += 31 * 60_000;
    expect((await l.addresses(HOST, 4)).size).toBe(0);
  });

  it("a name that is gone counts at once, unlike an outage", async () => {
    let gone = false;
    const { l, t } = make(async () => { if (gone) throw noSuchName(); return ["203.0.113.10"]; });
    await l.addresses(HOST, 4);
    gone = true;
    t.now += 61_000;
    expect((await l.addresses(HOST, 4)).size).toBe(0);
  });

  it("a lookup that hangs ends, allows nobody and isn't repeated on every request", async () => {
    const { l, t } = make(() => new Promise(() => {}));
    expect((await l.addresses(HOST, 4)).size).toBe(0);
    expect((await l.addresses(HOST, 4)).size).toBe(0);
    expect(t.asked).toBe(1);
  });

  it("names that never answer hold up nobody else's", async () => {
    const { l } = make(async (h) => (h.startsWith("slow") ? new Promise(() => {}) : ["203.0.113.10"]));
    const waits = Array.from({ length: 30 }, (_, i) => l.all([`slow${i}.example.com`], 4));
    const next = await Promise.race([l.all([HOST], 4).then((a) => a[0]!.has("203.0.113.10/32")), new Promise((r) => setTimeout(r, 20, "waited"))]);
    expect(next).toBe(true);
    await Promise.all(waits);
  });

  // Security audit 2026-12-27, twelfth round, finding 6.
  it("a name with more addresses than a network has lets nobody in, and none of them is read", async () => {
    let read = 0;
    const many = (n: number) => Array.from({ length: n }, (_, i) => `10.0.${i >> 8}.${i & 255}`);
    const { l } = make(async (h) => {
      const list = many(h.startsWith("many") ? 4_000 : MAX_HOST_ADDRESSES);
      return new Proxy(list, { get: (t, k, r) => (typeof k === "string" && /^\d+$/.test(k) && read++, Reflect.get(t, k, r)) });
    });
    expect((await l.addresses("many.example.com", 4)).size).toBe(0);
    expect(read).toBe(0);
    expect((await l.addresses(HOST, 4)).size).toBe(MAX_HOST_ADDRESSES);
  });

  it("forgets names nobody asked for in an hour, and keeps the ones in use", async () => {
    const { l, t } = make(async () => ["203.0.113.10"]);
    const { known } = l as unknown as { known: Map<string, unknown> };
    for (let i = 0; i < 200; i++) await l.addresses(`old${i}.example.com`, 4);
    expect(known.size).toBe(200);
    for (let m = 0; m <= 60; m++) {
      t.now += 61_000;
      await l.addresses(HOST, 4);
    }
    expect([...known.keys()]).toEqual([`4 ${HOST}`]);
  });

  it("names without an answer make room before ones that have one", async () => {
    const { l, t } = make(async (h) => { if (h.startsWith("bad")) throw temporary(); return ["203.0.113.10"]; });
    await l.addresses(HOST, 4);
    for (let i = 0; i < 2_100; i++) await l.addresses(`bad${i}.example.com`, 4);
    const before = t.asked;
    await l.addresses(HOST, 4);
    expect(t.asked).toBe(before);
  });
});

describe("ipAllowed", () => {
  const restore = hostLookup.resolve;
  afterEach(() => { hostLookup.resolve = restore; hostLookup.clear(); });

  it("a comment never changes who is let in", async () => {
    expect(await ipAllowed(["10.0.0.0/8 # Office"], "10.1.1.1")).toBe(true);
    // The same joined text as the next list, which does allow the address.
    expect(await ipAllowed(["10.0.0.0/8 # a,203.0.113.9/32"], "203.0.113.9")).toBe(false);
    expect(await ipAllowed(["10.0.0.0/8 # a", "203.0.113.9/32"], "203.0.113.9")).toBe(true);
    expect(await ipAllowed(["10.0.0.0/8 # a,203.0.113.9/32"], "203.0.113.9")).toBe(false);
  });

  it("matches a host name's IPv4 and IPv6 addresses, however they are written", async () => {
    hostLookup.resolve = async (_h, f) => (f === 4 ? ["203.0.113.10"] : ["2001:DB8:0:0::1"]);
    expect(await ipAllowed([HOST], "203.0.113.10")).toBe(true);
    expect(await ipAllowed([HOST], "::ffff:203.0.113.10")).toBe(true);
    expect(await ipAllowed([HOST], "2001:db8::1")).toBe(true);
    expect(await ipAllowed([HOST], "2001:db8::2")).toBe(false);
    expect(await ipAllowed([HOST], "203.0.113.11")).toBe(false);
    expect(await ipAllowed([HOST], undefined)).toBe(false);
  });

  it("a list of many host names is looked up as a whole, however few requests may wait", async () => {
    hostLookup.resolve = async (h) => (h === "h9.example.com" ? ["203.0.113.10"] : ["198.51.100.1"]);
    expect(await ipAllowed(Array.from({ length: 10 }, (_, i) => `h${i}.example.com`), "203.0.113.10")).toBe(true);
  });

  it("doesn't look anything up for an address already allowed", async () => {
    let asked = 0;
    hostLookup.resolve = async () => (asked++, []);
    expect(await ipAllowed([HOST, "10.0.0.0/8"], "10.1.1.1")).toBe(true);
    expect(asked).toBe(0);
  });
});

describe("endpoints", () => {
  const { db } = withTestDb();
  const restore = hostLookup.resolve;
  afterEach(() => { hostLookup.resolve = restore; hostLookup.clear(); });
  const HOME = "203.0.113.9";
  const world = async () => {
    const s = setup(db);
    const w = await teamWorld(s);
    const req = (u: U, method: string, path: string, ip: string, body?: unknown) => call(s, method, `/api/teams/${w.team.id}${path}`, { ...u.auth, "cf-connecting-ip": ip }, body);
    const put = async (entries: string[], previous?: string[], u: U = w.admin) => {
      const stored = async () => (await db.sql`select ip_allowlist as l from teams where id = ${w.team.id}`)[0]!.l as string[];
      return req(u, "PUT", "/ip-allowlist", HOME, { entries, previous: previous ?? (await stored()) });
    };
    const detail = async () => ((await (await req(w.admin, "GET", "/audit", HOME)).json()) as { events: { event: string; detail?: string }[] }).events.find((e) => e.event === "team_ip_allowlist_changed")?.detail;
    return { ...w, req, put, detail };
  };

  it("saves host names and comments, reads them back, and lets in who the name points to", async () => {
    hostLookup.resolve = async (_h, f) => (f === 4 ? ["198.51.100.7"] : []);
    const w = await world();
    const r = await w.put([`${HOME} # Home`, "Remote.Example.com # RDP"]);
    expect(r.status).toBe(200);
    const want = { entries: [`${HOME}/32 # Home`, `${HOST} # RDP`], yourIp: HOME };
    expect(await r.json()).toEqual(want);
    expect(await (await w.req(w.admin, "GET", "/ip-allowlist", HOME)).json()).toEqual(want);
    expect((await w.req(w.member, "GET", "/sync", "198.51.100.7")).status).toBe(200);
    expect((await w.req(w.member, "GET", "/sync", "198.51.100.8")).status).toBe(403);
    expect(await w.detail()).toBe(`Added ${HOME}/32, ${HOST}`);
    // Only a comment changed: no network was added or removed.
    expect((await w.put([`${HOME} # House`, `${HOST} # RDP`], want.entries)).status).toBe(200);
    expect(await w.detail()).toBe("Comments changed");
    expect((await w.put([HOME], want.entries)).status).toBe(409);
  });

  it("a host name alone can cover the caller; one that points elsewhere would lock them out", async () => {
    hostLookup.resolve = async (h, f) => (f === 6 ? [] : h === HOST ? [HOME] : ["198.51.100.7"]);
    const w = await world();
    expect((await w.put(["other.example.com"])).status).toBe(400);
    expect((await w.put([HOST])).status).toBe(200);
  });

  it("refuses a new name without an address, but keeps one already saved", async () => {
    let up = true;
    hostLookup.resolve = async (_h, f) => { if (!up) throw noSuchName(); return f === 4 ? ["198.51.100.7"] : []; };
    const w = await world();
    expect((await w.put([HOME, HOST])).status).toBe(200);
    up = false;
    hostLookup.clear();
    const bad = await w.put([HOME, HOST, "typo.example.com"]);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "validation", message: expect.stringContaining("typo.example.com") });
    expect((await w.put([HOME, HOST, "10.0.0.0/8"])).status).toBe(200);
  });

  it("saves several new names at once", async () => {
    hostLookup.resolve = async (_h, f) => (f === 4 ? ["198.51.100.7"] : []);
    const w = await world();
    expect((await w.put([HOME, ...Array.from({ length: 10 }, (_, i) => `h${i}.example.com`)])).status).toBe(200);
  });

  it("limits host names and comment length, and looks nothing up for someone who isn't an admin", async () => {
    let asked = 0;
    hostLookup.resolve = async () => (asked++, ["198.51.100.7"]);
    const w = await world();
    expect((await w.put([HOST, HOME], undefined, w.member)).status).toBe(404);
    expect((await w.put([HOME, ...Array.from({ length: 11 }, (_, i) => `h${i}.example.com`)])).status).toBe(400);
    expect((await w.put([`${HOME} # ${"x".repeat(61)}`])).status).toBe(400);
    expect((await w.put([HOME, "# Office"])).status).toBe(400);
    expect(asked).toBe(0);
  });
});
