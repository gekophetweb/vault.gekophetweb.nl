import { Resolver } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/** Most entries one team's allowlist may hold. */
export const MAX_IP_ENTRIES = 100;

/** `::ffff:1.2.3.4` (an IPv4 client on a dual-stack socket; also written `::ffff:102:304`) as plain IPv4. */
function unmap(ip: string): string {
  if (isIP(ip) !== 6 || ip.includes("%")) return ip;
  const n = v6ToBig(ip);
  return n >> 32n === 0xffffn ? bigToV4(n & 0xffffffffn) : ip;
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
 * One address or range as stored: an address or a CIDR range, trimmed, with its host bits zeroed (`10.1.2.3/8` →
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

/** Most host names one team's allowlist may hold: each one is a DNS lookup while a request waits. */
export const MAX_HOST_ENTRIES = 10;
/**
 * Most addresses a host name may have (per family); one with more counts as having none. Whoever owns a domain can give a
 * name thousands, and reading those of many names at once stalled the server (security audit 2026-12-27, twelfth round).
 */
export const MAX_HOST_ADDRESSES = 64;
/** Longest comment behind an entry. */
export const MAX_COMMENT = 60;

export type Entry = {
  /** What is matched: a normalized range, or a host name in lower case. */
  value: string;
  host: boolean;
  comment: string;
  /** The entry as stored and shown: the value, and `# comment` when there is one. */
  text: string;
};

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A full host name (`remote.example.com`) in lower case, or null. A name without a dot is refused: it would be looked
 * up as another container or machine near the server. So is one whose last part has no letter (`1.2.3.999`).
 */
function normalizeHost(raw: string): string | null {
  const host = raw.toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  return /[a-z]/.test(labels.at(-1)!) ? host : null;
}

/** One line of an allowlist: an address, range or host name, with an optional `# comment`. Null when it is none. */
export function parseEntry(raw: string): Entry | null {
  const at = raw.indexOf("#");
  const head = (at < 0 ? raw : raw.slice(0, at)).trim();
  const net = normalizeEntry(head);
  const value = net ?? normalizeHost(head);
  if (!value) return null;
  // One line, nothing invisible: a line break would show as another entry in the settings.
  const comment = at < 0 ? "" : raw.slice(at + 1).replace(/[\p{C}\p{Z}]+/gu, " ").trim();
  return { value, host: net === null, comment, text: comment ? `${value} # ${comment}` : value };
}

type Family = 4 | 6;
type Resolve = (host: string, family: Family) => Promise<string[]>;
type Known = {
  addrs: ReadonlySet<string>;
  /** When DNS last gave an answer (also "no such name"). */
  answered: number;
  /** When to ask again. */
  next: number;
};

const LOOKUP_TTL_MS = 60_000;
/** After a failed lookup: not again on every request. */
const RETRY_MS = 10_000;
/** How long the last addresses stay good while DNS gives no answer. */
const OUTAGE_GRACE_MS = 3_600_000;
const LOOKUP_TIMEOUT_MS = 2_000;
const MAX_KNOWN = 2_000;
const NONE: ReadonlySet<string> = new Set();

const systemResolve: Resolve = (host, family) => {
  const r = new Resolver({ timeout: 1_500, tries: 1 });
  return family === 4 ? r.resolve4(host) : r.resolve6(host);
};

/** The addresses allowlist host names point to, remembered for a minute. A name without an answer matches nobody. */
export class HostLookup {
  resolve: Resolve;
  private readonly clock: () => number;
  private readonly timeoutMs: number;
  private readonly known = new Map<string, Known>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(opts: { resolve?: Resolve; clock?: () => number; timeoutMs?: number } = {}) {
    this.resolve = opts.resolve ?? systemResolve;
    this.clock = opts.clock ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  }

  /** Forgets everything looked up (tests). */
  clear(): void {
    this.known.clear();
    this.pending.clear();
  }

  /** `host`'s addresses, as normalizeEntry writes them. */
  async addresses(host: string, family: Family): Promise<ReadonlySet<string>> {
    return (await this.all([host], family))[0]!;
  }

  /**
   * The addresses of each of `hosts`, waiting once for all that have to be asked: never inside a transaction (NeedsLookup).
   * `again`: ask even if a moment ago there were none.
   */
  async all(hosts: readonly string[], family: Family, again = false): Promise<ReadonlySet<string>[]> {
    await Promise.all(hosts.map((h) => this.ask(`${family} ${h}`, h, family, again)));
    return this.now(hosts, family);
  }

  /** What is known of each of `hosts`, without asking. */
  now(hosts: readonly string[], family: Family): ReadonlySet<string>[] {
    return hosts.map((h) => this.current(`${family} ${h}`));
  }

  /** True when one of `hosts` has to be asked for before what is known of them counts. */
  due(hosts: readonly string[], family: Family): boolean {
    return hosts.some((h) => {
      const k = this.known.get(`${family} ${h}`);
      return !k || this.clock() >= k.next;
    });
  }

  /** The lookup running for `key`, started when one is due; null when what is known still counts. */
  private ask(key: string, host: string, family: Family, again: boolean): Promise<void> | null {
    const k = this.known.get(key);
    if (k && this.clock() < k.next && !(again && k.addrs.size === 0)) return null;
    let p = this.pending.get(key);
    if (!p) {
      p = this.lookUp(key, host, family).finally(() => {
        if (this.pending.get(key) === p) this.pending.delete(key);
      });
      this.pending.set(key, p);
    }
    return p;
  }

  /** Makes room for one more: a name without addresses goes before one that lets somebody in. */
  private evict(): void {
    let oldest: string | undefined;
    for (const [key, k] of this.known) {
      if (k.addrs.size === 0) return void this.known.delete(key);
      oldest ??= key;
    }
    if (oldest !== undefined) this.known.delete(oldest);
  }

  /**
   * Forgets names nobody asked for since their addresses stopped counting. The oldest lookup comes first: each one puts
   * its name at the end.
   */
  private forget(now: number): void {
    for (const [key, k] of this.known) {
      if (now - k.next < OUTAGE_GRACE_MS) return;
      this.known.delete(key);
    }
  }

  private current(key: string): ReadonlySet<string> {
    const k = this.known.get(key);
    return k && this.clock() - k.answered < OUTAGE_GRACE_MS ? k.addrs : NONE;
  }

  /** Never rejects. */
  private async lookUp(key: string, host: string, family: Family): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    let found: string[] | null;
    try {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("dns timeout")), this.timeoutMs);
      });
      found = await Promise.race([this.resolve(host, family), late]);
      if (found.length > MAX_HOST_ADDRESSES) found = [];
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      // DNS says the name, or an address of this family, doesn't exist. Anything else is no answer.
      found = code === "ENOTFOUND" || code === "ENODATA" ? [] : null;
    } finally {
      clearTimeout(timer);
    }
    const now = this.clock();
    const old = this.known.get(key);
    this.known.delete(key);
    this.forget(now);
    if (this.known.size >= MAX_KNOWN) this.evict();
    this.known.set(
      key,
      found
        ? { addrs: new Set(found.map(normalizeEntry).filter((a) => a !== null)), answered: now, next: now + LOOKUP_TTL_MS }
        : { addrs: old?.addrs ?? NONE, answered: old?.answered ?? -Infinity, next: now + RETRY_MS },
    );
  }
}

