import { DEFAULT_KDF, type KdfParams } from "@vault/core";
import { z } from "zod";
import { validProxyEntry } from "./security/proxy-trust.js";

export type KdfMin = { memoryKiB: number; iterations: number };

/** Add the old DEFAULT_KDF here when a release changes it: accounts keep the settings they were made with. */
export const SHIPPED_KDFS: readonly Readonly<KdfParams>[] = [DEFAULT_KDF];

/** One deployment of the vault: its own server, database and accounts (data residency). */
export type Region = { id: string; name: string; origin: string };

export type Config = {
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  /** SERVER_ENC_KEY, normalized to base64url (32 bytes). */
  serverEncKey: string;
  preloginSecret: string;
  smtpUrl: string;
  mailFrom: string;
  appOrigin: string;
  tunnelToken?: string;
  kdfMin: KdfMin;
  /**
   * Every KDF setting the apps have made accounts with (SHIPPED_KDFS). Prelogin answers an unknown email with one of
   * these only: any client may register with settings of its own.
   */
  shippedKdfs: readonly Readonly<KdfParams>[];
  webDistDir?: string;
  /** Drizzle migrations folder; unset means the source-relative default. */
  migrationsDir?: string;
  /** The database was migrated by the container's first step (start.sh); this process has a login that can't. */
  databasePrepared: boolean;
  /** Every region, in REGIONS order (this one alone when REGIONS is unset). */
  regions: Region[];
  /** The id of this deployment's own region. */
  region: string;
  /** NODE_ENV=production: enables HSTS. */
  production: boolean;
  /** REQUIRE_SIGNED_ROSTERS: refuse unsigned member-list changes to a team that has a signed list (426). On unless "false" or "0". */
  requireSignedRosters: boolean;
  /**
   * TRUSTED_PROXIES: the peers (IPs, CIDRs or host names such as `cloudflared`) whose cf-connecting-ip is believed.
   * Empty: nobody's in production (with a warning at start), everybody's elsewhere.
   */
  trustedProxies: string[];
};

/**
 * SERVER_ENC_KEY: exactly 32 bytes, as base64url or standard base64 (`openssl rand -base64 32`),
 * padding optional. Returns the canonical base64url form, or null. Never echoes the value.
 */
function normalizeEncKey(raw: string): string | null {
  const s = raw.trim().replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (!/^[A-Za-z0-9_-]{43}$/.test(s)) return null;
  const bytes = Buffer.from(s, "base64url");
  // Re-encoding catches non-canonical trailing bits (a 43rd char that doesn't fit 32 bytes).
  return bytes.length === 32 && bytes.toString("base64url") === s ? s : null;
}

const EncKey = z.string().transform((v, ctx) => {
  const key = normalizeEncKey(v);
  if (key === null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be exactly 32 bytes, base64 or base64url encoded" });
    return z.NEVER;
  }
  return key;
});

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** An https origin with no path (http only for the local machine), or null. */
function regionOrigin(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.origin !== raw) return null;
    if (u.protocol === "https:") return raw;
    return u.protocol === "http:" && LOCAL_HOSTS.includes(u.hostname) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * REGIONS: comma-separated `id=Name=origin`. Entries are trimmed and empty ones (a trailing comma)
 * ignored. Throws an Error naming the bad entry; ids, names and origins must be unique.
 */
export function parseRegions(raw: string): Region[] {
  const regions: Region[] = [];
  for (const entry of raw.split(",").map((e) => e.trim()).filter((e) => e !== "")) {
    const parts = entry.split("=").map((p) => p.trim());
    if (parts.length !== 3) throw new Error(`"${entry}" is not id=Name=origin`);
    const [id, name, rawOrigin] = parts as [string, string, string];
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`"${entry}": the id may only hold a-z, 0-9 and -`);
    if (name === "") throw new Error(`"${entry}": the name is empty`);
    const origin = regionOrigin(rawOrigin);
    if (!origin) throw new Error(`"${entry}": the origin must be https://host with no path (http only for localhost)`);
    if (regions.some((r) => r.id === id)) throw new Error(`the id "${id}" appears twice`);
    if (regions.some((r) => r.name === name)) throw new Error(`the name "${name}" appears twice`);
    if (regions.some((r) => r.origin === origin)) throw new Error(`the origin "${origin}" appears twice`);
    regions.push({ id, name, origin });
  }
  if (regions.length === 0) throw new Error("lists no region");
  return regions;
}

