import { describe, expect, it } from "vitest";
import {
  createUserKeys,
  fromB64url,
  decryptSpaceList,
  decryptTeamItem,
  encryptTeamRoster,
  generateKey,
  newItemPayload,
  openTeamKey,
  openUserKeys,
  sealTeamKey,
  createTeamKey,
  wrapTeamKeyLink,
  type KdfParams,
} from "@vault/core";
import { ApiError, type TeamDto } from "@vault/api-client";
import {
  INVITE_REFUSED,
  MemoryStorage,
  PERSONAL_VAULT_MISSING,
  PERSONAL_VAULT_SHARED,
  SPACE_LIST_MISSING,
  TEAM_KEY_UNTRUSTED,
  VAULT_KEY_CHANGE_NEEDED,
  VaultAccount,
  rotateAccountKey,
  type AccountApi,
  type KeyRotationApi,
} from "../src/index.js";
import { FakeServer } from "./fake-api.js";

/*
 * Extra personal vaults after an account-key change (security review 2026-12-21, finding 1). Someone with the old
 * account key opened every personal vault's key (K1) before: the change must replace it, on nobody's word but the
 * account's own, and no device may take a key that someone who knows K1 made up.
 */

const A = "0190a0a0-0000-7000-8000-0000000000a1";
const M = "0190a0a0-0000-7000-8000-0000000000e5";
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const login = (name: string) => newItemPayload({ name });
const names = (a: VaultAccount, id: string) => a.team(id)!.vault.items().map((i) => i.payload.name).sort();

function open(server: FakeServer, accountKey: Uint8Array, storage = new MemoryStorage()): Promise<VaultAccount> {
  return VaultAccount.open({
    signedRosters: true,
    api: server.client(A),
    storage,
    userId: A,
    accountKey,
    accountKeyVersion: server.user(A).accountKeyVersion,
    userKeys: server.user(A).keys,
  });
}

/** An account with a personal vault holding one item; what the old account key opens; then the account key changed. */
async function changed() {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const oldKey = generateKey();
  const storage = new MemoryStorage();
  const a = await open(server, oldKey, storage);
  const id = await a.createVault("Mine");
  await a.team(id)!.vault.saveItem(null, login("One"), null);
  await a.sync();
  const oldUser = await openUserKeys(oldKey, server.user(A).keys!);
  const k1 = await openTeamKey(oldUser, server.team(id).members.get(A)!.wrappedTeamKey!, { teamId: id, keyVersion: 1 }, A);
  const r = await rotateAccountKey({
    api: server.client(A),
    userId: A,
    email: "a@example.com",
    accountKey: oldKey,
    accountKeyVersion: server.user(A).accountKeyVersion,
    askAgainMs: 0,
    password: "correct horse battery staple",
    kdf: FAST,
    currentAuthKey: "x".repeat(43),
    userKeys: server.user(A).keys!,
    held: () => a.heldForRotation(),
  });
  a.close();
  return { server, id, k1, oldUser, key: r.accountKey, storage };
}

/** The hostile server adds M as a confirmed member and forges the vault's unsigned list with the key it knows. */
async function addStranger(server: FakeServer, id: string, k1: Uint8Array): Promise<void> {
  const { upload } = await createUserKeys(generateKey());
  server.addUser(M, "m@example.com", upload);
  const t = server.team(id);
  t.members.set(M, { ...t.members.get(A)!, role: "member", wrappedTeamKey: "x" });
  t.rosterEnc = await encryptTeamRoster(k1, { teamId: id, keyVersion: 1 }, {
    members: [
      { userId: A, publicKey: server.user(A).keys!.publicKey },
      { userId: M, publicKey: upload.publicKey },
    ],
  });
}

/** The hostile server, knowing K1, offers a key of its own as version 2, linked to K1. */
async function forgeNextKey(server: FakeServer, id: string, k1: Uint8Array): Promise<void> {
  const own = createTeamKey();
  const t = server.team(id);
  const ref = { teamId: id, keyVersion: 2 };
  t.space.keyVersion = 2;
  t.rotationPending = false;
  t.keyLinks.set(2, await wrapTeamKeyLink(own, k1, ref));
  t.members.get(A)!.wrappedTeamKey = await sealTeamKey(own, fromB64url(server.user(A).keys!.publicKey), ref, A);
}

