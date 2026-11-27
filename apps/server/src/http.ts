import type { Context } from "hono";
import type { z } from "zod";
import * as S from "@vault/api-client";

export type ErrCode = (typeof S.API_ERROR_CODES)[number];

export const fail = (c: Context, status: 400 | 401 | 403 | 409, code: ErrCode, message: string) =>
  c.json({ code, message }, status);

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
