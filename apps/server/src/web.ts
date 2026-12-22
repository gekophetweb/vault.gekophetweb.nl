import { readFile, realpath, stat } from "node:fs/promises";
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
  // No plugins (<object>/<embed>): nothing here uses them, and they bypass script-src in old engines.
  "object-src 'none'",
].join("; ");

/**
 * Production adds upgrade-insecure-requests (with HSTS). Not for a production build opened over plain http on this
 * machine (e.g. trying the Docker image at http://localhost:3000), where every request would be upgraded to an https
 * port that isn't there.
 */
export const CSP_PRODUCTION = `${CSP}; upgrade-insecure-requests`;

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** Security headers on every response (API and app alike). HSTS and upgrade-insecure-requests only in production. */
export function securityHeaders(opts: { production: boolean }): MiddlewareHandler {
  const headers: [string, string][] = [
    ["Content-Security-Policy", CSP],
    ["X-Frame-Options", "DENY"],
    ["Referrer-Policy", "no-referrer"],
    ["X-Content-Type-Options", "nosniff"],
    ["Permissions-Policy", "camera=(self), microphone=(), geolocation=()"],
    ["Cross-Origin-Opener-Policy", "same-origin"],
    ...(opts.production ? [["Strict-Transport-Security", "max-age=31536000; includeSubDomains"] as [string, string]] : []),
  ];
  const upgraded: [string, string][] = headers.map(([k, v]) => [k, k === "Content-Security-Policy" ? CSP_PRODUCTION : v]);
  return async (c, next) => {
    const set = opts.production && !LOCAL_HOST.test(c.req.header("host") ?? "") ? upgraded : headers;
    // Set up front (merged into responses built with c.json/c.body; with @hono/node-server this is
    // what survives the HEAD-from-GET rewrite) and again on the final response, which also covers
    // responses built directly with `new Response`.
    for (const [k, v] of set) c.header(k, v);
    await next();
    for (const [k, v] of set) c.res.headers.set(k, v);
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

const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);

/**
 * The file under `root` that the URL path `path` names, or null. Both the lexical path and the
 * real path (symlinks resolved) must stay inside the real root, so neither `..` nor a symlink can
 * escape it. `path` is Hono's `c.req.path`, which Hono has already percent-decoded once.
 */
export async function resolveWebFile(root: string, path: string): Promise<{ full: string; rel: string } | null> {
  const rel = path.replace(/^\/+/, "");
  if (rel.includes("\0")) return null;
  const realRoot = await realpath(root).catch(() => null);
  if (!realRoot) return null;
  const full = resolve(realRoot, rel);
  if (!inside(realRoot, full)) return null;
  try {
    const real = await realpath(full);
    if (!inside(realRoot, real) || !(await stat(real)).isFile()) return null;
    return { full: real, rel: real.slice(realRoot.length + 1).split(sep).join("/") };
  } catch {
    return null;
  }
}

/**
 * Serves the built web app from `dir`: real files by path; any other GET/HEAD outside /api
 * without a file extension gets index.html (client-side routes). Returns null when it has no
 * answer (the caller sends its JSON 404).
 */
export function webApp(dir: string): (c: Context) => Promise<Response | null> {
  const root = resolve(dir);
  const send = async (c: Context, f: { full: string; rel: string }) => {
    const cache =
      f.rel === "index.html" ? "no-store" : HASHED.test(f.rel) ? "public, max-age=31536000, immutable" : "no-cache";
    const headers = {
      "Content-Type": MIME[extname(f.full).toLowerCase()] ?? "application/octet-stream",
      "Cache-Control": cache,
    };
    if (c.req.method === "HEAD") return c.body(null, 200, headers);
    return c.body(new Uint8Array(await readFile(f.full)), 200, headers);
  };
  return async (c) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return null;
    const path = c.req.path;
    if (path === "/api" || path.startsWith("/api/")) return null;
    const rel = path.replace(/^\/+/, "");
    if (rel !== "" && rel !== "index.html") {
      const file = await resolveWebFile(root, path);
      if (file) return send(c, file);
      // A missing asset is a 404, not the app shell (a stale tab would otherwise run HTML as JS).
      if (rel.startsWith("assets/") || extname(rel) !== "") return null;
    }
    const index = await resolveWebFile(root, "/index.html");
    return index ? send(c, index) : null;
  };
}
