import { and, eq, isNull, sql } from "drizzle-orm";
import { auditIn } from "../audit.js";
import type { Db } from "./client.js";
import { users } from "./schema.js";

export type OperatorResult = "granted" | "revoked" | "unchanged" | "not_found";

/** Sets or clears `is_operator` for the account with this email (case-insensitive) and audits a change. */
export async function setOperator(db: Db, email: string, on: boolean): Promise<OperatorResult> {
  const [u] = await db.orm
    .select({ id: users.id, isOperator: users.isOperator })
    .from(users)
    .where(and(eq(sql`lower(${users.email})`, email.trim().toLowerCase()), isNull(users.deletedAt)))
    .limit(1);
  if (!u) return "not_found";
  if (u.isOperator === on) return "unchanged";
  await db.orm.transaction(async (tx) => {
    await tx.update(users).set({ isOperator: on }).where(eq(users.id, u.id));
    await auditIn(tx, u.id, on ? "operator_granted" : "operator_revoked", null);
  });
  return on ? "granted" : "revoked";
}
