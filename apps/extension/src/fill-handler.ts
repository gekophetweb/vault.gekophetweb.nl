import { browser } from "wxt/browser";
import { matchUrl, samePort, siteOrigin, type ItemPayload } from "@vault/core";
import { fillLogin } from "./fill";
import type { FillResult } from "./messages";

/** The origin without its scheme ("example.com", "localhost:3000"). */
const bareHost = (origin: string): string => origin.replace(/^[a-z]+:\/\//i, "");

/**
 * Plain http fills without asking only on this computer (localhost, 127/8, ::1): traffic there never leaves it. On a
 * local network anyone on the same Wi-Fi can read or spoof http, so a LAN address asks like any other http site.
 */
function isLoopback(site: string): boolean {
  if (site.startsWith("[")) return site.slice(1, site.indexOf("]")).toLowerCase() === "::1";
  const host = site.replace(/:\d+$/, "");
  return host === "localhost" || host.endsWith(".localhost") || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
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
      // A matching URL on another port (another service on the same host) asks too.
      const tabUrl = tab.url;
      const matches = payload.urls.some((u) => matchUrl(tabUrl, u.url, u.match) !== null && samePort(tabUrl, u.url));
      const insecure = origin.startsWith("http:") && !isLoopback(bareHost(origin));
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
