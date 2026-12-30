import { z } from "zod";

/**
 * True when a list in `value`, however deep, has an entry that `schema` refuses: it stops at the first one. The schema itself
 * goes on, and describes what is wrong with every entry: with thousands of "{}" in the lists of an item, or hundreds of
 * thousands in an answer of the server, that took seconds and a gigabyte (security audit 2026-12-29, fifteenth round). So ask
 * this first, and parse only what it finds nothing wrong with. An entry point of its own: the api client needs nothing else
 * of this package, and the Android screen tests can't load the rest.
 */
export function wrongInList(schema: z.ZodType, value: unknown): boolean {
  let s: unknown = schema;
  while (s instanceof z.ZodOptional || s instanceof z.ZodNullable || s instanceof z.ZodDefault) s = s.unwrap();
  if (s instanceof z.ZodArray) {
    const entry = s.element as z.ZodType;
    return Array.isArray(value) && value.some((x) => wrongInList(entry, x) || !entry.safeParse(x).success);
  }
  if (!(s instanceof z.ZodObject) || typeof value !== "object" || value === null) return false;
  return Object.entries(s.shape as Record<string, z.ZodType>).some(([key, of]) => wrongInList(of, (value as Record<string, unknown>)[key]));
}
