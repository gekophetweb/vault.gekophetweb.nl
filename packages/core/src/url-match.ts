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

/**
 * What comes before the first of `end`. Not by `split`: that makes a part for each one after it, and an address can hold tens of
 * thousands of them, in every item of a team (security audit 2026-12-28, fourteenth round).
 */
function before(s: string, end: RegExp): string {
  const at = s.search(end);
  return at < 0 ? s : s.slice(0, at);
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
  s = before(s, /[?#]/).replace(/\\/g, "/");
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

/**
 * Characters that make a host read like another one: spaces and marks nobody sees (a browser drops some of them), marks
 * that turn the text around, and signs that look like a dot or a slash (some count as a dot).
 */
const UNCLEAR_IN_HOST = new RegExp(
  "[\\u034f\\u17b4\\u17b5\\u180b-\\u180f\\ufe00-\\ufe0f\\u0000-\\u0020\\u007f-\\u00a0\\u00ad\\u061c\\u115f\\u1160" +
    "\\u2000-\\u206f\\u2215\\u29f8\\u3000-\\u3002\\u3164\\ufe52\\ufeff\\uff00-\\uff0f\\uff61\\uffa0\\ufff0-\\uffff]",
);

/**
 * Whether a stored address reads like another one than a browser opens, so there should be no button that opens it: a
 * backslash or a user name in it, a scheme without exactly "//" and a host after it ("https:///evil.example" opens
 * evil.example), a host with UNCLEAR_IN_HOST characters ("https://bank.example\n.evil.com" is one host), or a
 * percent-encoded one ("https://bank.example%2eevil.com" opens bank.example.evil.com; ninth round). Items in a team are
 * written by other people (security review 2026-12-25, seventh round).
 */
export function hidesHost(url: string): boolean {
  const s = url.trim();
  if (s.includes("\\")) return true;
  // "https:8080" is a host and port, not a scheme.
  const scheme = /^https?:(?!\d+(?:[/?#]|$))/i.exec(s)?.[0] ?? "";
  if (scheme && !s.startsWith("//", scheme.length)) return true;
  const host = before(s.slice(scheme ? scheme.length + 2 : 0), /[/?#]/);
  return host === "" || /[@%]/.test(host) || UNCLEAR_IN_HOST.test(host);
}

/**
 * How well the page at `tabUrl` fits a stored address, or null. An address that reads like another one than it opens
 * never fits: "https://github.com@evil.example" would be suggested, and filled without asking, on evil.example. Nor
 * does a host with letters outside ASCII: a tab names its host in ASCII ("xn--..."), so all that could fit is an ASCII
 * domain after them, as in "https://bank.example\u2571login.evil.com" (security review 2026-12-25, eighth round).
 */
export function matchUrl(tabUrl: string, itemUrl: string, rule: UrlRule): UrlMatch | null {
  const tab = readTab(tabUrl);
  return tab && matchTab(tab, itemUrl, rule);
}

/** The page's address, taken apart; `site`: its registrable domain, null when it has none (an IP address). */
type Tab = Parts & { site: string | null };

let lastTab: { url: string; tab: Tab | null } | undefined;

/** Kept for the next call: a list asks for the same page with every item. */
function readTab(url: string): Tab | null {
  if (lastTab?.url !== url) {
    const p = parse(url);
    lastTab = { url, tab: p && { ...p, site: registrable(p.host) } };
  }
  return lastTab.tab;
}

function matchTab(tab: Tab, itemUrl: string, rule: UrlRule): UrlMatch | null {
  if (rule === "never") return null;
  const site = rule === "domain" ? (tab.site ?? tab.host) : tab.host;
  // Whatever fits has this in it. Most addresses don't, and taking each apart is what takes long.
  if (!itemUrl.toLowerCase().includes(site)) return null;
  const item = parse(itemUrl);
  if (!item || hidesHost(itemUrl) || /[^!-~]/.test(item.host)) return null;
  if (rule === "exact") {
    return tab.scheme === item.scheme && tab.host === item.host && tab.port === item.port && tab.path === item.path
      ? "exact"
      : null;
  }
  // Only exact looks at the port: wv003.example.nl matches wv003.example.nl:8443.
  const sameHost = tab.host === item.host;
  if (rule === "host") return sameHost ? "host" : null;
  if (sameHost) return "domain";
  return tab.site !== null && item.host.endsWith(tab.site) && registrable(item.host) === tab.site ? "domain" : null;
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

/**
 * Addresses of one item that are compared with the page. Nobody has this many of their own, but a team member can save
 * thousands in each item, and then everybody's list took half a minute to open (security review 2026-12-26, eleventh round).
 */
const MAX_COMPARED_URLS = 500;

export function matchItem(
  tabUrl: string,
  urls: readonly { url: string; match: UrlRule }[],
): UrlMatch | null {
  let best: UrlMatch | null = null;
  const tab = readTab(tabUrl);
  if (!tab) return null;
  for (const u of urls.slice(0, MAX_COMPARED_URLS)) {
    if (u.match === "never" || (best !== null && MATCH_RANK[u.match] <= MATCH_RANK[best])) continue;
    best = matchTab(tab, u.url, u.match) ?? best;
    if (best === "exact") break;
  }
  return best;
}
