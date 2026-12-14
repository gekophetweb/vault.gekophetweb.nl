import { loadConfig, type Config } from "../../src/config.js";

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://vault:vault@db:5432/vault_test";

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    ...loadConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      JWT_SECRET: "j".repeat(40),
      SERVER_ENC_KEY: `${"B".repeat(42)}A`,
      PRELOGIN_SECRET: "p".repeat(32),
      SMTP_URL: "smtp://mailpit:1025",
      MAIL_FROM: "vault@example.test",
      APP_ORIGIN: "http://localhost:5173",
    }),
    ...overrides,
  };
}
