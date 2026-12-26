import { describe, expect, it } from "vitest";
import { createApiClient, type Tokens } from "@vault/api-client";
import { deriveLoginKeys, newItemPayload, openAccountKey } from "@vault/core";
import { MemoryStorage, VaultAccount, compareAccountKey, followKeyChange, rotateAccountKey, unsyncedCount, type CheckSession } from "../../../packages/vault-client/src/index.js";
import { EMAIL, FAST, PASSWORD, loginBody, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";

// Security review 2026-12-26, eleventh round, findings 1 and 2, with the real client against the real server app: junk saved over
// items by someone with only a session is put right by any device that still has them.
const { db } = withTestDb();
const x = (n: number) => "A".repeat(n);
const JUNK = `v1.${x(16)}.${x(40)}`;
const live = (v: VaultAccount) => v.personal.items().filter((i) => i.deletedAt === null).map((i) => i.payload.name).sort();
const trash = (v: VaultAccount) => v.personal.items().filter((i) => i.deletedAt !== null).map((i) => i.payload.name).sort();

type SignedIn = Awaited<ReturnType<ReturnType<typeof createApiClient>["login"]>>;
type Rec = { salt: string; wrappedAccountKey: string; accountKeyVersion: number; keyIds?: string[]; keys: { publicKey: string; privateKeyEnc: string } | null };

/** A device: its own session, storage and account record. */
class Device {
  storage = new MemoryStorage();
  tokens: Tokens | null = null;
  rec: Rec | null = null;
  account!: VaultAccount;
  constructor(private s: Setup) {}
  api = createApiClient({
    baseUrl: "http://x",
    getTokens: () => this.tokens,
    setTokens: (t) => void (this.tokens = t),
    onLoggedOut: () => void (this.tokens = null),
    fetch: ((u: string, i: RequestInit) => this.s.app.request(String(u).replace("http://x", ""), i)) as never,
  });
  /** As the apps do it: derive, log in, follow a key change, open. */
  async signIn(password = PASSWORD) {
    const pre = await this.api.prelogin({ email: EMAIL.toLowerCase() });
    const { authKey, wrapKey } = await deriveLoginKeys(password, pre.salt, pre.kdf);
    const res = await this.s.post("/api/auth/login", loginBody(authKey));
    expect(res.status).toBe(200);
    const b = (await res.json()) as SignedIn;
    this.tokens = { accessToken: b.accessToken, refreshToken: b.refreshToken };
    const accountKey = await openAccountKey(wrapKey, b.wrappedAccountKey);
    const { change, keyIds } = await compareAccountKey({ cached: this.rec, accountKeyVersion: b.accountKeyVersion ?? 1, accountKey });
    const old = this.rec ? (await deriveLoginKeys(password, this.rec.salt, FAST)).wrapKey : undefined;
    const moved = await followKeyChange({ storage: this.storage, userId: b.userId, cached: this.rec, change, wrapKeys: [wrapKey, old], accountKey, keyIds });
    this.rec = { salt: b.salt, wrappedAccountKey: b.wrappedAccountKey, accountKeyVersion: b.accountKeyVersion ?? 1, keyIds: moved?.keyIds ?? keyIds, keys: b.keys };
    this.account = await VaultAccount.open({
      signedRosters: true, rotateSignKey: true, api: this.api, storage: this.storage, userId: b.userId, accountKey,
      accountKeyVersion: this.rec.accountKeyVersion, userKeys: b.keys, now: () => new Date(this.s.now.t),
    });
    this.userId = b.userId;
    this.authKey = authKey;
    this.key = accountKey;
    return this;
  }
  userId = "";
  authKey = "";
  key!: Uint8Array;
  sync = async (n = 3) => { for (; n > 0; n--) await this.account.sync(); };
  rotate = () =>
    rotateAccountKey({
      api: this.api, userId: this.userId, email: EMAIL.toLowerCase(), accountKey: this.key, accountKeyVersion: this.rec!.accountKeyVersion, askAgainMs: 0,
      password: PASSWORD, kdf: FAST, currentAuthKey: this.authKey, userKeys: this.account.userKeysDto()!, held: () => this.account.heldForRotation(),
      rotateSignKey: true, handovers: (a, b) => this.account.handoverLists(a, b), recordFormerSignKey: (k) => this.account.addFormerSignKey(k),
    });
}

async function world() {
  const s = setup(db);
  await registerAndVerify(s);
  const laptop = await new Device(s).signIn();
  for (const name of ["Bank", "Mail"]) await laptop.account.personal.saveItem(null, newItemPayload({ name }), null);
  await laptop.sync();
  /** Only a session: raw requests, no key, no password. */
  const thief = await new Device(s).signIn();
  const steal = async (alsoTrash: boolean) => {
    for (const i of (await thief.api.sync()).items.filter((i) => i.deletedAt === null)) {
      await thief.api.putItem(i.id, { folderId: null, wrappedItemKey: JUNK, payloadEnc: JUNK, baseRevision: i.revision, accountKeyVersion: 1 });
      if (alsoTrash) await thief.api.deleteItem(i.id);
    }
  };
  return { s, laptop, steal };
}

const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

async function person(s: Setup, email: string) {
  const reg = await registerAndVerify(s, email);
  const open = async (storage = new MemoryStorage()) => {
    const b = (await (await s.post("/api/auth/login", loginBody(reg.authKey, email))).json()) as SignedIn;
    let tokens: Tokens | null = { accessToken: b.accessToken, refreshToken: b.refreshToken };
    const api = createApiClient({
      baseUrl: "http://x", getTokens: () => tokens, setTokens: (t) => void (tokens = t), onLoggedOut: () => void (tokens = null),
      fetch: ((u: string, i: RequestInit) => s.app.request(String(u).replace("http://x", ""), i)) as never,
    });
    const account = await VaultAccount.open({
      signedRosters: true, rotateSignKey: true, api, storage, userId: b.userId, accountKey: reg.acct.secrets.accountKey.slice(), accountKeyVersion: 1, userKeys: b.keys, now: () => new Date(s.now.t),
    });
    return { api, account, userId: b.userId as string, storage, email };
  };
  return { open, ...(await open()) };
}

async function teamWorld() {
  const s = setup(db);
  const admin = await person(s, "admin@example.com");
  const mallory = await person(s, "mallory@example.com");
  const teamId = await admin.account.createTeam("Ops");
  await admin.account.sync();
  await admin.account.invite(teamId, mallory.email);
  await mallory.account.acceptInvite((await mallory.account.invites())[0]!.id);
  await mallory.account.sync();
  const c = await admin.account.confirm(teamId, mallory.userId);
  const m = await mallory.account.checkWithAdmin(teamId);
  expect(await m.submit(readOut(m, c))).toBe(true);
  expect(await c.submit(readOut(c, m))).toBe(true);
  await c.commit();
  const vault = (p: { account: VaultAccount }) => p.account.team(teamId)!.vault!;
  for (const name of ["Router", "Bank"]) await vault(admin).saveItem(null, newItemPayload({ name, password: "pw-" + name, notes: "n".repeat(200) }), null);
  for (let n = 0; n < 2; n++) { await admin.account.sync(); await mallory.account.sync(); }
  const junk = async (count: number, junkEnc = JUNK) => {
    for (const i of (await mallory.api.teamSync(teamId)).items.slice(0, count)) {
      await mallory.api.putItem(i.id, { teamId, keyVersion: 1, folderId: null, wrappedItemKey: JUNK, payloadEnc: junkEnc, baseRevision: i.revision } as never);
    }
  };
  return { s, admin, mallory, teamId, vault, junk };
}

describe("My vault", () => {
  it("junk, then the trash: nothing is lost after a sign-out, and the vault can be re-encrypted", async () => {
    const { s, laptop, steal } = await world();
    await steal(true);
    await laptop.sync();
    expect(await unsyncedCount(laptop.storage, laptop.userId, laptop.account)).toBe(0);
    const fresh = await new Device(s).signIn();
    await fresh.sync();
    expect([live(fresh.account), trash(fresh.account), fresh.account.personal.unsupported().length]).toEqual([[], ["Bank", "Mail"], 0]);
    await laptop.rotate();
  });

  for (const online of [true, false]) {
    for (const alsoTrash of [true, false]) {
      it(`re-encrypted on a new browser (laptop ${online ? "online" : "off"} meanwhile, ${alsoTrash ? "junk + trash" : "junk"}): the laptop keeps its copies`, async () => {
        const { s, laptop, steal } = await world();
        await steal(alsoTrash);
        if (online) await laptop.sync();
        const browser = await new Device(s).signIn();
        await browser.sync();
        await browser.rotate();
        await laptop.signIn();
        await laptop.sync();
        const names = [...live(laptop.account), ...trash(laptop.account)].sort();
        expect(names).toEqual(["Bank", "Mail"]);
        // Off, they are from before the key change: the user decides, and a save puts them back.
        expect(laptop.account.personal.rejected()).toHaveLength(online ? 0 : 2);
        for (const { id } of laptop.account.personal.rejected()) {
          const item = laptop.account.personal.items().find((i) => i.id === id)!;
          await laptop.account.personal.saveItem(id, item.payload, null);
        }
        await laptop.sync();
        const again = await new Device(s).signIn();
        await again.sync();
        const back = [...live(again.account), ...trash(again.account)].map((n) => n.replace(/ \(conflict .*/, ""));
        expect(back.sort()).toEqual(["Bank", "Mail"]);
      });
    }
  }
});

describe("an extra personal vault", () => {
  const extra = async () => {
    const s = setup(db);
    await registerAndVerify(s);
    const laptop = await new Device(s).signIn();
    const vid = await laptop.account.createVault("Private");
    await laptop.sync();
    const team = (d: Device) => d.account.teams().find((t) => t.id === vid)!;
    const names = (d: Device) => team(d)?.vault?.items().map((i) => i.payload.name).sort();
    for (const name of ["Safe", "Keys"]) await team(laptop).vault!.saveItem(null, newItemPayload({ name }), null);
    await laptop.sync();
    const thief = await new Device(s).signIn();
    const junk = async () => {
      for (const i of (await thief.api.teamSync(vid)).items) await thief.api.putItem(i.id, { teamId: vid, keyVersion: 1, folderId: null, wrappedItemKey: JUNK, payloadEnc: JUNK, baseRevision: i.revision });
    };
    return { s, laptop, team, names, junk };
  };

  it.each([true, false])("junk is put right, and a re-encrypt on another device loses nothing (laptop online meanwhile: %s)", async (online) => {
    const { s, laptop, team, names, junk } = await extra();
    await junk();
    if (online) await laptop.sync();
    const browser = await new Device(s).signIn();
    await browser.sync();
    if (browser.account.deviceUnvouched()) await browser.account.vouchThisDevice();
    await browser.sync();
    expect(names(browser)).toEqual(online ? ["Keys", "Safe"] : []);
    await browser.rotate();
    await browser.signIn();
    await browser.sync(4);
    expect(team(browser).keyVersion).toBe(2);
    await laptop.signIn();
    await laptop.sync(4);
    expect(names(laptop)).toEqual(["Keys", "Safe"]);
    // Off, its copies are from before the key change: the user decides, and a save puts them back.
    const v = team(laptop).vault!;
    expect(v.status().rejected).toBe(online ? 0 : 2);
    for (const { id } of v.rejected()) await v.saveItem(id, v.items().find((i) => i.id === id)!.payload, null);
    await laptop.sync();
    await browser.sync();
    expect(names(browser)).toEqual(["Keys", "Safe"]);
  });

  it("junk that comes in with the re-encrypt itself doesn't keep the vault on its old key", async () => {
    const { laptop, team, names, junk } = await extra();
    await junk();
    await laptop.rotate();
    await laptop.signIn();
    await laptop.sync(5);
    expect(team(laptop).keyVersion).toBe(2);
    expect(team(laptop).vault!.status()).toMatchObject({ pending: 0, rejected: 0 });
    expect(names(laptop)).toEqual(["Keys", "Safe"]);
  });
});

describe("a team", () => {
  it.each([1, 2])("a member who saves short junk over %i of its items can still be removed completely, and nothing is lost", async (n) => {
    const w = await teamWorld();
    await w.junk(n);
    await w.admin.account.remove(w.teamId, w.mallory.userId);
    const { members } = await w.admin.api.listMembers(w.teamId);
    expect(members.map((m) => m.email)).toEqual(["admin@example.com"]);
    expect(w.admin.account.team(w.teamId)!.keyVersion).toBe(2);
    await w.admin.account.sync();
    const raw = (await w.admin.api.teamSync(w.teamId)).items;
    expect(raw.some((i) => i.payloadEnc === JUNK)).toBe(false);
    expect(w.vault(w.admin).items().map((i) => i.payload.name).sort()).toEqual(["Bank", "Router"]);
  });

  it("the team's sync names the key version its rows are under; My vault's doesn't", async () => {
    const w = await teamWorld();
    expect((await w.admin.api.teamSync(w.teamId)).keyVersion).toBe(1);
    expect((await w.admin.api.sync()).keyVersion).toBeUndefined();
  });
});
