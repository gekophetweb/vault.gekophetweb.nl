import { browser } from "wxt/browser";
import { matchItem, siteOrigin, type ItemPayload } from "@vault/core";
import { fillLogin } from "./fill";
import type { FillResult } from "./messages";

/** The origin without its scheme ("example.com", "localhost:3000"). */
const bareHost = (origin: string): string => origin.replace(/^[a-z]+:\/\//i, "");

/** Plain http is only fine for localhost and literal IP addresses (IPv6 literals count as IP) (no DNS to spoof). */
function isLocalHost(site: string): boolean {
  const host = site.startsWith("[") ? site.slice(0, site.indexOf("]") + 1) : site.replace(/:\d+$/, "");
  return host === "localhost" || host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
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