describe("a personal vault after an account-key change", () => {
  it.each(["this device", "a new device"])("gets a new key the old keys don't open, on %s", async (where) => {
    const { server, id, k1, oldUser, key, storage } = await changed();
    const a = await open(server, key, where === "this device" ? storage : new MemoryStorage());
    await a.sync();
    expect(a.team(id)!.lastError).toBeNull();
    expect(server.team(id).space.keyVersion).toBe(2);
    expect(server.team(id).rotationPending).toBe(false);
    await a.team(id)!.vault.saveItem(null, login("After"), null);
    await a.sync();
    const ref = { teamId: id, keyVersion: 2 };
    await expect(openTeamKey(oldUser, server.team(id).members.get(A)!.wrappedTeamKey!, ref, A)).rejects.toThrow();
    for (const row of server.team(id).space.itemRows.values()) {
      await expect(decryptTeamItem(k1, ref, row.id, row.wrappedItemKey, row.payloadEnc)).rejects.toThrow();
    }
    // Every device of the account opens it all under the new key.
    const b = await open(server, key);
    await b.sync();
    expect(names(b, id)).toEqual(["After", "One"]);
    expect(b.team(id)!.keyVersion).toBe(2);
  });

  it("is changed even when the server says no key change is owed", async () => {
    const { server, id, key } = await changed();
    server.team(id).rotationPending = false;
    const a = await open(server, key);
    await a.sync();
    expect(server.team(id).space.keyVersion).toBe(2);
  });

  it("never seals the new key to someone the server lists as a member", async () => {
    const { server, id, k1, key } = await changed();
    await addStranger(server, id, k1);
    const a = await open(server, key);
    await a.sync();
    expect(server.team(id).space.keyVersion).toBe(1);
    expect(server.team(id).members.get(M)!.wrappedTeamKey).toBe("x");
    expect(a.team(id)!.lastError?.code).toBe(PERSONAL_VAULT_SHARED);
  });

  it.each(["this device", "a new device"])("takes no key made up by someone who knows the old one, on %s", async (where) => {
    const { server, id, k1, key, storage } = await changed();
    await forgeNextKey(server, id, k1);
    const a = await open(server, key, where === "this device" ? storage : new MemoryStorage());
    await a.sync();
    const writes = server.team(id).space.writeSpaces.filter((w) => w.call !== "sync" && w.keyVersion === 2);
    expect(writes).toEqual([]);
    expect(a.team(id)?.keyVersion ?? 1).toBe(1);
    // Nothing opens under it: the vault stays closed here (or on the old key), never on the forged one.
    if (a.team(id)) expect(a.team(id)!.lastError?.code).toBe(TEAM_KEY_UNTRUSTED);
  });

  it("is changed on the next sync when the server refused the change after the new key was recorded", async () => {
    const { server, id, key } = await changed();
    const storage = new MemoryStorage();
    const client = server.client(A);
    let fail = true;
    const api = new Proxy(client, {
      get(target, p, self) {
        if (p !== "rotateTeam") return Reflect.get(target, p, self) as unknown;
        return (...args: Parameters<typeof client.rotateTeam>) => {
          if (fail) return Promise.reject(new ApiError("internal", "no", 500));
          return target.rotateTeam(...args);
        };
      },
    });
    const a = await VaultAccount.open({ signedRosters: true, api, storage, userId: A, accountKey: key, accountKeyVersion: server.user(A).accountKeyVersion, userKeys: server.user(A).keys });
    await a.sync();
    expect(a.team(id)!.lastError?.code).toBe("internal");
    expect(names(a, id)).toEqual(["One"]);
    fail = false;
    await a.sync();
    expect(server.team(id).space.keyVersion).toBe(2);
    const b = await open(server, key);
    await b.sync();
    expect(names(b, id)).toEqual(["One"]);
  });

  it("is changed again after a second account-key change", async () => {
    const { server, id, key } = await changed();
    const a = await open(server, key);
    await a.sync();
    const r = await rotateAccountKey({
      api: server.client(A), userId: A, email: "a@example.com", accountKey: key, accountKeyVersion: server.user(A).accountKeyVersion,
      askAgainMs: 0, password: "correct horse battery staple", kdf: FAST, currentAuthKey: "x".repeat(43), userKeys: server.user(A).keys!,
      held: () => a.heldForRotation(),
    });
    a.close();
    const b = await open(server, r.accountKey);
    await b.sync();
    expect(server.team(id).space.keyVersion).toBe(3);
    expect(names(b, id)).toEqual(["One"]);
    expect((await decryptSpaceList(r.accountKey, A, server.user(A).spaceList!.enc)).entries[id]!.kind).toBe("personal");
  });
});

