import { describe, expect, it } from "vitest";
import vectors from "../test-vectors/team.json";
import {
  DecryptError,
  UnsupportedPayloadError,
  checkTeamKeyAnchor,
  createTeamKey,
  decryptItem,
  decryptTeamFolderName,
  decryptTeamItem,
  decryptTeamName,
  decryptTeamNotes,
  decryptTeamRoster,
  encrypt,
  encryptItem,
  encryptTeamFolderName,
  encryptTeamItem,
  encryptTeamName,
  encryptTeamNotes,
  encryptTeamRoster,
  fromB64url,
  generateKey,
  generateKeyPair,
  newItemPayload,
  openTeamKey,
  reencryptTeamItem,
  rotateTeam,
  sealTeamKey,
  teamKeyAnchor,
  toB64url,
  unwrapTeamKeyLink,
  utf8,
  wrapKey,
  wrapTeamKeyLink,
  type TeamNotes,
  type TeamRoster,
} from "../src/index.js";
import { openSealed } from "../src/crypto/seal.js";

const ref = { teamId: "t1", keyVersion: 1 };
const payload = newItemPayload({ name: "Shared", password: "pw" });
const notes: TeamNotes = { removals: [{ email: "a@b.c", at: "2026-01-01T00:00:00Z", itemIds: ["i1"], done: [] }] };
const hex = (s: string): Uint8Array => new Uint8Array((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));
const bad = [
  { ...ref, teamId: "t2" },
  { ...ref, keyVersion: 2 },
];

