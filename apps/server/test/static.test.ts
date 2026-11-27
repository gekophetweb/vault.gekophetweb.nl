import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/client.js";
import { MemoryMailer } from "../src/mail/mailer.js";
import { testConfig } from "./helpers/config.js";

const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; " +
  "connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

let dir: string;
const INDEX = "<!doctype html><title>Vault</title><div id=root></div>";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "vault-web-"));
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "favicon.svg"), "<svg/>");
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "index-AbC123de.js"), "console.log(1)");
  writeFileSync(join(dir, "assets", "index-AbC123de.css"), "body{}");
  writeFileSync(join(dir, "..", "secret-outside.txt"), "nope");
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(dir, "..", "secret-outside.txt"), { force: true });
});

// Static routes never touch the database.
const noDb = { sql: () => Promise.reject(new Error("no db")) } as unknown as Db;
const app = (webDistDir?: string) =>
  createApp({ config: testConfig(), db: noDb, mailer: new MemoryMailer(), clock: () => new Date(), webDistDir });

function expectSecurityHeaders(res: Response) {
  expect(res.headers.get("content-security-policy")).toBe(CSP);
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("permissions-policy")).toBe("camera=(), microphone=(), geolocation=()");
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
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    const svg = await app(dir).request("/favicon.svg");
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

  it("does not escape the dist directory", async () => {
    for (const p of ["/../secret-outside.txt", "/%2e%2e/secret-outside.txt", "/assets/%2e%2e%2f..%2fsecret-outside.txt"]) {
      const res = await app(dir).request(p);
      expect(await res.text()).not.toContain("nope");
    }
  });

  it("only answers GET and HEAD with the app", async () => {
    const res = await app(dir).request("/vault", { method: "POST" });
    expect(res.status).toBe(404);
    const head = await app(dir).request("/vault", { method: "HEAD" });
    expect(head.status).toBe(200);
  });

  it("sends the security headers on API responses and without a web build", async () => {
    const res = await app().request("/api/health");
    expectSecurityHeaders(res);
    const root = await app().request("/");
    expect(root.status).toBe(404);
    expectSecurityHeaders(root);
  });

  it("adds HSTS only in production", async () => {
    expect((await app(dir).request("/")).headers.get("strict-transport-security")).toBeNull();
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const res = await app(dir).request("/");
      expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
