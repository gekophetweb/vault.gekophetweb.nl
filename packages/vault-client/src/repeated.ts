/**
 * Whether a sync answer names an item or a folder twice. No honest server does, and what is compared with the row held here
 * could be another copy than the one that is stored (security review 2026-12-26, tenth round).
 */
export function namesTwice(res: { items: readonly { id: string }[]; folders: readonly { id: string }[] }): boolean {
  return [res.items, res.folders].some((rows) => new Set(rows.map((r) => r.id.toLowerCase())).size !== rows.length);
}
