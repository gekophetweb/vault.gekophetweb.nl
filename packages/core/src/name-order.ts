/** How much of a name counts for its place in a list, and how many combining signs after each other. */
const MAX_COMPARED = 200;
const LONG_MARKS = /(\p{M}{4})\p{M}+/gu;

const compared = (name: string): string => name.slice(0, MAX_COMPARED).replace(LONG_MARKS, "$1");

/**
 * The order of names in every list, ignoring case and accents. Comparing a long row of combining signs takes far longer than
 * the row is long, and anyone in a team can save such names, so only what a person could tell apart counts (security audit
 * 2026-12-28, thirteenth round).
 */
export function compareNames(a: string, b: string): number {
  return compared(a).localeCompare(compared(b), undefined, { sensitivity: "base" });
}