/**
 * Security review 2026-12-22, second round: the server undoes a finished key change on the user's other devices. It puts
 * the vault back on K1 (sealed to the new keypair by the commit), says nothing is owed and refuses another change.
 */
async function undone(how: { existing?: boolean; list?: "served" | "withheld" | "none" } = {}) {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const oldKey = generateKey();
  const first = await open(server, oldKey);
  const id = await first.createVault("Mine");
  await first.team(id)!.vault.saveItem(null, login("One"), null);
  await first.sync();
  const storage = new MemoryStorage();
  if (how.existing) {
    const d = await open(server, oldKey, storage);
    await d.sync();
    d.close();
  }
  const oldUser = await openUserKeys(oldKey, server.user(A).keys!);
  const ref = { teamId: id, keyVersion: 1 };
  const k1 = await openTeamKey(oldUser, server.team(id).members.get(A)!.wrappedTeamKey!, ref, A);
  const r = await rotateAccountKey({
    api: server.client(A), userId: A, email: "a@example.com", accountKey: oldKey, accountKeyVersion: 1,
    askAgainMs: 0, password: "correct horse battery staple", kdf: FAST, currentAuthKey: "x".repeat(43), userKeys: server.user(A).keys!,
    held: () => first.heldForRotation(),
  });
  first.close();
  const t = server.team(id);
  const before = { rows: structuredClone([...t.space.itemRows]), wrapped: t.members.get(A)!.wrappedTeamKey, nameEnc: t.nameEnc, rosterEnc: t.rosterEnc };
  const c = await open(server, r.accountKey);
  await c.sync();
  expect(t.space.keyVersion).toBe(2);
  t.space.keyVersion = 1;
  t.space.itemRows.clear();
  for (const [k, v] of before.rows) t.space.itemRows.set(k, v);
  t.keyLinks.clear();
  t.members.get(A)!.wrappedTeamKey = before.wrapped;
  t.nameEnc = before.nameEnc;
  t.rosterEnc = before.rosterEnc;
  t.rotationPending = false;
  const hostile = { on: true };
  const client = server.client(A);
  const api = new Proxy(client, {
    get(target, p, self) {
      if (p === "rotateTeam") {
        return (...args: Parameters<typeof client.rotateTeam>) =>
          hostile.on ? Promise.reject(new ApiError("internal", "no", 500)) : target.rotateTeam(...args);
      }
      if (p === "sync" && (how.list ?? "served") !== "served") {
        return async (...args: Parameters<typeof client.sync>) => {
          const answer = await target.sync(...args);
          if (!hostile.on) return answer;
          const { spaceList: _list, ...rest } = answer;
          return how.list === "none" ? { ...rest, spaceList: null } : rest;
        };
      }
      return Reflect.get(target, p, self) as unknown;
    },
  });
  const d = await VaultAccount.open({
    signedRosters: true, api, storage, userId: A, accountKey: r.accountKey,
    accountKeyVersion: server.user(A).accountKeyVersion, userKeys: server.user(A).keys,
  });
  await d.sync();
  /** The names of everything the server has that the old key's holder reads. */
  const leaked = async () => {
    const out: string[] = [];
    for (const row of t.space.itemRows.values()) {
      const p = await decryptTeamItem(k1, ref, row.id, row.wrappedItemKey, row.payloadEnc).catch(() => null);
      if (p) out.push(p.name);
    }
    return out.sort();
  };
  return { server, t, id, d, hostile, leaked };
}

