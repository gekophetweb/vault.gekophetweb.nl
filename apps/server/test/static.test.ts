import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/client.js";
import { MemoryMailer } from "../src/mail/mailer.js";
import { resolveWebFile } from "../src/web.js";
import { testConfig } from "./helpers/config.js";

const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; " +
  "connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";

// A unique sandbox per run: dist/ is served, secret-outside.txt sits next to it (outside the root).
let base: string;
let dir: string;
const INDEX = "<!doctype html><title>Vault</title><div id=root></div>";

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "vault-web-"));
  dir = join(base, "dist");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "favicon.svg"), "<svg/>");
  writeFileSync(join(dir, "assets", "index-AbC123de.js"), "console.log(1)");
  writeFileSync(join(dir, "assets", "index-AbC123de.css"), "body{}");
  writeFileSync(join(base, "secret-outside.txt"), "nope");
  symlinkSync(join(base, "secret-outside.txt"), join(dir, "assets", "link-AbC123de.js"));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

// Static routes never touch the database.
const noDb = { sql: () => Promise.reject(new Error("no db")) } as unknown as Db;
const app = (webDistDir?: string, production = false) =>
  createApp({
    config: testConfig({ production }),
    db: noDb,
    mailer: new MemoryMailer(),
    clock: () => new Date(),
    webDistDir,
  });

function expectSecurityHeaders(res: Response) {
  expect(res.headers.get("content-security-policy")).toBe(CSP);
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("permissions-policy")).toBe("camera=(self), microphone=(), geolocation=()");
  expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
}

describe("static web app", () => {
  it("serves index.html at / with no-store and the security headers", async () => {
    const res = await app(dir).request("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expectSecurityHeaders(res);
    expect(await res.text()).toBe(INDEX);
  });

  it("falls back to index.html for SPA paths like /vault/abc", async () => {
    const res = await app(dir).request("/vault/abc");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expectSecurityHeaders(res);
  });

  it("serves hashed assets as immutable with their content type", async () => {
    const js = await app(dir).request("/assets/index-AbC123de.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(js.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await js.text()).toBe("console.log(1)");
    const css = await app(dir).request("/assets/index-AbC123de.css");
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    const svg = await app(dir).request("/favicon.svg");
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toMatch(/^image\/svg\+xml/);
    expect(svg.headers.get("cache-control")).toBe("no-cache");
  });

  it("404s a missing asset instead of answering with index.html", async () => {
    const res = await app(dir).request("/assets/missing-123.js");
    expect(res.status).toBe(404);
    expectSecurityHeaders(res);
  });

  it("keeps /api 404s as JSON", async () => {
    const res = await app(dir).request("/api/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ code: "not_found", message: "Not found" });
    expectSecurityHeaders(res);
  });

  it("does not escape the dist directory through encoded paths", async () => {
    for (const p of ["/../secret-outside.txt", "/%2e%2e/secret-outside.txt", "/assets/%2e%2e%2f..%2fsecret-outside.txt"]) {
      const res = await app(dir).request(p);
      const body = await res.text();
      expect(body).not.toContain("nope");
      // Either the app shell (a client route) or a 404; never the outside file.
      expect([200, 404]).toContain(res.status);
      if (res.status === 200) expect(body).toBe(INDEX);
    }
  });

  it("does not follow a symlink out of the dist directory", async () => {
    const res = await app(dir).request("/assets/link-AbC123de.js");
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("nope");
  });

  it("resolveWebFile rejects raw .. paths and symlink escapes", async () => {
    expect(await resolveWebFile(dir, "/../secret-outside.txt")).toBeNull();
    expect(await resolveWebFile(dir, "/assets/../../secret-outside.txt")).toBeNull();
    expect(await resolveWebFile(dir, "/assets/link-AbC123de.js")).toBeNull();
    expect(await resolveWebFile(dir, "/a\0b")).toBeNull();
    expect((await resolveWebFile(dir, "/assets/../index.html"))?.rel).toBe("index.html");
    expect((await resolveWebFile(dir, "/assets/index-AbC123de.js"))?.rel).toBe("assets/index-AbC123de.js");
  });

  it("only answers GET and HEAD with the app", async () => {
    const res = await app(dir).request("/vault", { method: "POST" });
    expect(res.status).toBe(404);
    const head = await app(dir).request("/vault", { method: "HEAD" });
    expect(head.status).toBe(200);
  });

  it("sends the security headers on API responses and without a web build", async () => {
    const res = await app().request("/api/health");
    expect(res.status).toBe(503);
    expectSecurityHeaders(res);
    const head = await app().request("/api/health", { method: "HEAD" });
    expectSecurityHeaders(head);
    const root = await app().request("/");
    expect(root.status).toBe(404);
    expectSecurityHeaders(root);
  });

  it("adds HSTS only in production (from Config)", async () => {
    const dev = await app(dir).request("/");
    expect(dev.status).toBe(200);
    expect(dev.headers.get("strict-transport-security")).toBeNull();
    const prod = await app(dir, true).request("/");
    expect(prod.status).toBe(200);
    expect(prod.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
  });

  it("adds upgrade-insecure-requests only in production, and not for a local host", async () => {
    const dev = await app(dir).request("/", { headers: { host: "vault.example" } });
    expect(dev.headers.get("content-security-policy")).toBe(CSP);
    const prod = await app(dir, true).request("/", { headers: { host: "vault.example" } });
    expect(prod.headers.get("content-security-policy")).toBe(`${CSP}; upgrade-insecure-requests`);
    const api = await app(undefined, true).request("/api/nope", { headers: { host: "vault.example" } });
    expect(api.headers.get("content-security-policy")).toBe(`${CSP}; upgrade-insecure-requests`);
    for (const host of ["localhost:3000", "127.0.0.1:3000", "[::1]:3000", "localhost"]) {
      const local = await app(dir, true).request("/", { headers: { host } });
      expect(local.headers.get("content-security-policy"), host).toBe(CSP);
    }
  });
});
