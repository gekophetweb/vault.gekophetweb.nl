import { browser } from "wxt/browser";
import { matchItem, siteOrigin, type ItemPayload } from "@vault/core";
import { fillLogin } from "./fill";
import type { FillResult } from "./messages";

/** The origin without its scheme ("example.com", "localhost:3000"). */
const bareHost = (origin: string): string => origin.replace(/^[a-z]+:\/\//i, "");

/** IPv4 loopback (127/8), private (10/8, 172.16/12, 192.168/16) or link-local (169.254/16). */
function isLocalIPv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** IPv6 loopback (::1), unique local (fc00::/7) or link-local (fe80::/10), as a bracketed literal. */
function isLocalIPv6(literal: string): boolean {
  const ip = literal.slice(1, -1).toLowerCase();
  return ip === "::1" || /^f[cd][0-9a-f]{0,2}:/.test(ip) || /^fe[89ab][0-9a-f]?:/.test(ip);
}

/**
 * Plain http is only fine for localhost and for addresses on the local network: nothing on the way
 * can read or change the traffic there. A public IP over http is as exposed as any other http site.
 */
function isLocalHost(site: string): boolean {
  if (site.startsWith("[")) return isLocalIPv6(site.slice(0, site.indexOf("]") + 1));
  const host = site.replace(/:\d+$/, "");
  return host === "localhost" || isLocalIPv4(host);
}

/**
 * Fills the login of `payload` into the top frame of `req.tabId`. Never throws: a closed tab or a
 * page that refuses injection (web store, PDF viewer) comes back as `no_form`.
 */
export async function fillTab(payload: ItemPayload, req: { tabId: number; confirmed: boolean; site?: string }): Promise<FillResult> {
  try {
    const tab = await browser.tabs.get(req.tabId);
    const origin = tab.url ? siteOrigin(tab.url) : null;
    if (!tab.url || origin === null) return { filled: false, reason: "not_web" };
    // The full origin, scheme included: a "yes" given for https://x does not cover http://x.
    const tabSite = origin;
    // A confirmation must name the origin the user was shown; no site or a different tab origin asks again.
    const confirmed = req.confirmed && req.site === tabSite;
    if (!confirmed) {
      const matches = matchItem(tab.url, payload.urls) !== null;
      const insecure = origin.startsWith("http:") && !isLocalHost(bareHost(origin));
      if (!matches || insecure) {
        const first = payload.urls[0]?.url;
        const itemOrigin = first ? siteOrigin(first) : null;
        return { filled: false, reason: "needs_confirm", itemSite: itemOrigin ?? "", tabSite };
      }
    }
    const results = await browser.scripting.executeScript({
      target: { tabId: req.tabId, frameIds: [0] },
      func: fillLogin,
      args: [payload.username ?? null, payload.password ?? null, origin],
    });
    const result = results[0]?.result;
    if (result === "filled") return { filled: true };
    return { filled: false, reason: result === "wrong_site" ? "wrong_site" : "no_form" };
  } catch {
    return { filled: false, reason: "no_form" };
  }
}
