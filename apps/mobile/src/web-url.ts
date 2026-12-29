// Started as a copy of apps/extension/entrypoints/popup/web-url.ts (the apps share no code outside packages/*).
// Parsed by hand, as in server-url.ts: React Native's global URL is a regex shim that keeps the scheme's case
// and only finds a host after a lower-case "http(s)://", so "HTTPS://Example.com" would get no Open button.

// No runtime import from @vault/* (see views.ts): UNCLEAR_IN_HOST and `hidesHost` are copies of those of
// @vault/core (url-match.ts), where they are explained; web-url.test.ts checks they agree.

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
  // Not by `split`, which is slow for an address with tens of thousands of these (security audit 2026-12-28, fourteenth round).
  const rest = s.slice(scheme ? scheme.length + 2 : 0);
  const path = rest.search(/[/?#]/);
  const host = path < 0 ? rest : rest.slice(0, path);
  return host === "" || /[@%]/.test(host) || UNCLEAR_IN_HOST.test(host);
}

/** One label of a host as punycode (RFC 3492). */
function punycode(label: string): string {
  const input = [...label].map((c) => c.codePointAt(0)!);
  const basic = input.filter((c) => c < 0x80);
  let out = basic.map((c) => String.fromCharCode(c)).join("") + (basic.length > 0 ? "-" : "");
  const digit = (d: number) => String.fromCharCode(d < 26 ? d + 97 : d + 22);
  let [n, delta, bias, done] = [0x80, 0, 72, basic.length];
  while (done < input.length) {
    const next = Math.min(...input.filter((c) => c >= n));
    delta += (next - n) * (done + 1);
    n = next;
    for (const c of input) {
      if (c < n) delta++;
      if (c !== n) continue;
      let q = delta;
      for (let k = 36; ; k += 36) {
        const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
        if (q < t) break;
        out += digit(t + ((q - t) % (36 - t)));
        q = Math.floor((q - t) / (36 - t));
      }
      out += digit(q);
      delta = done === basic.length ? Math.floor(delta / 700) : delta >> 1;
      delta += Math.floor(delta / (done + 1));
      let k = 0;
      for (; delta > 455; k += 36) delta = Math.floor(delta / 35);
      bias = k + Math.floor((36 * delta) / (delta + 38));
      delta = 0;
      done++;
    }
    delta++;
    n++;
  }
  return out;
}

/**
 * A host as a browser names it: letters outside ASCII as "xn--...". That is both opened and shown ("Opens ..."): in its
 * own letters "https://bank.example\u2571login.evil.com" reads like bank.example, and "b\u0430nk.example" with a
 * Cyrillic a like the real one (security review 2026-12-25, eighth round). Null when it can't be a host.
 */
function asciiHost(host: string): string | null {
  // No host is longer, and punycode takes seconds for a very long one (security audit 2026-12-28, thirteenth round).
  if (host.length > 253) return null;
  if (/^[!-~]*$/.test(host)) return host;
  // Twice: a sign can turn into a capital.
  const plain = host.normalize("NFKC").toLowerCase().normalize("NFKC");
  // One sign can stand for several, "\u2100" for "a/c".
  if (/[^a-z0-9._\-\u0080-\uffff]/.test(plain) || UNCLEAR_IN_HOST.test(plain)) return null;
  const labels = plain.split(".").map((l) => (/^[!-~]*$/.test(l) ? l : `xn--${punycode(l)}`));
  return labels.some((l) => l.length > 63) ? null : labels.join(".");
}

const DEFAULT_PORT: Record<string, string> = { https: "443", http: "80" };

/**
 * The http(s) URL to open for an item URL, or null. A URL without a scheme is read as https://
 * (`example.com:8080/login` is a host and port, not a scheme). The scheme is matched in any case; scheme
 * and host come out lower-cased, a host with other letters as "xn--...", a default port is dropped. Anything else (data:, file:, javascript:,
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
    const ascii = asciiHost(host);
    if (ascii === null) return null;
    host = ascii;
  }
  if (port !== null) {
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
    port = String(Number(port));
    if (port === DEFAULT_PORT[scheme]) port = null;
  }
  return `${scheme}://${host}${port === null ? "" : `:${port}`}${tail}`;
}
