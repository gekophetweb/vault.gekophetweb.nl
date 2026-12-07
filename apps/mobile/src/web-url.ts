// Started as a copy of apps/extension/entrypoints/popup/web-url.ts (the apps share no code outside packages/*).
// Parsed by hand, as in server-url.ts: React Native's global URL is a regex shim that keeps the scheme's case
// and only finds a host after a lower-case "http(s)://", so "HTTPS://Example.com" would get no Open button.

const DEFAULT_PORT: Record<string, string> = { https: "443", http: "80" };

/**
 * The http(s) URL to open for an item URL, or null. A URL without a scheme is read as https://
 * (`example.com:8080/login` is a host and port, not a scheme). The scheme is matched in any case; scheme
 * and host come out lower-cased, a default port is dropped. Anything else (data:, file:, javascript:,
 * intent: ...) is refused, and so are user info ("bank.com@evil.example"), spaces and backslashes: items
 * shared by a team are written by other people.
 */
export function webUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s || /[\s\\]/.test(s) || [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) return null;
  const hostPort = /^[^/?#:]+:\d+(?:[/?#]|$)/.test(s);
  const schemeMatch = hostPort ? null : /^([a-z][a-z0-9+.-]*):/i.exec(s);
  const scheme = schemeMatch ? schemeMatch[1]!.toLowerCase() : "https";
  if (scheme !== "https" && scheme !== "http") return null;
  // Like a browser: "https:example.com" and "https:/example.com" mean "https://example.com".
  const rest = schemeMatch ? s.slice(schemeMatch[0].length).replace(/^\/+/, "") : s;

  const end = rest.search(/[/?#]/);
  const authority = (end < 0 ? rest : rest.slice(0, end)).toLowerCase();
  let tail = end < 0 ? "" : rest.slice(end);
  if (!tail.startsWith("/")) tail = `/${tail}`;
  if (!authority || authority.includes("@")) return null;

  let host: string;
  let port: string | null = null;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) return null;
    host = authority.slice(0, close + 1);
    if (!/^\[[0-9a-f:.]+\]$/.test(host)) return null;
    const after = authority.slice(close + 1);
    if (after) {
      if (!after.startsWith(":")) return null;
      port = after.slice(1);
    }
  } else {
    const parts = authority.split(":");
    if (parts.length > 2) return null;
    host = parts[0]!;
    if (parts.length === 2) port = parts[1]!;
    if (!host || /[[\]<>"^`{|}%]/.test(host) || /^\.+$/.test(host)) return null;
  }
  if (port !== null) {
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
    port = String(Number(port));
    if (port === DEFAULT_PORT[scheme]) port = null;
  }
  return `${scheme}://${host}${port === null ? "" : `:${port}`}${tail}`;
}
