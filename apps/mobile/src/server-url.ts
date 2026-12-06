// Parsed by hand: React Native's global URL is a regex shim that validates nothing (and @vault/core
// avoids URL for the same reason).

const DEFAULT_PORT: Record<string, number> = { https: 443, http: 80 };
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

type Result = { ok: true; origin: string } | { ok: false; message: string };
const NOT_AN_ADDRESS: Result = { ok: false, message: "That is not a server address" };

function isIpv4(host: string): boolean {
  return IPV4.test(host) && host.split(".").every((p) => Number(p) <= 255);
}

/** A DNS name: labels of [a-z0-9-], not starting or ending with "-", no empty label, not all-numeric at the end. */
function isDnsName(host: string): boolean {
  if (host.length > 253) return false;
  const labels = host.split(".");
  return labels.every((l) => LABEL.test(l)) && !/^\d+$/.test(labels[labels.length - 1]!);
}

/** Bracketed IPv6 ("[::1]"): hex digits, colons and an optional dotted tail, at least two colons. */
function isIpv6(host: string): boolean {
  return /^\[[0-9a-f:.]+\]$/.test(host) && (host.match(/:/g)?.length ?? 0) >= 2;
}

/** A host this phone may reach over plain http in a debug build: itself, the emulator's host, a private network. */
function isDevHost(host: string): boolean {
  if (host === "localhost" || host === "[::1]") return true;
  if (!isIpv4(host)) return false;
  const [a, b] = host.split(".").map(Number) as [number, number];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The server's origin from what the user typed: no scheme means https; scheme and host are
 * lowercased; path, query and fragment are dropped; a default port is left out. Refused: user info,
 * spaces, invalid hosts or ports. https anywhere; http only with `allowDevHttp` (debug builds) and
 * only to the local machine, the emulator's host (10.0.2.2) or a private-network IP (spec §6).
 */
export function normalizeServer(input: string, allowDevHttp: boolean): Result {
  const text = input.trim();
  if (!text) return { ok: false, message: "Enter the server address" };
  if (/\s/.test(text)) return NOT_AN_ADDRESS;

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text);
  const scheme = schemeMatch ? schemeMatch[1]!.toLowerCase() : "https";
  const rest = schemeMatch ? text.slice(schemeMatch[0].length) : text;
  if (scheme !== "https" && scheme !== "http") return { ok: false, message: "Use an https:// address" };

  const authority = rest.split(/[/?#]/, 1)[0]!.toLowerCase();
  if (!authority || authority.includes("@")) return NOT_AN_ADDRESS;

  let host: string;
  let portText: string | null = null;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0) return NOT_AN_ADDRESS;
    host = authority.slice(0, end + 1);
    const after = authority.slice(end + 1);
    if (after) {
      if (!after.startsWith(":")) return NOT_AN_ADDRESS;
      portText = after.slice(1);
    }
    if (!isIpv6(host)) return NOT_AN_ADDRESS;
  } else {
    const parts = authority.split(":");
    if (parts.length > 2) return NOT_AN_ADDRESS;
    host = parts[0]!;
    if (parts.length === 2) portText = parts[1]!;
    if (!(IPV4.test(host) ? isIpv4(host) : isDnsName(host))) return NOT_AN_ADDRESS;
  }

  let port = "";
  if (portText !== null) {
    if (!/^\d{1,5}$/.test(portText)) return NOT_AN_ADDRESS;
    const n = Number(portText);
    if (n < 1 || n > 65535) return NOT_AN_ADDRESS;
    if (n !== DEFAULT_PORT[scheme]) port = `:${n}`;
  }

  if (scheme === "http" && !(allowDevHttp && isDevHost(host))) return { ok: false, message: "Use an https:// address" };
  return { ok: true, origin: `${scheme}://${host}${port}` };
}
