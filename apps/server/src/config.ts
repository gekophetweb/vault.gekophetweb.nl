import { z } from "zod";

export type KdfMin = { memoryKiB: number; iterations: number };

export type Config = {
  port: number;
  databaseUrl: string;
  jwtSecret: string;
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

// 32 bytes as base64url (43 chars); plain base64 from `openssl rand -base64 32` is accepted too.
const B64_32 = /^[A-Za-z0-9_+/-]{43}=?$/;

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, "must be at least 32 characters"),
  SERVER_ENC_KEY: z.string().regex(B64_32, "must be 32 bytes, base64url encoded"),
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