/** The server's one lookup, shared by every team. */
export const hostLookup = new HostLookup();

/** The ranges and host names of lists checked lately: a team is checked on every request, its list seldom changes. */
/**
 * One BlockList per family: Node's reads an IPv4 address as `::ffff:a.b.c.d` against IPv6 ranges, so in a shared one
 * `::/0` (all IPv6) let every IPv4 address in too (security review 2026-12-23).
 */
type Matcher = { v4: BlockList; v6: BlockList; hosts: string[] };
const matchers = new Map<string, Matcher>();
const MAX_MATCHERS = 1000;

function matcher(list: readonly string[]): Matcher {
  // JSON, not a joined string: a comment may hold any separator, and two lists must never share a matcher.
  const key = JSON.stringify(list);
  const hit = matchers.get(key);
  if (hit) return hit;
  const m: Matcher = { v4: new BlockList(), v6: new BlockList(), hosts: [] };
  for (const raw of list) {
    const e = parseEntry(raw);
    if (!e) continue;
    if (e.host) {
      m.hosts.push(e.value);
      continue;
    }
    const [net, prefix] = e.value.split("/") as [string, string];
    if (isIP(net) === 4) m.v4.addSubnet(net, Number(prefix), "ipv4");
    else m.v6.addSubnet(net, Number(prefix), "ipv6");
  }
  if (matchers.size >= MAX_MATCHERS) matchers.delete(matchers.keys().next().value as string);
  matchers.set(key, m);
  return m;
}

/** Host names DNS has to be asked for before an allowlist can be judged. */
export type Lookup = { hosts: readonly string[]; family: Family };

/** Thrown inside a transaction (teamAccess) that needs `lookup` first: see db/transactions.ts. */
export class NeedsLookup extends Error {
  constructor(readonly lookup: Lookup) {
    super("needs_lookup");
    this.name = "NeedsLookup";
  }
}

/** Asks for the names; never rejects. */
export const lookUp = async (n: NeedsLookup): Promise<void> => void (await hostLookup.all(n.lookup.hosts, n.lookup.family));

/** Transactions that go by what is known now: they were started again after a lookup. */
const settled = new WeakSet<object>();
export const settle = (tx: object): void => void settled.add(tx);
export const isSettled = (tx: object): boolean => settled.has(tx);

/**
 * Whether `ip` may use a team with this allowlist, by what is known now: always with an empty list; otherwise only a
 * known address inside one of the ranges, or one a host name points to (an unreadable entry is skipped). `due`: the names to
 * look up first, when no range matches and one of them was never asked for or too long ago.
 */
export function ipCheck(list: readonly string[], ip: string | undefined): { allowed: boolean; due: Lookup | null } {
  const is = (allowed: boolean, due: Lookup | null = null) => ({ allowed, due });
  if (list.length === 0) return is(true);
  if (!ip) return is(false);
  // A link-local client address may carry its zone id (`fe80::1%eth0`); the address is what is matched.
  const addr = unmap(ip.trim().replace(/%.*$/, ""));
  const family = isIP(addr);
  if (family !== 4 && family !== 6) return is(false);
  const m = matcher(list);
  if (family === 4 ? m.v4.check(addr, "ipv4") : m.v6.check(addr, "ipv6")) return is(true);
  const self = normalizeEntry(addr);
  if (!self || m.hosts.length === 0) return is(false);
  return is(
    hostLookup.now(m.hosts, family).some((a) => a.has(self)),
    hostLookup.due(m.hosts, family) ? { hosts: m.hosts, family } : null,
  );
}

/** `ipCheck` once its names were looked up, when that is due. Never inside a transaction. */
export async function ipAllowed(list: readonly string[], ip: string | undefined): Promise<boolean> {
  const { allowed, due } = ipCheck(list, ip);
  if (!due) return allowed;
  await hostLookup.all(due.hosts, due.family);
  return ipCheck(list, ip).allowed;
}