describe("team crypto", () => {
  it("team key round-trips; wrong teamId/keyVersion/userId throws", async () => {
    const me = generateKeyPair();
    const tk = createTeamKey();
    const s = await sealTeamKey(tk, me.publicKey, ref, "u1");
    expect(await openTeamKey(me, s, ref, "u1")).toEqual(tk);
    for (const r of bad) await expect(openTeamKey(me, s, r, "u1")).rejects.toBeInstanceOf(DecryptError);
    await expect(openTeamKey(me, s, ref, "u2")).rejects.toBeInstanceOf(DecryptError);
  });

  it("item round-trips; AAD mismatches throw; reencrypt keeps the item key", async () => {
    const tk = createTeamKey();
    const e = await encryptTeamItem(tk, ref, "i1", payload);
    expect(await decryptTeamItem(tk, ref, "i1", e.wrappedItemKey, e.payloadEnc)).toEqual(payload);
    for (const r of bad) await expect(decryptTeamItem(tk, r, "i1", e.wrappedItemKey, e.payloadEnc)).rejects.toBeInstanceOf(DecryptError);
    await expect(decryptTeamItem(tk, ref, "i2", e.wrappedItemKey, e.payloadEnc)).rejects.toBeInstanceOf(DecryptError);
    const r2 = await reencryptTeamItem(tk, ref, "i1", e.wrappedItemKey, { ...payload, name: "New" });
    expect(r2.wrappedItemKey).toBe(e.wrappedItemKey);
    expect((await decryptTeamItem(tk, ref, "i1", r2.wrappedItemKey, r2.payloadEnc)).name).toBe("New");
  });

  it("a newer payload version gives UnsupportedPayloadError", async () => {
    const tk = createTeamKey();
    const itemKey = generateKey();
    const wrapped = await wrapKey(tk, itemKey, utf8("team-item-key:t1:1:i1"));
    const enc = await encrypt(itemKey, utf8(JSON.stringify({ v: 2, name: "x" })), utf8("item:i1"));
    await expect(decryptTeamItem(tk, ref, "i1", wrapped, enc)).rejects.toBeInstanceOf(UnsupportedPayloadError);
  });

  it("folder name round-trips; AAD mismatches throw", async () => {
    const tk = createTeamKey();
    const e = await encryptTeamFolderName(tk, ref, "f1", "Ops");
    expect(await decryptTeamFolderName(tk, ref, "f1", e)).toBe("Ops");
    for (const r of bad) await expect(decryptTeamFolderName(tk, r, "f1", e)).rejects.toBeInstanceOf(DecryptError);
    await expect(decryptTeamFolderName(tk, ref, "f2", e)).rejects.toBeInstanceOf(DecryptError);
  });

  it("team name round-trips; AAD mismatches throw", async () => {
    const tk = createTeamKey();
    const e = await encryptTeamName(tk, ref, "Acme");
    expect(await decryptTeamName(tk, ref, e)).toBe("Acme");
    for (const r of bad) await expect(decryptTeamName(tk, r, e)).rejects.toBeInstanceOf(DecryptError);
  });

  it("notes round-trip; AAD mismatches and invalid shape throw", async () => {
    const tk = createTeamKey();
    const e = await encryptTeamNotes(tk, ref, notes);
    expect(await decryptTeamNotes(tk, ref, e)).toEqual(notes);
    for (const r of bad) await expect(decryptTeamNotes(tk, r, e)).rejects.toBeInstanceOf(DecryptError);
    const junk = await encrypt(tk, utf8('{"removals":5}'), utf8("team-notes:t1:1"));
    await expect(decryptTeamNotes(tk, ref, junk)).rejects.toBeInstanceOf(DecryptError);
  });

  it("roster round-trips; AAD mismatches and invalid shape throw", async () => {
    const tk = createTeamKey();
    const roster: TeamRoster = { members: [{ userId: "u1", publicKey: toB64url(generateKeyPair().publicKey) }] };
    const e = await encryptTeamRoster(tk, ref, roster);
    expect(await decryptTeamRoster(tk, ref, e)).toEqual(roster);
    for (const r of bad) await expect(decryptTeamRoster(tk, r, e)).rejects.toBeInstanceOf(DecryptError);
    const junk = await encrypt(tk, utf8('{"members":[{"userId":1}]}'), utf8("team-roster:t1:1"));
    await expect(decryptTeamRoster(tk, ref, junk)).rejects.toBeInstanceOf(DecryptError);
    // Not interchangeable with the notes.
    const n = await encryptTeamNotes(tk, ref, notes);
    await expect(decryptTeamRoster(tk, ref, n)).rejects.toBeInstanceOf(DecryptError);
  });

  it("a key link opens the previous key with the next one, at exactly that team and version", async () => {
    const k1 = createTeamKey();
    const k2 = createTeamKey();
    const next = { teamId: "t1", keyVersion: 2 };
    const link = await wrapTeamKeyLink(k2, k1, next);
    expect(await unwrapTeamKeyLink(k2, link, next)).toEqual(k1);
    // Backwards only: the old key (a removed member's) opens nothing newer.
    await expect(unwrapTeamKeyLink(k1, link, next)).rejects.toBeInstanceOf(DecryptError);
    await expect(unwrapTeamKeyLink(k2, link, { teamId: "t2", keyVersion: 2 })).rejects.toBeInstanceOf(DecryptError);
    await expect(unwrapTeamKeyLink(k2, link, { teamId: "t1", keyVersion: 3 })).rejects.toBeInstanceOf(DecryptError);
    // A forward link under the old label is not a backward link.
    const old = await encrypt(k2, k1, utf8("team-key-chain:t1:2"));
    await expect(unwrapTeamKeyLink(k2, old, next)).rejects.toBeInstanceOf(DecryptError);
  });

  it("personal and team items do not open with each other's functions", async () => {
    const k = createTeamKey();
    const p = await encryptItem(k, "i1", payload);
    await expect(decryptTeamItem(k, ref, "i1", p.wrappedItemKey, p.payloadEnc)).rejects.toBeInstanceOf(DecryptError);
    const t = await encryptTeamItem(k, ref, "i1", payload);
    await expect(decryptItem(k, "i1", t.wrappedItemKey, t.payloadEnc)).rejects.toBeInstanceOf(DecryptError);
  });

  it("rotateTeam re-keys everything at fromVersion + 1", async () => {
    const oldKey = createTeamKey();
    const oldRef = { teamId: "t1", keyVersion: 3 };
    const m1 = generateKeyPair();
    const m2 = generateKeyPair();
    const old = await encryptTeamItem(oldKey, oldRef, "i1", payload);
    const { teamKey, body } = await rotateTeam({
      teamId: "t1",
      fromVersion: 3,
      fromKey: oldKey,
      name: "Acme",
      notes,
      members: [
        { userId: "u1", publicKey: m1.publicKey },
        { userId: "u2", publicKey: m2.publicKey },
      ],
      items: [{ id: "i1", payload }],
      folders: [{ id: "f1", name: "Ops" }],
    });
    const nr = { teamId: "t1", keyVersion: 4 };
    expect(body.keyVersion).toBe(4);
    expect(await openTeamKey(m1, body.members[0]!.wrappedTeamKey, nr, "u1")).toEqual(teamKey);
    expect(await openTeamKey(m2, body.members[1]!.wrappedTeamKey, nr, "u2")).toEqual(teamKey);
    expect(await decryptTeamName(teamKey, nr, body.nameEnc)).toBe("Acme");
    expect(await decryptTeamNotes(teamKey, nr, body.notesEnc)).toEqual(notes);
    const it = body.items[0]!;
    expect(await decryptTeamItem(teamKey, nr, "i1", it.wrappedItemKey, it.payloadEnc)).toEqual(payload);
    expect(it.wrappedItemKey).not.toBe(old.wrappedItemKey);
    expect(await decryptTeamFolderName(teamKey, nr, "f1", body.folders[0]!.nameEnc)).toBe("Ops");
    await expect(decryptTeamName(oldKey, nr, body.nameEnc)).rejects.toBeInstanceOf(DecryptError);
    await expect(decryptTeamNotes(oldKey, nr, body.notesEnc)).rejects.toBeInstanceOf(DecryptError);
    await expect(decryptTeamItem(oldKey, nr, "i1", it.wrappedItemKey, it.payloadEnc)).rejects.toBeInstanceOf(DecryptError);
    await expect(decryptTeamFolderName(oldKey, nr, "f1", body.folders[0]!.nameEnc)).rejects.toBeInstanceOf(DecryptError);
    await expect(openSealed(m1, body.members[0]!.wrappedTeamKey, utf8("team-key:t1:3:u1"))).rejects.toBeInstanceOf(DecryptError);
    // The roster is exactly the sealed-to members, under the new key; the link chains new back to old.
    expect(await decryptTeamRoster(teamKey, nr, body.rosterEnc)).toEqual({
      members: [
        { userId: "u1", publicKey: toB64url(m1.publicKey) },
        { userId: "u2", publicKey: toB64url(m2.publicKey) },
      ],
    });
    await expect(decryptTeamRoster(oldKey, nr, body.rosterEnc)).rejects.toBeInstanceOf(DecryptError);
    expect(await unwrapTeamKeyLink(teamKey, body.keyLink, nr)).toEqual(oldKey);
    await expect(unwrapTeamKeyLink(oldKey, body.keyLink, nr)).rejects.toBeInstanceOf(DecryptError);
  });

  it("test vectors decrypt", async () => {
    const v = vectors;
    const vref = { teamId: v.teamId, keyVersion: v.keyVersion };
    const me = { publicKey: hex(v.userPublicHex), privateKey: hex(v.userPrivateHex) };
    const tk = await openTeamKey(me, v.sealedTeamKey, vref, v.userId);
    expect(tk).toEqual(hex(v.teamKeyHex));
    expect(await decryptTeamItem(tk, vref, v.itemId, v.item.wrappedItemKey, v.item.payloadEnc)).toEqual(v.item.payload);
    expect(await decryptTeamFolderName(tk, vref, v.folderId, v.folderNameEnc)).toBe(v.folderName);
    expect(await decryptTeamName(tk, vref, v.nameEnc)).toBe(v.name);
    expect(await decryptTeamNotes(tk, vref, v.notesEnc)).toEqual(v.notes);
    expect(await decryptTeamRoster(tk, vref, v.rosterEnc)).toEqual(v.roster);
    expect(fromB64url(v.roster.members[0]!.publicKey)).toEqual(hex(v.userPublicHex));
    expect(await unwrapTeamKeyLink(tk, v.keyLink, vref)).toEqual(hex(v.prevTeamKeyHex));
  });

  it("team key anchor matches the vector", async () => {
    const v = vectors;
    expect(await teamKeyAnchor(hex(v.teamKeyHex), { teamId: v.teamId, keyVersion: v.keyVersion })).toBe(v.anchor);
  });

  it("anchor differs per team id and per version", async () => {
    const v = vectors;
    const key = hex(v.teamKeyHex);
    expect(await teamKeyAnchor(key, { teamId: "team-2", keyVersion: v.keyVersion })).not.toBe(v.anchor);
    expect(await teamKeyAnchor(key, { teamId: v.teamId, keyVersion: v.keyVersion + 1 })).not.toBe(v.anchor);
  });

  it("checkTeamKeyAnchor accepts the right key and refuses another", async () => {
    const v = vectors;
    const vref = { teamId: v.teamId, keyVersion: v.keyVersion };
    expect(await checkTeamKeyAnchor(hex(v.teamKeyHex), vref, v.anchor)).toBe(true);
    expect(await checkTeamKeyAnchor(createTeamKey(), vref, v.anchor)).toBe(false);
    expect(await checkTeamKeyAnchor(hex(v.teamKeyHex), vref, "junk")).toBe(false);
  });
});
