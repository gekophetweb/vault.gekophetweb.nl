import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { MemoryMailer } from "../src/mail/mailer.js";
import { ProxyTrust } from "../src/security/proxy-trust.js";
import { testConfig } from "./helpers/config.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();

describe("ProxyTrust", () => {
  it("matches addresses and CIDRs, IPv4-mapped IPv6 peers included", () => {
    const t = new ProxyTrust(["172.18.0.0/16", "2001:db8::1"]);
    expect(t.trusts("172.18.0.3")).toBe(true);
    expect(t.trusts("::ffff:172.18.0.3")).toBe(true);
    expect(t.trusts("2001:db8::1")).toBe(true);
    expect(t.trusts("10.0.0.1")).toBe(false);
    expect(t.trusts("2001:db8::2")).toBe(false);
    expect(t.trusts(undefined)).toBe(false);
  });

  it("resolves host names (the cloudflared container) and looks again when an unknown peer shows up", async () => {
    let ips = ["172.18.0.5"];
    let lookups = 0;
    const now = { t: 0 };
    const t = new ProxyTrust(["cloudflared"], {
      resolve: async () => {
        lookups++;
        return ips;
      },
      clock: () => now.t,
    });
    await t.ready();
    expect(t.trusts("172.18.0.5")).toBe(true);
    // cloudflared restarted with another address: the first request from it is not trusted, but starts a lookup.
    ips = ["172.18.0.9"];
    now.t += 10_000;
    expect(t.trusts("172.18.0.9")).toBe(false);
    await t.ready();
    expect(t.trusts("172.18.0.9")).toBe(true);
    expect(t.trusts("172.18.0.5")).toBe(false);
    // Lookups are throttled: a stream of untrusted peers does not cause one each.
    const before = lookups;
    now.t += 10_000;
    for (let i = 0; i < 20; i++) t.trusts("10.0.0.1");
    await t.ready();
    expect(lookups).toBe(before + 1);
  });

  it("a failed lookup trusts nobody by that name (and does not throw)", async () => {
    const t = new ProxyTrust(["cloudflared"], { resolve: async () => Promise.reject(new Error("ENOTFOUND")) });
    await t.ready();
    expect(t.trusts("172.18.0.5")).toBe(false);
  });
});

describe("TRUSTED_PROXIES config", () => {
  const valid = {
    DATABASE_URL: "postgres://vault:vault@db:5432/vault",
    JWT_SECRET: "j".repeat(40),
    SERVER_ENC_KEY: "A".repeat(43),
    PRELOGIN_SECRET: "p".repeat(32),
    SMTP_URL: "smtp://mailpit:1025",
    MAIL_FROM: "vault@example.test",
    APP_ORIGIN: "http://localhost:5173",
  };
  it("is empty when unset; takes IPs, CIDRs and host names", () => {
    expect(loadConfig(valid).trustedProxies).toEqual([]);
    expect(loadConfig({ ...valid, TRUSTED_PROXIES: " cloudflared, 172.18.0.0/16,2001:db8::/48 ," }).trustedProxies).toEqual([
      "cloudflared",
      "172.18.0.0/16",
      "2001:db8::/48",
    ]);
  });
  it("names a bad entry", () => {
    for (const bad of ["172.18.0.0/33", "10.0.0.0/x", "not a host", "2001:db8::/129"]) {
      expect(() => loadConfig({ ...valid, TRUSTED_PROXIES: bad })).toThrow(/TRUSTED_PROXIES/);
    }
  });
});

describe("clientIp with TRUSTED_PROXIES (security review)", () => {
  const app = (trustedProxies: string[], production = false) =>
    createApp({
      config: testConfig({ trustedProxies, production }),
      db,
      mailer: new MemoryMailer(),
      clock: () => new Date(),
      rateLimits: { login: { limit: 2, windowMs: 60_000 } },
    });
  const login = (a: ReturnType<typeof app>, peer: string, cf: string) =>
    a.request(
      "/api/auth/login",
      { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": cf }, body: "{}" },
      { incoming: { socket: { remoteAddress: peer } } },
    );

  it("a peer outside the list can't pick its address with cf-connecting-ip: it is limited by its own", async () => {
    const a = app(["172.18.0.0/16"]);
    expect((await login(a, "10.9.9.9", "203.0.113.1")).status).toBe(400);
    expect((await login(a, "10.9.9.9", "203.0.113.2")).status).toBe(400);
    expect((await login(a, "10.9.9.9", "203.0.113.3")).status).toBe(429);
  });

  it("the trusted proxy's cf-connecting-ip is the client address", async () => {
    const a = app(["172.18.0.0/16"]);
    for (let i = 1; i <= 5; i++) expect((await login(a, "::ffff:172.18.0.5", `203.0.113.${i}`)).status).toBe(400);
    await login(a, "172.18.0.5", "203.0.113.9");
    await login(a, "172.18.0.5", "203.0.113.9");
    expect((await login(a, "172.18.0.5", "203.0.113.9")).status).toBe(429);
  });

  it("unset in production, nobody's cf-connecting-ip is believed: a new one each time doesn't dodge the limit", async () => {
    const a = app([], true);
    expect((await login(a, "10.9.9.9", "203.0.113.1")).status).toBe(400);
    expect((await login(a, "10.9.9.9", "203.0.113.2")).status).toBe(400);
    expect((await login(a, "10.9.9.9", "203.0.113.3")).status).toBe(429);
  });

  it("unset in production, a peer's own address doesn't stand for the client: it may be a proxy (security review 2026-12-23)", async () => {
    const plain = (a: ReturnType<typeof app>, peer: string) =>
      a.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, { incoming: { socket: { remoteAddress: peer } } });
    // Everyone unknown shares one budget.
    const unset = app([], true);
    expect((await plain(unset, "10.9.9.1")).status).toBe(400);
    expect((await plain(unset, "10.9.9.2")).status).toBe(400);
    expect((await plain(unset, "10.9.9.3")).status).toBe(429);
    // With the proxy named, another peer without the header is the client itself.
    const set = app(["172.18.0.0/16"], true);
    for (let i = 1; i <= 4; i++) expect((await plain(set, `10.9.9.${i}`)).status).toBe(400);
  });

  it("0.0.0.0/0 and ::/0 believe every peer (the e2e stack)", async () => {
    const a = app(["0.0.0.0/0", "::/0"], true);
    for (let i = 1; i <= 5; i++) expect((await login(a, "172.18.0.5", `203.0.113.${i}`)).status).toBe(400);
    for (let i = 1; i <= 5; i++) expect((await login(a, "fd00::5", `203.0.114.${i}`)).status).toBe(400);
  });

  it("unset outside production: cf-connecting-ip is taken as is", async () => {
    const a = app([]);
    for (let i = 1; i <= 5; i++) expect((await login(a, "10.9.9.9", `203.0.113.${i}`)).status).toBe(400);
  });
});
