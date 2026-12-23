import { NeedsLookup, lookUp, settle } from "../teams/ip-allowlist.js";
import type { Tx } from "../vault/revision.js";
import type { Db } from "./client.js";
import { isDeadlock } from "./errors.js";

const DEADLOCK_TRIES = 4;

/**
 * `db`, with transactions that start again where that is what they need (security review 2026-12-23, third round). A
 * transaction rolls back wholly, so its function may run more than once: it must keep nothing outside of it.
 *
 * - NeedsLookup: a team's allowlist holds a host name DNS has to be asked for. That happens here, after the rollback: a
 *   request that waits for DNS holds no connection and no row lock, or one name that never answers stops everybody.
 *   The next run takes what is known then, whatever that is.
 * - A deadlock: Postgres ends one of the two, which would otherwise fail for no fault of its own.
 */
export function retrying(db: Db): Db {
  const transaction = async <T>(fn: (tx: Tx) => Promise<T>, config?: unknown): Promise<T> => {
    let asked = false;
    for (let attempt = 1; ; ) {
      try {
        return await db.orm.transaction(async (tx) => {
          if (asked) settle(tx);
          return fn(tx);
        }, config as never);
      } catch (e) {
        if (e instanceof NeedsLookup && !asked) {
          await lookUp(e);
          asked = true;
        } else if (isDeadlock(e) && attempt < DEADLOCK_TRIES) {
          // Not both at the same moment again.
          await new Promise((r) => setTimeout(r, Math.random() * 50 * attempt));
          attempt++;
        } else throw e;
      }
    }
  };
  return { sql: db.sql, orm: Object.assign(Object.create(db.orm ?? null) as Db["orm"], { transaction }) };
}
