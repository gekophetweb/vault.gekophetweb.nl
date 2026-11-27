import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { Context, MiddlewareHandler } from "hono";

export const CSP = [
  "default-src 'self'",
  // hash-wasm compiles its Argon2 WebAssembly module at runtime.
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

/** Security headers on every response (API and app alike). HSTS only in production. */
export function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const h = c.res.headers;
    h.set("Content-Security-Policy", CSP);
    h.set("X-Frame-Options", "DENY");
    h.set("Referrer-Policy", "no-referrer");
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (process.env.NODE_ENV === "production") {
      h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
  };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** Vite's hashed output (`assets/name-HASH.ext`) never changes under the same name. */
const HASHED = /^assets\/.+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

async function fileAt(root: string, rel: string): Promise<string | null> {
  const full = resolve(root, rel);
  if (full !== root && !full.startsWith(root + sep)) return null;
  try {
    return (await stat(full)).isFile() ? full : null;
  } catch {
    return null;
  }
}

/**
 * Serves the built web app from `dir`: real files by path, anything else that is not under
 * /api and has no file extension gets index.html (client-side routes). Only GET and HEAD.
 */
export function webApp(dir: string): (c: Context) => Promise<Response | null> {
  const root = resolve(dir);
  const send = async (c: Context, full: string, rel: string) => {
    const cache =
      rel === "index.html" ? "no-store" : HASHED.test(rel) ? "public, max-age=31536000, immutable" : "no-cache";
    const headers = {
      "Content-Type": MIME[extname(full).toLowerCase()] ?? "application/octet-stream",
      "Cache-Control": cache,
    };
    if (c.req.method === "HEAD") return c.body(null, 200, headers);
    return c.body(new Uint8Array(await readFile(full)), 200, headers);
  };
  return async (c) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return null;
    const path = c.req.path;
    if (path === "/api" || path.startsWith("/api/")) return null;
    let rel: string;
    try {
      rel = decodeURIComponent(path).replace(/^\/+/, "");
    } catch {
      return null;
    }
    if (rel.includes("\0")) return null;
    if (rel !== "" && rel !== "index.html") {
      const full = await fileAt(root, rel);
      if (full) return send(c, full, rel.replace(/\\/g, "/"));
      // A missing asset is a 404, not the app shell (a stale tab would otherwise run HTML as JS).
      if (rel.startsWith("assets/") || extname(rel) !== "") return null;
    }
    const index = await fileAt(root, "index.html");
    return index ? send(c, index, "index.html") : null;
  };
}
