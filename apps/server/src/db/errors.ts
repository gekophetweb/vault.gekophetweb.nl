/** True when a Postgres unique violation is behind this error (drizzle wraps the driver's error in `cause`). */
export const isUniqueViolation = (e: unknown): boolean => hasCode(e, "23505");

/** True when Postgres ended the transaction because it and another waited for each other. */
export const isDeadlock = (e: unknown): boolean => hasCode(e, "40P01");

function hasCode(e: unknown, code: string): boolean {
  for (let x: unknown = e, i = 0; x && typeof x === "object" && i < 4; i++, x = (x as { cause?: unknown }).cause) {
    if ((x as { code?: unknown }).code === code) return true;
  }
  return false;
}
