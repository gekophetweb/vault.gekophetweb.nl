// Copied from apps/extension/entrypoints/popup/web-url.ts (the apps share no code outside packages/*).
/**
 * The http(s) URL to open for an item URL, or null. A URL without a scheme is read as https://
 * (`example.com:8080/login` is a host and port, not a scheme). Anything else (data:, file:,
 * javascript:, intent: ...) is refused: items shared by a team are written by other people.
 */
export function webUrl(raw: string): string | null {
  const s = raw.trim();
  const hostPort = /^[^/?#:]+:\d+(?:[/?#]|$)/.test(s);
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) && !hostPort;
  if (hasScheme && !/^https?:/i.test(s)) return null;
  try {
    const u = new URL(hasScheme ? s : `https://${s}`);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "" ? u.href : null;
  } catch {
    return null;
  }
}