describe("a server that puts a personal vault back on its old key after the change", () => {
  it.each([false, true])("gets nothing saved after it: edits wait for the new key (existing device: %s)", async (existing) => {
    const { t, id, d, hostile, leaked } = await undone({ existing });
    const v = d.team(id)!;
    expect(v.lastError).not.toBeNull();
    await v.vault.saveItem(null, login("Secret"), null);
    await d.sync();
    expect(await leaked()).toEqual(["One"]);
    expect(d.team(id)!.vault.status()).toMatchObject({ pending: 1, rejected: 0, lastError: { code: VAULT_KEY_CHANGE_NEEDED } });
    // The key change goes through: the edit goes out under the new key.
    hostile.on = false;
    await d.sync();
    expect(t.space.keyVersion).toBe(2);
    expect(await leaked()).toEqual([]);
    expect(t.space.itemRows.size).toBe(2);
    expect(d.team(id)!.vault.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
    expect(names(d, id)).toEqual(["One", "Secret"]);
  });

  it("gets no item moved into it, and no new name", async () => {
    const { id, d, leaked } = await undone();
    const item = await d.personal.saveItem(null, login("Moved"), null);
    await d.sync();
    await expect(d.moveToTeam(item, id, null)).rejects.toMatchObject({ code: VAULT_KEY_CHANGE_NEEDED });
    await expect(d.rename(id, "New name")).rejects.toMatchObject({ code: VAULT_KEY_CHANGE_NEEDED });
    expect(await leaked()).toEqual(["One"]);
    expect(d.personal.items().map((i) => i.payload.name)).toEqual(["Moved"]);
  });

  it.each(["withheld", "none"] as const)("a device from before the change opens no vault until it has the list from after it (list %s)", async (list) => {
    const { server, id, d, hostile, t } = await undone({ existing: true, list });
    const stored = server.user(A).spaceList!.enc;
    expect(d.team(id)?.vault ?? null).toBeNull();
    expect(d.spaceListError()?.code).toBe(SPACE_LIST_MISSING);
    // Its own list, from before the change, doesn't replace the account's.
    await d.sync();
    expect(server.user(A).spaceList!.enc).toBe(stored);
    hostile.on = false;
    await d.sync();
    await d.sync();
    expect(t.space.keyVersion).toBe(2);
    expect(names(d, id)).toEqual(["One"]);
  });
});

/*
 * Security review 2026-12-22, fourth round: the vault was on K2 when the account key changed, but the server showed the
 * device making the change K1. K2 counted as unknown to the old key's holder then, and was taken back without a word.
 */
describe("a server that hides a personal vault's newest key from the device making the change", () => {
  it.each(["existing", "fresh"] as const)("gets nothing saved after it under that key (%s device changes)", async (changer) => {
    const server = new FakeServer();
    server.addUser(A, "a@example.com");
    const oldKey = generateKey();
    const a = await open(server, oldKey);
    const id = await a.createVault("Mine");
    await a.team(id)!.vault.saveItem(null, login("One"), null);
    await a.sync();
    const t = server.team(id);
    const state = () => ({
      version: t.space.keyVersion,
      rows: structuredClone([...t.space.itemRows]),
      wrapped: t.members.get(A)!.wrappedTeamKey,
      nameEnc: t.nameEnc,
      notesEnc: t.notesEnc,
      rosterEnc: t.rosterEnc,
      links: structuredClone([...t.keyLinks]),
    });
    const show = (s: ReturnType<typeof state>) => {
      t.space.keyVersion = s.version;
      t.space.itemRows.clear();
      for (const [k, v] of s.rows) t.space.itemRows.set(k, v);
      t.members.get(A)!.wrappedTeamKey = s.wrapped;
      t.nameEnc = s.nameEnc;
      t.notesEnc = s.notesEnc;
      t.rosterEnc = s.rosterEnc;
      t.keyLinks.clear();
      for (const [k, v] of s.links) t.keyLinks.set(k, v);
      t.rotationPending = false;
    };
    const onK1 = state();
    t.rotationPending = true;
    await a.sync();
    await a.sync();
    expect(t.space.keyVersion).toBe(2);
    const onK2 = state();
    const ref = { teamId: id, keyVersion: 2 };
    const k2 = await openTeamKey(await openUserKeys(oldKey, server.user(A).keys!), onK2.wrapped!, ref, A);

    let device = a;
    if (changer === "existing") {
      // Left out of one answer, the vault's keys go from the device; it comes back on K1.
      const member = t.members.get(A)!;
      t.members.delete(A);
      await a.sync();
      t.members.set(A, member);
      show(onK1);
      await a.sync();
    } else {
      show(onK1);
      const client = server.client(A);
      const api = new Proxy(client, {
        get: (target, p, self) =>
          p === "rotateTeam" ? () => Promise.reject(new ApiError("internal", "no", 500)) : (Reflect.get(target, p, self) as unknown),
      });
      device = await VaultAccount.open({
        signedRosters: true, api, storage: new MemoryStorage(), userId: A, accountKey: oldKey,
        accountKeyVersion: server.user(A).accountKeyVersion, userKeys: server.user(A).keys,
      });
      await device.sync();
    }
    const r = await rotateAccountKey({
      api: server.client(A), userId: A, email: "a@example.com", accountKey: oldKey, accountKeyVersion: server.user(A).accountKeyVersion,
      askAgainMs: 0, password: "correct horse battery staple", kdf: FAST, currentAuthKey: "x".repeat(43), userKeys: server.user(A).keys!,
      held: () => device.heldForRotation(),
    });
    a.close();
    if (device !== a) device.close();

    // The old key's holder opens K2 and seals it to the new keypair; the server says nothing is owed.
    show(onK2);
    t.members.get(A)!.wrappedTeamKey = await sealTeamKey(k2, fromB64url(server.user(A).keys!.publicKey), ref, A);
    const after = await open(server, r.accountKey);
    await after.sync();
    await after.sync();
    expect(names(after, id)).toEqual(["One"]);
    await after.team(id)!.vault.saveItem(null, login("Secret"), null);
    await after.sync();
    expect(t.space.keyVersion).toBe(3);
    expect(t.space.itemRows.size).toBe(2);
    for (const row of t.space.itemRows.values()) {
      await expect(decryptTeamItem(k2, ref, row.id, row.wrappedItemKey, row.payloadEnc)).rejects.toThrow();
    }
    after.close();
  });
});

/** An account with a personal vault; `change` runs the account-key change with the server answering through `edit`. */
async function hiding(edit: (teams: TeamDto[]) => TeamDto[]) {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const accountKey = generateKey();
  const a = await open(server, accountKey);
  const id = await a.createVault("Mine");
  await a.sync();
  const api = (a as unknown as { api: AccountApi & KeyRotationApi }).api;
  const sync = api.sync.bind(api);
  const listTeams = api.listTeams.bind(api);
  api.sync = async (...args) => {
    const r = await sync(...args);
    return { ...r, teams: edit(r.teams ?? []) };
  };
  api.listTeams = async () => {
    const r = await listTeams();
    return { ...r, teams: edit(r.teams) };
  };
  await a.sync();
  const change = () =>
    rotateAccountKey({
      api,
      userId: A,
      email: "a@example.com",
      accountKey,
      accountKeyVersion: 1,
      askAgainMs: 0,
      password: "correct horse battery staple",
      kdf: FAST,
      currentAuthKey: "x".repeat(43),
      userKeys: server.user(A).keys!,
      held: () => a.heldForRotation(),
    });
  return { server, a, id, change };
}

describe("an account-key change while the server hides a personal vault", () => {
  it.each<[string, (t: TeamDto[]) => TeamDto[]]>([
    ["left out", () => []],
    ["listed as not confirmed", (t) => t.map((x) => ({ ...x, status: "accepted" as const }))],
    ["listed without a key version", (t) => t.map((x) => ({ ...x, keyVersion: null }))],
  ])("is refused, with nothing changed: %s", async (_how, edit) => {
    const { server, change } = await hiding(edit);
    await expect(change()).rejects.toMatchObject({ code: PERSONAL_VAULT_MISSING });
    expect(server.keyRotationCommits).toEqual([]);
    expect(server.user(A).accountKeyVersion).toBe(1);
  });

  it("goes ahead once the user says the vault is gone; listed again later, it isn't opened by itself", async () => {
    const { server, a, id, change } = await hiding(() => []);
    expect(a.missingVaults()).toEqual([id]);
    await a.forgetMissingVaults([id]);
    expect(a.missingVaults()).toEqual([]);
    // The server still holds the vault, so the fake refuses a commit without its key: really gone here.
    const gone = server.teams.get(id)!;
    server.teams.delete(id);
    const r = await change();
    server.teams.set(id, gone);
    const b = await open(server, r.accountKey);
    await b.sync();
    expect(b.team(id)).toBeUndefined();
  });

  it("takes off only the vaults the user confirmed, not one hidden since, nor one listed again", async () => {
    const hidden = new Set<string>();
    const { a, id } = await hiding((t) => t.filter((x) => !hidden.has(x.id)));
    const bank = await a.createVault("Bank");
    const back = await a.createVault("Back");
    hidden.add(id).add(back);
    await a.sync();
    const confirmed = a.missingVaults();
    expect([...confirmed].sort()).toEqual([id, back].sort());
    hidden.add(bank);
    hidden.delete(back);
    await a.sync();
    await a.acknowledgeTeam(back);
    await a.forgetMissingVaults(confirmed);
    expect(a.missingVaults()).toEqual([bank]);
    expect(a.team(back)?.name).toBe("Back");
  });

  it("knows the name of a vault hidden since this device had it open, until it locks", async () => {
    const hidden = new Set<string>();
    const { a, id } = await hiding((t) => t.filter((x) => !hidden.has(x.id)));
    expect(a.missingVaultName(id)).toBeNull();
    hidden.add(id);
    await a.sync();
    expect(a.missingVaultName(id)).toBe("Mine");
    a.lock();
    expect(a.missingVaultName(id)).toBeNull();
  });

  it("gives a vault taken off the list a new key when the server shows it again and the user takes it back", async () => {
    const server = new FakeServer();
    server.addUser(A, "a@example.com");
    const oldKey = generateKey();
    const first = await open(server, oldKey);
    const id = await first.createVault("Mine");
    await first.sync();
    const oldUser = await openUserKeys(oldKey, server.user(A).keys!);
    const ref = { teamId: id, keyVersion: 1 };
    const k1 = await openTeamKey(oldUser, server.team(id).members.get(A)!.wrappedTeamKey!, ref, A);
    const team = server.team(id);
    server.teams.delete(id);
    await first.sync();
    await first.forgetMissingVaults([id]);
    const r = await rotateAccountKey({
      api: server.client(A), userId: A, email: "a@example.com", accountKey: oldKey, accountKeyVersion: 1,
      askAgainMs: 0, password: "correct horse battery staple", kdf: FAST, currentAuthKey: "x".repeat(43), userKeys: server.user(A).keys!,
      held: () => first.heldForRotation(),
    });
    first.close();
    // Shown again by a server that knows K1: sealed to the new keypair, and no key change owed, it says.
    server.teams.set(id, team);
    team.rotationPending = false;
    team.members.get(A)!.wrappedTeamKey = await sealTeamKey(k1, fromB64url(server.user(A).keys!.publicKey), ref, A);
    const b = await open(server, r.accountKey);
    await b.sync();
    if (b.deviceUnvouched()) await b.vouchThisDevice();
    await b.acknowledgeTeam(id);
    await b.sync();
    expect(server.team(id).space.keyVersion).toBe(2);
    await b.team(id)!.vault.saveItem(null, login("After"), null);
    await b.sync();
    expect(server.team(id).space.itemRows.size).toBe(1);
    for (const row of server.team(id).space.itemRows.values()) {
      await expect(decryptTeamItem(k1, { teamId: id, keyVersion: 2 }, row.id, row.wrappedItemKey, row.payloadEnc)).rejects.toThrow();
      await expect(decryptTeamItem(k1, ref, row.id, row.wrappedItemKey, row.payloadEnc)).rejects.toThrow();
    }
  });

  it("names no vault as missing while the server lists them all", async () => {
    const { a } = await hiding((t) => t);
    expect(a.missingVaults()).toEqual([]);
  });
});

describe("an invite that names one of the user's personal vaults", () => {
  it.each(["as it is", "in capitals"])("is refused before it is accepted, and the vault stays personal: id %s", async (how) => {
    const { server, a, id } = await hiding((t) => t);
    const teamId = how === "in capitals" ? id.toUpperCase() : id;
    server.invites.push({ id: "0190a0a0-0000-7000-8000-00000000f001", teamId, email: "a@example.com", expiresAt: "2099-01-01T00:00:00.000Z" } as (typeof server.invites)[number]);
    const [invite] = await a.invites();
    await expect(a.acceptInvite(invite!.id)).rejects.toMatchObject({ code: INVITE_REFUSED });
    expect(server.calls.filter((c) => c.includes("acceptInvite"))).toEqual([]);
    expect(a.team(id)!.kind).toBe("personal");
  });
});
