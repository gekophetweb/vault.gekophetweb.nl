import { BlockList, isIP } from "node:net";
import { lookup } from "node:dns/promises";

/** At most one host name lookup in this long, however many untrusted peers show up. */
const LOOKUP_EVERY_MS = 5_000;

type Options = {
  /** Host name -> addresses (tests); defaults to the system resolver (Docker's DNS for `cloudflared`). */
  resolve?: (host: string) => Promise<string[]>;
  clock?: () => number;
  /** Production: with no entries nobody is trusted, instead of everybody. */
  required?: boolean;
};

const systemResolve = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address);

/** "::ffff:172.18.0.3" (an IPv4 peer on a dual-stack socket) -> "172.18.0.3". */
function plain(ip: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return m ? m[1]! : ip;
}

/** Address and CIDR entries as a BlockList; host names are kept apart and resolved. */
function staticList(entries: string[]): { list: BlockList; hosts: string[] } {
  const list = new BlockList();
  const hosts: string[] = [];
  for (const e of entries) {
    const [addr, prefix] = e.split("/") as [string, string | undefined];
    const family = isIP(addr);
    if (family === 0) hosts.push(e);
    else if (prefix === undefined) list.addAddress(addr, family === 4 ? "ipv4" : "ipv6");
    else list.addSubnet(addr, Number(prefix), family === 4 ? "ipv4" : "ipv6");
  }
  return { list, hosts };
}

/**
 * Which socket peers may say who the client is (TRUSTED_PROXIES: the cloudflared container). Synchronous, as
 * clientIp is: host names are resolved in the background, at start and again (throttled) when a peer is not known,
 * so a cloudflared that restarted with a new address is trusted again from its next request on.
 */
export class ProxyTrust {
  private readonly list: BlockList;
  private readonly hosts: string[];
  private resolved = new Set<string>();
  private lastLookup = -Infinity;
  private pending: Promise<void> = Promise.resolve();
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly clock: () => number;
  private readonly required: boolean;

  constructor(entries: string[], opts: Options = {}) {
    ({ list: this.list, hosts: this.hosts } = staticList(entries));
    this.resolve = opts.resolve ?? systemResolve;
    this.clock = opts.clock ?? Date.now;
    this.required = opts.required ?? false;
    this.lookUp();
  }

  /** Whether only trusted peers may send cf-connecting-ip: always in production, elsewhere once a proxy is configured. */
  get enforced(): boolean {
    return this.required || this.configured;
  }

  /** Whether TRUSTED_PROXIES names anyone. */
  get configured(): boolean {
    return this.hosts.length > 0 || this.list.rules.length > 0;
  }

  trusts(peer: string | undefined): boolean {
    if (!peer) return false;
    const ip = plain(peer);
    const family = isIP(ip);
    if (family === 0) return false;
    if (this.list.check(ip, family === 4 ? "ipv4" : "ipv6") || this.resolved.has(ip)) return true;
    this.lookUp();
    return false;
  }

  /** Settles when the lookup under way (if any) is done (tests). */
  ready(): Promise<void> {
    return this.pending;
  }

  private lookUp(): void {
    if (this.hosts.length === 0) return;
    const now = this.clock();
    if (now - this.lastLookup < LOOKUP_EVERY_MS) return;
    this.lastLookup = now;
    this.pending = Promise.all(this.hosts.map((h) => this.resolve(h).catch(() => [] as string[]))).then((all) => {
      this.resolved = new Set(all.flat().map(plain));
    });
  }
}

/** A TRUSTED_PROXIES entry: an IP address, a CIDR, or a host name. */
export function validProxyEntry(e: string): boolean {
  const [addr, prefix, extra] = e.split("/");
  if (extra !== undefined || addr === undefined) return false;
  const family = isIP(addr);
  if (family === 0) return prefix === undefined && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(e);
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}
