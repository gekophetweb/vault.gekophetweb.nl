import type { Context } from "hono";
import type { z } from "zod";
import * as S from "@vault/api-client";

export type ErrCode = (typeof S.API_ERROR_CODES)[number];

export const fail = (c: Context, status: 400 | 401 | 403 | 404 | 409 | 426 | 429, code: ErrCode, message: string) =>
  c.json({ code, message }, status);

/** A member outside the team's IP allowlist (teams/access.ts IpRestricted). */
export const ipRestrictedResponse = (c: Context) =>
  fail(c, 403, "ip_restricted", "This team can only be used from approved networks");

export class BadBody extends Error {}

/** Validates the JSON body with a shared schema. Never echoes values back (they may be secrets). */
export async function parseBody<T extends z.ZodTypeAny>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new BadBody("Invalid JSON body");
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    const paths = [...new Set(r.error.issues.map((i) => i.path.join(".") || "body"))];
    throw new BadBody(`Invalid request: ${paths.join(", ")}`);
  }
  return r.data;
}

/** 423: the email is locked; the lock is counted down in seconds. */
export const lockedResponse = (c: Context, retryAfter: number) => {
  c.header("Retry-After", String(retryAfter));
  return c.json({ code: "locked", message: "Too many failed attempts", retryAfter }, 423);
};
