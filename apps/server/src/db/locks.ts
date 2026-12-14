import { sql } from "drizzle-orm";
import type { Tx } from "../vault/revision.js";

/**
 * Serializes transactions that name the same key, until this one ends. For checks on something that has no row to
 * lock, such as how many mails an address got today.
 */
export async function lockOn(tx: Tx, key: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}
