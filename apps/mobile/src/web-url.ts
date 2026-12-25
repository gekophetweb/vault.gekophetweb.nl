// Started as a copy of apps/extension/entrypoints/popup/web-url.ts (the apps share no code outside packages/*).
// Parsed by hand, as in server-url.ts: React Native's global URL is a regex shim that keeps the scheme's case
// and only finds a host after a lower-case "http(s)://", so "HTTPS://Example.com" would get no Open button.

// No runtime import from @vault/* (see views.ts): UNCLEAR_IN_HOST and `hidesHost` are copies of those of
// @vault/vault-client, where they are explained; web-url.test.ts checks they agree.

const UNCLEAR_IN_HOST = new RegExp(
  "[\\u034f\\u17b4\\u17b5\\u180b-\\u180f\\ufe00-\\ufe0f\\u0000-\\u0020\\u007f-\\u00a0\\u00ad\\u061c\\u115f\\u1160" +
    "\\u2000-\\u206f\\u2215\\u29f8\\u3000-\\u3002\\u3164\\ufe52\\ufeff\\uff00-\\uff0f\\uff61\\uffa0\\ufff0-\\uffff]",
);

/** Whether an address reads like another one than it opens. */
export function hidesHost(url: string): boolean {
  const s = url.trim();
  if (s.includes("\\")) return true;
  // "https:8080" is a host and port, not a scheme.
  const scheme = /^https?:(?!\d+(?:[/?#]|$))/i.exec(s)?.[0] ?? "";
  if (scheme && !s.startsWith("//", scheme.length)) return true;
  const host = s.slice(scheme ? scheme.length + 2 : 0).split(/[/?#]/)[0]!;
  return host === "" || host.includes("@") || UNCLEAR_IN_HOST.test(host);
}

const DEFAULT_PORT: Record<string, string> = { https: "443", http: "80" };

/**
 * The http(s) URL to open for an item URL, or null. A URL without a scheme is read as https://
 * (`example.com:8080/login` is a host and port, not a scheme). The scheme is matched in any case; scheme
 * and host come out lower-cased, a default port is dropped. Anything else (data:, file:, javascript:,
 * intent: ...) is refused, and so are spaces and an address that reads like another one than it opens (`hidesHost`:
 * user info as in "bank.com@evil.example", backslashes): items shared by a team are written by other people.
 */
export function webUrl(raw: string): string | null {
  const s = raw.trim();
  if (hidesHost(s) || /\s/.test(s) || [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) return null;
  const hostPort = /^[^/?#:]+:\d+(?:[/?#]|$)/.test(s);
  const schemeMatch = hostPort ? null : /^([a-z][a-z0-9+.-]*):/i.exec(s);
  const scheme = schemeMatch ? schemeMatch[1]!.toLowerCase() : "https";
  if (scheme !== "https" && scheme !== "http") return null;
  // hidesHost: after the scheme come "//" and the host.
  const rest = schemeMatch ? s.slice(schemeMatch[0].length + 2) : s;

  const end = rest.search(/[/?#]/);
  const authority = (end < 0 ? rest : rest.slice(0, end)).toLowerCase();
  let tail = end < 0 ? "" : rest.slice(end);
  if (!tail.startsWith("/")) tail = `/${tail}`;
  if (!authority) return null;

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
