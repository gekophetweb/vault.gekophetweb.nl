import { expect } from "vitest";
import { createApiClient, type Tokens } from "@vault/api-client";
import { deriveLoginKeys, openAccountKey, type ItemPayload } from "@vault/core";
import { MemoryStorage, VaultAccount, compareAccountKey, followKeyChange, type CheckSession, type Vault } from "../../../../packages/vault-client/src/index.js";
import { FAST, PASSWORD, loginBody, registerAndVerify, type Setup } from "./auth.js";

// The real client (VaultAccount and the api client) against the real server app (security audit 2026-12-31, sixteenth round).
type Db = { sql: { unsafe: (q: string) => Promise<unknown> } };
type SignedIn = Awaited<ReturnType<ReturnType<typeof createApiClient>["login"]>>;
type Rec = { salt: string; wrappedAccountKey: string; accountKeyVersion: number; keyIds?: string[]; keys: { publicKey: string; privateKeyEnc: string } | null };
const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

export type Net = {
  offline: boolean;
  /** Called for each request: what it returns runs before the answer is handed over. */
  on: null | ((method: string, path: string) => void | (() => unknown));
};

/** A device of a user: its own session, storage and account record, as the apps keep them. */
export class Device {
  storage = new MemoryStorage();
  tokens: Tokens | null = null;
  rec: Rec | null = null;
  account!: VaultAccount;
  net: Net = { offline: false, on: null };
  userId = "";
  authKey = "";
  key!: Uint8Array;
  constructor(readonly s: Setup, readonly email: string) {}
  api = createApiClient({
    baseUrl: "http://x",
    getTokens: () => this.tokens,
    setTokens: (t) => void (this.tokens = t),
    onLoggedOut: () => void (this.tokens = null),
    fetch: (async (u: string, i: RequestInit) => {
      if (this.net.offline) throw new TypeError("offline");
      const path = String(u).replace("http://x", "");
      const what = this.net.on?.(i.method ?? "GET", path);
      const res = await this.s.app.request(path, i);
      if (typeof what === "function") await what();
      return res;
    }) as never,
  });
  async signIn(password = PASSWORD) {
    this.net.offline = false;
    this.account?.close();
    await this.account?.written();
    const pre = await this.api.prelogin({ email: this.email });
    const { authKey, wrapKey } = await deriveLoginKeys(password, pre.salt, pre.kdf);
    const res = await this.s.post("/api/auth/login", loginBody(authKey, this.email));
    expect(res.status).toBe(200);
    const b = (await res.json()) as SignedIn;
    this.tokens = { accessToken: b.accessToken, refreshToken: b.refreshToken };
    const accountKey = await openAccountKey(wrapKey, b.wrappedAccountKey);
    const { change, keyIds } = await compareAccountKey({ cached: this.rec, accountKeyVersion: b.accountKeyVersion ?? 1, accountKey });
    const old = this.rec ? (await deriveLoginKeys(password, this.rec.salt, FAST)).wrapKey : undefined;
    const moved = await followKeyChange({ storage: this.storage, userId: b.userId, cached: this.rec, change, wrapKeys: [wrapKey, old], accountKey, keyIds });
    this.rec = { salt: b.salt, wrappedAccountKey: b.wrappedAccountKey, accountKeyVersion: b.accountKeyVersion ?? 1, keyIds: moved?.keyIds ?? keyIds, keys: b.keys };
    this.userId = b.userId;
    this.authKey = authKey;
    this.key = accountKey;
    await this.open();
    return this;
  }
  /** Opens the account from what is stored (a restart of the app). */
  async open() {
    this.account = await VaultAccount.open({
      signedRosters: true, rotateSignKey: true, api: this.api, storage: this.storage, userId: this.userId, accountKey: this.key.slice(),
      accountKeyVersion: this.rec!.accountKeyVersion, userKeys: this.rec!.keys as never, now: () => new Date(this.s.now.t),
    });
    this.rec!.keys = (this.account.userKeysDto() as never) ?? this.rec!.keys;
  }
  async restart() {
    this.account.close();
    await this.account.written();
    await this.account.personal.idle();
    await this.open();
  }
  sync = async (n = 3) => { for (; n > 0; n--) await this.account.sync(); };
  vault(space: string): Vault | null {
    return space === "personal" ? this.account.personal : (this.account.team(space)?.vault ?? null);
  }
  /** Every password a user of this device can find: items, trash and histories of every open space. */
  passwords(): Set<string> {
    const out = new Set<string>();
    const add = (p: ItemPayload) => { for (const x of [p.password, ...p.passwordHistory.map((h) => h.password)]) if (x) out.add(x); };
    for (const v of [this.account.personal, ...this.account.teams().map((t) => t.vault)]) for (const i of v.items()) add(i.payload);
    return out;
  }
}

export async function person(s: Setup, email: string): Promise<Device> {
  await registerAndVerify(s, email);
  return new Device(s, email).signIn();
}

/** `member` gets into `teamId` of `admin`, with the safety number checked on both sides. */
export async function join(admin: Device, member: Device, teamId: string) {
  // One that was cut off halfway goes on where it stopped.
  await admin.account.invite(teamId, member.email).catch(() => undefined);
  const invite = (await member.account.invites()).find((i) => i.teamId === teamId);
  if (invite) await member.account.acceptInvite(invite.id);
  await member.account.sync();
  const c = await admin.account.confirm(teamId, member.userId);
  const m = await member.account.checkWithAdmin(teamId);
  expect(await m.submit(readOut(m, c))).toBe(true);
  expect(await c.submit(readOut(c, m))).toBe(true);
  await c.commit();
  for (let n = 0; n < 2; n++) { await admin.account.sync(); await member.account.sync(); }
}

const TABLES = ["users", "user_keys", "items", "folders", "teams", "team_members", "team_invites", "team_key_links", "team_rosters", "space_moves", "purged_items", "space_list_history"];
/** A nightly backup of the vault, and the restore of docs/deploy.md: every user and team gets a new sync epoch. */
export const backup = (db: Db) =>
  db.sql.unsafe(`set client_min_messages = warning; drop schema if exists bak cascade; create schema bak; ${TABLES.map((t) => `create table bak.${t} as table public.${t};`).join(" ")}`);
export const restore = (db: Db) =>
  db.sql.unsafe(`begin; set local session_replication_role = replica; ${TABLES.map((t) => `delete from public.${t}; insert into public.${t} select * from bak.${t};`).join(" ")}
    update users set sync_epoch = gen_random_uuid()::text; update teams set sync_epoch = gen_random_uuid()::text; commit; drop schema bak cascade;`);

/** Another device of `of`, confirmed when it asks for that. */
export async function another(of: Device): Promise<Device> {
  const d = await new Device(of.s, of.email).signIn();
  await d.sync(1);
  if (d.account.deviceUnvouched()) await d.account.vouchThisDevice();
  await d.sync(2);
  await of.sync(1);
  return d;
}
