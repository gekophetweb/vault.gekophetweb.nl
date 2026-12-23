import { describe, expect, it } from "vitest";
import {
  DecryptError,
  createSignKeys,
  createUserKeys,
  decryptFolderName,
  decryptItem,
  decryptSpaceList,
  encryptFolderName,
  encryptItem,
  encryptSpaceList,
  generateKey,
  newItemPayload,
  openSignKeys,
  openUserKeys,
  rekeyFolderName,
  rekeyItem,
  rekeyPrivateKey,
  rekeySignPrivateKey,
  rekeySpaceList,
  replaceUserKeys,
  replaceAccountKeys,
  createTeamKey,
  sealTeamKey,
  openTeamKey,
  fromB64url,
  verifyEncryptionKey,
  unwrapKey,
} from "../src/index.js";
import { itemKeyAad } from "../src/item.js";

const ITEM = "0190a000-0000-7000-8000-000000000001";
const FOLDER = "0190a000-0000-7000-8000-000000000002";
const USER = "0190a000-0000-7000-8000-000000000003";

describe("account-key rotation helpers", () => {
  const oldKey = generateKey();
  const newKey = generateKey();

  it("rekeyItem: the new account key opens the same payload under a fresh item key; the old key opens nothing", async () => {
    const payload = newItemPayload({ name: "Bank", password: "hunter2" });
    const before = await encryptItem(oldKey, ITEM, payload);
    const after = await rekeyItem(oldKey, newKey, ITEM, before.wrappedItemKey, before.payloadEnc);
    expect(await decryptItem(newKey, ITEM, after.wrappedItemKey, after.payloadEnc)).toEqual(
      await decryptItem(oldKey, ITEM, before.wrappedItemKey, before.payloadEnc),
    );
    const oldItemKey = await unwrapKey(oldKey, before.wrappedItemKey, itemKeyAad(ITEM));
    const newItemKey = await unwrapKey(newKey, after.wrappedItemKey, itemKeyAad(ITEM));
    expect(newItemKey).not.toEqual(oldItemKey);
    await expect(decryptItem(oldKey, ITEM, after.wrappedItemKey, after.payloadEnc)).rejects.toBeInstanceOf(DecryptError);
    // Bound to the item id, as before.
    const other = "0190a000-0000-7000-8000-0000000000ff";
    await expect(decryptItem(newKey, other, after.wrappedItemKey, after.payloadEnc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("rekeyItem refuses a row the old key doesn't open", async () => {
    const before = await encryptItem(generateKey(), ITEM, newItemPayload({ name: "x" }));
    await expect(rekeyItem(oldKey, newKey, ITEM, before.wrappedItemKey, before.payloadEnc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("rekeySpaceList marks each personal vault as owing a new key, also one taken off the list, and nothing else", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const now = "2026-01-02T00:00:00.000Z";
    const enc = await encryptSpaceList(
      oldKey,
      USER,
      {
        version: 4,
        entries: {
          mine: { state: "known", kind: "personal", at },
          again: { state: "known", kind: "personal", at },
          gone: { state: "dropped", kind: "personal", highestVersion: 4, at },
          unseen: { state: "dropped", kind: "personal", at },
          left: { state: "dropped", kind: "team", highestVersion: 2, at },
          team: { state: "known", kind: "team", at },
        },
        // Marked before, by a device whose clock was ahead: the new mark still has to win a merge with it.
        opaque: { newer: { x: 1, at }, "vault-rekey:again": { v: 2, at: "2026-01-03T00:00:00.000Z" } },
      },
      { padTrust: true },
    );
    const versions = new Map([["mine", 1], ["again", 3], ["gone", 1], ["team", 5], ["left", 2]]);
    const list = await decryptSpaceList(newKey, USER, await rekeySpaceList(oldKey, newKey, USER, enc, versions, now));
    expect(list.version).toBe(5);
    expect(Object.keys(list.entries)).toEqual(["mine", "again", "gone", "unseen", "left", "team"]);
    expect(list.opaque).toEqual({
      newer: { x: 1, at },
      "vault-rekey:mine": { v: 1, at: now },
      "vault-rekey:again": { v: 3, at: "2026-01-03T00:00:00.001Z" },
      // The highest version the account ever saw, not the lower one the server names.
      "vault-rekey:gone": { v: 4, at: now },
      // No version known: marked all the same, so no key it comes back with is taken unseen.
      "vault-rekey:unseen": { v: 1, at: now },
    });
  });

  it("rekeySpaceList records the key version of each known team it is told of, apart from the vaults' marks", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const now = "2026-01-02T00:00:00.000Z";
    const enc = await encryptSpaceList(oldKey, USER, {
      version: 1,
      entries: {
        team: { state: "known", kind: "team", at },
        untold: { state: "known", kind: "team", at },
        left: { state: "dropped", kind: "team", highestVersion: 2, at },
        mine: { state: "known", kind: "personal", at },
      },
      opaque: { "team-rekey:team": { v: 2, at } },
    });
    const teams = new Map([["team", 3], ["left", 2], ["mine", 9]]);
    const list = await decryptSpaceList(newKey, USER, await rekeySpaceList(oldKey, newKey, USER, enc, new Map([["mine", 1]]), now, teams));
    expect(list.opaque).toEqual({ "team-rekey:team": { v: 3, at: now }, "vault-rekey:mine": { v: 1, at: now } });
  });

  it("rekeySpaceList marks a known team it isn't told of at the key version of its anchor, never below what it is told", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const now = "2026-01-02T00:00:00.000Z";
    const anchor = (v: number) => ({ v, h: "A".repeat(43), at });
    const enc = await encryptSpaceList(oldKey, USER, {
      version: 1,
      entries: {
        hidden: { state: "known", kind: "team", anchor: anchor(4), at },
        behind: { state: "known", kind: "team", anchor: anchor(5), at },
        ahead: { state: "known", kind: "team", anchor: anchor(1), at },
        reset: { state: "known", kind: "team", anchor: { reset: true, at }, at },
        left: { state: "dropped", kind: "team", highestVersion: 2, anchor: anchor(2), at },
      },
    });
    const teams = new Map([["behind", 3], ["ahead", 6]]);
    const list = await decryptSpaceList(newKey, USER, await rekeySpaceList(oldKey, newKey, USER, enc, new Map(), now, teams));
    expect(list.opaque).toEqual({
      "team-rekey:hidden": { v: 4, at: now },
      "team-rekey:behind": { v: 5, at: now },
      "team-rekey:ahead": { v: 6, at: now },
    });
  });

  it("rekeySpaceList marks a vault taken off the list when the server lists no vault at all", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const enc = await encryptSpaceList(oldKey, USER, { version: 1, entries: { gone: { state: "dropped", kind: "personal", highestVersion: 2, at } } });
    const list = await decryptSpaceList(newKey, USER, await rekeySpaceList(oldKey, newKey, USER, enc, new Map(), at));
    expect(list.opaque).toEqual({ "vault-rekey:gone": { v: 2, at } });
  });

  it("rekeySpaceList marks a vault at the newest key the account recorded, not the older one it is told of", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const opaque = {
      "vault-key:mine:2:hash": { at },
      "vault-key:mine:10:hash": { at },
      "vault-key:mine:x:hash": { at },
      "vault-key:other:12:hash": { at },
      "vault-key:unlisted:3:hash": { at },
    };
    const enc = await encryptSpaceList(oldKey, USER, {
      version: 1,
      entries: { mine: { state: "known", kind: "personal", at }, unlisted: { state: "known", kind: "personal", at } },
      opaque,
    });
    const list = await decryptSpaceList(newKey, USER, await rekeySpaceList(oldKey, newKey, USER, enc, new Map([["mine", 1]]), at));
    expect(list.opaque).toEqual({ ...opaque, "vault-rekey:mine": { v: 10, at }, "vault-rekey:unlisted": { v: 3, at } });
  });

  it("rekeyFolderName and rekeySpaceList keep the plaintext, bound to the same id", async () => {
    const name = await rekeyFolderName(oldKey, newKey, FOLDER, await encryptFolderName(oldKey, FOLDER, "Work"));
    expect(await decryptFolderName(newKey, FOLDER, name)).toBe("Work");
    await expect(decryptFolderName(oldKey, FOLDER, name)).rejects.toBeInstanceOf(DecryptError);

    const list = { version: 1, entries: {} };
    const enc = await encryptSpaceList(oldKey, USER, list);
    const moved = await rekeySpaceList(oldKey, newKey, USER, enc);
    expect(moved.length).toBe(enc.length);
    expect(await decryptSpaceList(newKey, USER, moved)).toEqual(await decryptSpaceList(oldKey, USER, enc));
    await expect(rekeySpaceList(oldKey, newKey, FOLDER, enc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("rekeyPrivateKey and rekeySignPrivateKey keep both keypairs", async () => {
    const { upload, keys } = await createUserKeys(oldKey);
    const privateKeyEnc = await rekeyPrivateKey(oldKey, newKey, upload.privateKeyEnc);
    expect(await openUserKeys(newKey, { publicKey: upload.publicKey, privateKeyEnc })).toEqual(keys);
    await expect(openUserKeys(oldKey, { publicKey: upload.publicKey, privateKeyEnc })).rejects.toBeInstanceOf(DecryptError);

    const sign = await createSignKeys(oldKey);
    const signPrivateKeyEnc = await rekeySignPrivateKey(oldKey, newKey, sign.upload.signPrivateKeyEnc);
    expect(await openSignKeys(newKey, { signPublicKey: sign.upload.signPublicKey, signPrivateKeyEnc })).toEqual(sign.keys);
  });

  it("replaceUserKeys makes a new keypair, vouched for by the same signing key, and seals each team key again", async () => {
    const { upload, keys } = await createUserKeys(oldKey);
    const sign = await createSignKeys(oldKey);
    const TEAM = "0190a000-0000-7000-8000-000000000004";
    const ref = { teamId: TEAM, keyVersion: 3 };
    const teamKey = createTeamKey();
    const wrapped = await sealTeamKey(teamKey, keys.publicKey, ref, USER);
    const out = await replaceUserKeys(oldKey, newKey, USER, { ...upload, ...sign.upload }, [{ ...ref, wrappedTeamKey: wrapped }]);
    expect(out.publicKey).not.toBe(upload.publicKey);
    const fresh = await openUserKeys(newKey, { publicKey: out.publicKey, privateKeyEnc: out.privateKeyEnc });
    expect(verifyEncryptionKey(sign.keys.publicKey, USER, fromB64url(out.publicKey), out.keySig)).toBe(true);
    expect(out.teamKeys).toHaveLength(1);
    expect(out.teamKeys[0]!.keyVersion).toBe(3);
    expect(await openTeamKey(fresh, out.teamKeys[0]!.wrappedTeamKey, ref, USER)).toEqual(teamKey);
    // The old private key opens nothing new.
    await expect(openTeamKey(keys, out.teamKeys[0]!.wrappedTeamKey, ref, USER)).rejects.toBeInstanceOf(DecryptError);
    await expect(openUserKeys(oldKey, { publicKey: out.publicKey, privateKeyEnc: out.privateKeyEnc })).rejects.toBeInstanceOf(DecryptError);
  });

  it("replaceAccountKeys: new signing key, keySig by it, team keys resealed; the old key is handed back open", async () => {
    const { upload, keys } = await createUserKeys(oldKey);
    const sign = await createSignKeys(oldKey);
    const TEAM = "0190a000-0000-7000-8000-000000000004";
    const ref = { teamId: TEAM, keyVersion: 2 };
    const teamKey = createTeamKey();
    const wrapped = await sealTeamKey(teamKey, keys.publicKey, ref, USER);
    const current = { ...upload, ...sign.upload };
    const r = await replaceAccountKeys(oldKey, newKey, USER, current, [{ ...ref, wrappedTeamKey: wrapped }]);
    const fresh = await openSignKeys(newKey, { signPublicKey: r.signPublicKey, signPrivateKeyEnc: r.signPrivateKeyEnc });
    expect(fresh.publicKey).toEqual(fromB64url(r.signPublicKey));
    expect(r.signPublicKey).not.toBe(sign.upload.signPublicKey);
    expect(verifyEncryptionKey(fromB64url(r.signPublicKey), USER, fromB64url(r.publicKey), r.keySig)).toBe(true);
    expect(verifyEncryptionKey(sign.keys.publicKey, USER, fromB64url(r.publicKey), r.keySig)).toBe(false);
    expect(r.oldSign.publicKey).toEqual(sign.keys.publicKey);
    const newUser = await openUserKeys(newKey, { publicKey: r.publicKey, privateKeyEnc: r.privateKeyEnc });
    expect(r.teamKeys).toHaveLength(1);
    expect(await openTeamKey(newUser, r.teamKeys[0]!.wrappedTeamKey, ref, USER)).toEqual(teamKey);
    await expect(replaceAccountKeys(generateKey(), newKey, USER, current, [])).rejects.toBeInstanceOf(DecryptError);
  });
});
