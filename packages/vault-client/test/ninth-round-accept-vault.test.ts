import { beforeEach, describe, expect, it } from "vitest";
import { decryptTeamItem, generateKey, newItemPayload, openTeamKey, openUserKeys, type KdfParams } from "@vault/core";
import { MemoryStorage, VaultAccount, rotateAccountKey } from "../src/index.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";

// Security review 2026-12-25, ninth round, finding 14. After an account-key change every extra personal vault owes a new key (VAULT_KEY_CHANGE_NEEDED,
// security review 2026-12-21, finding 1): someone with the old account key opened the vault key. The mark for that is only
// set for vaults IN the space list. A vault that fell out of a lost list and is taken back with `acceptOwnVault`
// after the change had no mark, and stayed on that key when the server said nothing.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const JUNK = `v1.${"A".repeat(16)}.${"A".repeat(40)}`;

async function run(serverSaysOwed: boolean, lost: boolean) {
  const server = new FakeServer();
  server.addUser(A, "a@example.com");
  const oldKey = generateKey();
  const open = (accountKey: Uint8Array) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(A), storage: new MemoryStorage(), userId: A, accountKey, accountKeyVersion: server.user(A).accountKeyVersion, userKeys: server.user(A).keys });
  const first = await open(oldKey);
  const id = await first.createVault("Mine");
  await first.team(id)!.vault.saveItem(null, newItemPayload({ name: "Bank" }), null);
  await first.sync();
  // What someone with the old account key opened before the change.
  const k1 = await openTeamKey(await openUserKeys(oldKey, server.user(A).keys!), server.team(id).members.get(A)!.wrappedTeamKey!, { teamId: id, keyVersion: 1 }, A);
  first.close();
  if (lost) {
    await server.client(A).putSpaceList({ enc: JUNK, baseRevision: server.user(A).spaceList!.revision });
    server.earlierLists = "none";
  }
  const a = await open(oldKey);
  await a.sync();
  await a.sync();
  const r = await rotateAccountKey({
    api: server.client(A), userId: A, email: "a@example.com", accountKey: oldKey, accountKeyVersion: 1, askAgainMs: 0,
    password: "correct horse battery staple", kdf: FAST, currentAuthKey: "x".repeat(43), userKeys: server.user(A).keys!, held: () => a.heldForRotation(),
  });
  a.close();
  if (!serverSaysOwed) server.team(id).rotationPending = false;
  const b = await open(r.accountKey);
  await b.sync();
  if (lost) {
    expect(await b.ownVaultsToAccept()).toMatchObject([{ id, name: "Mine" }]);
    await b.acceptOwnVault(id);
  }
  for (let i = 0; i < 3; i++) await b.sync();
  const saved = await b.team(id)!.vault.saveItem(null, newItemPayload({ name: "After", password: "after-change" }), null);
  await b.sync();
  const row = server.team(id).space.itemRows.get(saved)!;
  const read = await decryptTeamItem(k1, { teamId: id, keyVersion: 1 }, saved, row.wrappedItemKey, row.payloadEnc).then((p) => p.password as string | undefined, () => null);
  return { version: server.team(id).space.keyVersion, read, error: b.team(id)!.lastError };
}

describe("a vault taken back after an account-key change", () => {
  beforeEach(() => autoVouchNewDevices(true));

  it.each([true, false])("a listed vault gets a new key (server says it is owed: %s)", async (owed) => {
    expect(await run(owed, false)).toMatchObject({ version: 2, read: null });
  });

  it("a vault taken back gets one too while the server says it is owed", async () => {
    expect(await run(true, true)).toMatchObject({ version: 2, read: null });
  });

  it("a vault taken back gets one also when the server says nothing is owed", async () => {
    expect(await run(false, true)).toEqual({ version: 2, read: null, error: null });
  });
});