/** The regions and this deployment's own, or the problems as `NAME: message` lines. */
function loadRegions(e: { REGIONS?: string | undefined; REGION?: string | undefined; APP_ORIGIN: string }): { regions: Region[]; region: string } | string[] {
  const self = new URL(e.APP_ORIGIN).origin;
  if (e.REGIONS === undefined) {
    if (e.REGION !== undefined) return ["  REGION: set without REGIONS"];
    return { regions: [{ id: "default", name: new URL(self).hostname, origin: self }], region: "default" };
  }
  let regions: Region[];
  try {
    regions = parseRegions(e.REGIONS);
  } catch (err) {
    return [`  REGIONS: ${(err as Error).message}`];
  }
  if (e.REGION === undefined) return ["  REGION: required when REGIONS is set"];
  const own = regions.find((r) => r.id === e.REGION);
  if (!own) return [`  REGION: "${e.REGION}" is not an id in REGIONS`];
  if (own.origin !== self) return [`  REGION: "${e.REGION}" has origin ${own.origin}, but APP_ORIGIN is ${self}`];
  return { regions, region: own.id };
}

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, "must be at least 32 characters"),
  SERVER_ENC_KEY: EncKey,
  PRELOGIN_SECRET: z.string().min(16, "must be at least 16 characters"),
  SMTP_URL: z.string().min(1),
  MAIL_FROM: z.string().min(1),
  APP_ORIGIN: z.string().url(),
  TUNNEL_TOKEN: z.string().min(1).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  WEB_DIST_DIR: z.string().min(1).optional(),
  MIGRATIONS_DIR: z.string().min(1).optional(),
  DATABASE_PREPARED: z.string().optional(),
  NODE_ENV: z.string().optional(),
  REGIONS: z.string().min(1).optional(),
  REGION: z.string().min(1).optional(),
  REQUIRE_SIGNED_ROSTERS: z
    .string()
    .optional()
    .transform((v) => v === undefined || !["false", "0"].includes(v.trim().toLowerCase())),
  TRUSTED_PROXIES: z
    .string()
    .optional()
    .transform((v, ctx) => {
      const entries = (v ?? "").split(",").map((e) => e.trim()).filter((e) => e !== "");
      const bad = entries.find((e) => !validProxyEntry(e));
      if (bad === undefined) return entries;
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `"${bad}" is not an IP address, CIDR or host name` });
      return z.NEVER;
    }),
});

/**
 * The secrets in .env.example (SERVER_ENC_KEY normalized): public, so a production server never starts with one.
 * A test reads that file, so changing it there without changing it here fails.
 */
const EXAMPLE_SECRETS = {
  JWT_SECRET: "dev-only-jwt-secret-change-me-0123456789abcdef",
  SERVER_ENC_KEY: "ZGV2LW9ubHktc2VydmVyLWVuYy1rZXktMzItYnl0ZXM",
  PRELOGIN_SECRET: "dev-only-prelogin-secret-change-me",
} as const;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  // Treat empty strings (e.g. `TUNNEL_TOKEN=` in .env) as unset.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => {
      const name = String(i.path[0] ?? "env");
      return `  ${name}: ${i.message}`;
    });
    throw new Error(`Invalid environment configuration:\n${lines.join("\n")}`);
  }
  const e = parsed.data;
  if (e.NODE_ENV === "production") {
    const names = (Object.keys(EXAMPLE_SECRETS) as (keyof typeof EXAMPLE_SECRETS)[]).filter((n) => e[n] === EXAMPLE_SECRETS[n]);
    if (names.length > 0) {
      const lines = names.map((n) => `  ${n}: is the public example value from .env.example; generate your own (docs/deploy.md)`);
      throw new Error(`Invalid environment configuration:\n${lines.join("\n")}`);
    }
  }
  const regions = loadRegions(e);
  if (Array.isArray(regions)) throw new Error(`Invalid environment configuration:\n${regions.join("\n")}`);
  return {
    ...regions,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    jwtSecret: e.JWT_SECRET,
    serverEncKey: e.SERVER_ENC_KEY,
    preloginSecret: e.PRELOGIN_SECRET,
    smtpUrl: e.SMTP_URL,
    mailFrom: e.MAIL_FROM,
    appOrigin: e.APP_ORIGIN,
    tunnelToken: e.TUNNEL_TOKEN,
    kdfMin: { memoryKiB: 65536, iterations: 3 },
    shippedKdfs: SHIPPED_KDFS,
    webDistDir: e.WEB_DIST_DIR,
    migrationsDir: e.MIGRATIONS_DIR,
    databasePrepared: e.DATABASE_PREPARED === "1",
    production: e.NODE_ENV === "production",
    requireSignedRosters: e.REQUIRE_SIGNED_ROSTERS,
    trustedProxies: e.TRUSTED_PROXIES,
  };
}
