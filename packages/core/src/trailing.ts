/**
 * `s` without the `ch` characters at its end. By hand: `/x+$/` tries again from every `x`, so a long run of them
 * before the end froze the tab (security review 2026-12-23, fourth round).
 */
export function withoutTrailing(s: string, ch: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ch) end--;
  return s.slice(0, end);
}
