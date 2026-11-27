import { z } from "zod";

export type KdfMin = { memoryKiB: number; iterations: number };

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
  webDistDir?: string;
  /** Drizzle migrations folder; unset means the source-relative default. */
  migrationsDir?: string;
  /** NODE_ENV=production: enables HSTS. */
  production: boolean;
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
  NODE_ENV: z.string().optional(),
});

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
  return {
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
    webDistDir: e.WEB_DIST_DIR,
    migrationsDir: e.MIGRATIONS_DIR,
    production: e.NODE_ENV === "production",
  };
}
