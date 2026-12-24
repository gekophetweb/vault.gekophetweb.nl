import { getDomain } from "tldts";
import { withoutTrailing } from "./trailing.js";

export type UrlMatch = "exact" | "host" | "domain";
export type UrlRule = UrlMatch | "never";

export const MATCH_RANK: Record<UrlMatch, number> = { exact: 3, host: 2, domain: 1 };

interface Parts {
  scheme: "http" | "https";
  host: string;
  /** "" when absent or the scheme's default port. */
  port: string;
  path: string;
}

/** Hand-parsed (no WHATWG URL in core). A missing scheme reads as https; non-web schemes give null. */
function parse(input: string): Parts | null {
  let s = input.trim().toLowerCase();
  if (s === "") return null;
  let scheme: string;
  const m = /^([a-z][a-z0-9+.-]*):\/\//.exec(s);
  if (m) {
    scheme = m[1] ?? "";
    s = s.slice(m[0].length);
  } else if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/.test(s)) {
    return null; // about:, mailto:, data: ...
  } else {
    scheme = "https";
  }
  if (scheme !== "http" && scheme !== "https") return null;
  // Browsers read a backslash as a slash in http(s) URLs: `https://evil.test\@bank.com` is evil.test.
  s = (s.split(/[?#]/)[0] ?? "").replace(/\\/g, "/");
  const slash = s.indexOf("/");
  let auth = slash >= 0 ? s.slice(0, slash) : s;
  const path = slash >= 0 ? s.slice(slash) : "";
  const at = auth.lastIndexOf("@");
  if (at >= 0) auth = auth.slice(at + 1);
  let host: string;
  let port = "";
  if (auth.startsWith("[")) {
    const end = auth.indexOf("]");
    if (end < 0) return null;
    host = auth.slice(0, end + 1);
    const rest = auth.slice(end + 1);
    if (rest !== "") {
      if (!/^:\d*$/.test(rest)) return null;
      port = rest.slice(1);
    }
  } else {
    const colon = auth.lastIndexOf(":");
    if (colon >= 0) {
      port = auth.slice(colon + 1);
      host = auth.slice(0, colon);
      if (!/^\d*$/.test(port)) return null;
    } else {
      host = auth;
    }
  }
  host = host.replace(/\.$/, "");
  if (host === "" || /[\s]/.test(host)) return null;
  if (port === (scheme === "https" ? "443" : "80")) port = "";
  return { scheme, host, port, path: withoutTrailing(path, "/") };
}

export function isWebUrl(url: string): boolean {
  return /^https?:/i.test(url.trim());
}

export function siteOrigin(url: string): string | null {
  if (!isWebUrl(url)) return null;
  const p = parse(url);
  if (!p) return null;
  return `${p.scheme}://${p.host}${p.port ? `:${p.port}` : ""}`;
}

function registrable(host: string): string | null {
  if (host.startsWith("[")) return null;
  return getDomain(host, { allowPrivateDomains: true });
}

export function matchUrl(tabUrl: string, itemUrl: string, rule: UrlRule): UrlMatch | null {
  if (rule === "never") return null;
  const tab = parse(tabUrl);
  const item = parse(itemUrl);
  if (!tab || !item) return null;
  if (rule === "exact") {
    return tab.scheme === item.scheme && tab.host === item.host && tab.port === item.port && tab.path === item.path
      ? "exact"
      : null;
  }
  // Only exact looks at the port: wv003.example.nl matches wv003.example.nl:8443.
  const sameHost = tab.host === item.host;
  if (rule === "host") return sameHost ? "host" : null;
  const a = registrable(tab.host);
  const b = registrable(item.host);
  if (a === null || b === null) return sameHost ? "domain" : null;
  return a === b ? "domain" : null;
}

/**
 * True when both URLs name the same port (a missing port is the scheme's default). Matching ignores the port, so a
 * fill without asking checks it too: another port on the same host can be another service.
 */
export function samePort(tabUrl: string, itemUrl: string): boolean {
  const tab = parse(tabUrl);
  const item = parse(itemUrl);
  if (!tab || !item) return false;
  const port = (p: Parts) => p.port || (p.scheme === "https" ? "443" : "80");
  return port(tab) === port(item);
}

export function matchItem(
  tabUrl: string,
  urls: readonly { url: string; match: UrlRule }[],
): UrlMatch | null {
  let best: UrlMatch | null = null;
  for (const u of urls) {
    const m = matchUrl(tabUrl, u.url, u.match);
    if (m && (best === null || MATCH_RANK[m] > MATCH_RANK[best])) best = m;
  }
  return best;
}
