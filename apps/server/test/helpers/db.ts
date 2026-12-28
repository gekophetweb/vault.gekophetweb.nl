import { afterAll, beforeEach } from "vitest";
import { createDb, type Db } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { TEST_DATABASE_URL } from "./config.js";

const TABLES = ["login_attempts", "login_known_networks", "login_email_shares", "team_invite_mails", "signup_mails", "audit_log", "email_tokens", "sessions", "user_keys", "space_moves", "purged_items", "team_invites", "team_members", "items", "folders", "teams", "users"];

/** Connects to vault_test, migrates once, and truncates all tables before each test. */
export function withTestDb(): { db: Db; reset(): Promise<void> } {
  const db = createDb(TEST_DATABASE_URL);
  const ready = migrate(db);
  const reset = async () => {
    await ready;
    await db.sql.unsafe(`truncate table ${TABLES.join(", ")} restart identity cascade`);
  };
  beforeEach(reset);
  afterAll(async () => {
    await db.sql.end();
  });
  return { db, reset };
}
