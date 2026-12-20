import { BlockList, isIP } from "node:net";

/** Most entries one team's allowlist may hold. */
export const MAX_IP_ENTRIES = 100;

const MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** `::ffff:1.2.3.4` (an IPv4 client on a dual-stack socket) as plain IPv4. */
function unmap(ip: string): string {
  const m = MAPPED.exec(ip);
  return m ? m[1]! : ip;
}

function v4ToBig(ip: string): bigint {
  return ip.split(".").reduce((n, p) => (n << 8n) | BigInt(Number(p)), 0n);
}

function v6ToBig(ip: string): bigint {
  const [head = "", tail] = ip.split("::");
  const parts = (s: string) => (s ? s.split(":") : []);
  let h = parts(head);
  let t = tail === undefined ? [] : parts(tail);
  // An embedded IPv4 tail (::ffff:1.2.3.4) is two groups.
  const v4 = (g: string[]) => {
    const last = g.at(-1);
    if (!last?.includes(".")) return g;
    const n = v4ToBig(last);
    return [...g.slice(0, -1), (n >> 16n).toString(16), (n & 0xffffn).toString(16)];
  };
  h = v4(h);
  t = v4(t);
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n);
}

function bigToV4(n: bigint): string {
  return [24n, 16n, 8n, 0n].map((s) => ((n >> s) & 0xffn).toString()).join(".");
}

function bigToV6(n: bigint): string {
  const groups = Array.from({ length: 8 }, (_, i) => Number((n >> BigInt((7 - i) * 16)) & 0xffffn));
  // Compress the longest run of zero groups (two or more), as RFC 5952 says.
  let best = -1;
  let len = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > len && j - i > 1) [best, len] = [i, j - i];
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best < 0) return hex.join(":");
  return `${hex.slice(0, best).join(":")}::${hex.slice(best + len).join(":")}`;
}

/**
 * One allowlist entry as stored: an address or a CIDR range, trimmed, with its host bits zeroed (`10.1.2.3/8` →
 * `10.0.0.0/8`); a bare address gets /32 or /128. Null when it is neither.
 */
export function normalizeEntry(raw: string): string | null {
  const s = raw.trim();
  // No zone id (`fe80::1%eth0`): it names a link on one machine, never a network a client comes from.
  const m = /^([^/\s%]+)(?:\/(\d{1,3}))?$/.exec(s);
  if (!m) return null;
  const addr = unmap(m[1]!);
  const family = isIP(addr);
  if (family === 0) return null;
  const bits = family === 4 ? 32 : 128;
  let prefix = m[2] === undefined ? bits : Number(m[2]);
  // A mapped address (`::ffff:1.2.3.4/120`) has an IPv6 prefix: 96 bits of it are the mapping. One shorter than that
  // would be a range far outside IPv4, so it is refused rather than read as an IPv4 prefix.
  if (addr !== m[1] && m[2] !== undefined) {
    if (prefix < 96 || prefix > 128) return null;
    prefix -= 96;
  }
  if (prefix > bits) return null;
  const all = (1n << BigInt(bits)) - 1n;
  const mask = prefix === 0 ? 0n : (all << BigInt(bits - prefix)) & all;
  const net = (family === 4 ? v4ToBig(addr) : v6ToBig(addr)) & mask;
  return `${family === 4 ? bigToV4(net) : bigToV6(net)}/${prefix}`;
}

/** Matchers of lists checked lately, by the list: a team is checked on every request, its list seldom changes. */
const matchers = new Map<string, BlockList>();
const MAX_MATCHERS = 1000;

function matcher(list: readonly string[]): BlockList {
  const key = list.join(",");
  const hit = matchers.get(key);
  if (hit) return hit;
  const bl = new BlockList();
  for (const e of list) {
    const n = normalizeEntry(e);
    if (!n) continue;
    const [net, prefix] = n.split("/") as [string, string];
    bl.addSubnet(net, Number(prefix), isIP(net) === 4 ? "ipv4" : "ipv6");
  }
  if (matchers.size >= MAX_MATCHERS) matchers.delete(matchers.keys().next().value as string);
  matchers.set(key, bl);
  return bl;
}

/**
 * Whether `ip` may use a team with this allowlist: always with an empty list; otherwise only a known address inside
 * one of the entries (stored entries are normalized; an unreadable one is skipped).
 */
export function ipAllowed(list: readonly string[], ip: string | undefined): boolean {
  if (list.length === 0) return true;
  if (!ip) return false;
  // A link-local client address may carry its zone id (`fe80::1%eth0`); the address is what is matched.
  const addr = unmap(ip.trim().replace(/%.*$/, ""));
  const family = isIP(addr);
  if (family === 0) return false;
  return matcher(list).check(addr, family === 4 ? "ipv4" : "ipv6");
}
