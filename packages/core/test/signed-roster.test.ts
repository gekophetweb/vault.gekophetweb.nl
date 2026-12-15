import { describe, expect, it } from "vitest";
import { encrypt } from "../src/crypto/aead.js";
import { teamRosterAad } from "../src/team.js";
import { utf8 } from "../src/crypto/encoding.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import vectors from "../test-vectors/signed-roster.json";
import teamVectors from "../test-vectors/team.json";
import {
  DecryptError,
  canonicalJson,
  decryptAnyRoster,
  encryptSignedRoster,
  fromB64url,
  generateKey,
  rosterHash,
  signEncryptionKey,
  signRoster,
  teamKeyAnchor,
  toB64url,
  verifyRosterStep,
  verifyStartingList,
  type RosterMember,
  type SignKeys,
  type SignedRoster,
} from "../src/index.js";

const TEAM = "team-1";

type Person = { userId: string; sign: SignKeys; encPublic: Uint8Array };
function person(userId: string): Person {
  const seed = generateKey();
  const sign = { publicKey: ed25519.getPublicKey(seed), privateKey: seed };
  return { userId, sign, encPublic: x25519.getPublicKey(generateKey()) };
}
function member(p: Person, role: "admin" | "member"): RosterMember {
  return {
    userId: p.userId,
    publicKey: toB64url(p.encPublic),
    signPublicKey: toB64url(p.sign.publicKey),
    keySig: signEncryptionKey(p.sign, p.userId, p.encPublic),
    role,
  };
}

const alice = person("alice");
const bob = person("bob");
const carol = person("carol");
const teamKey = generateKey();

async function first(): Promise<SignedRoster> {
  return signRoster(
    { teamId: TEAM, seq: 1, keyVersion: 1, prevHash: null, members: [member(alice, "admin"), member(bob, "member")], signer: "alice" },
    teamKey,
    alice.sign,
  );
}
/** Signs a body exactly as given (no sorting), to build lists signRoster would never produce. */
function rawSigned(body: SignedRoster["body"], sign: SignKeys): SignedRoster {
  const head = utf8("vault/team-roster/v1\n");
  const json = canonicalJson(body);
  const msg = new Uint8Array(head.length + json.length);
  msg.set(head, 0);
  msg.set(json, head.length);
  return { body, sig: toB64url(ed25519.sign(msg, sign.privateKey)) };
}
async function rawNext(prev: SignedRoster, members: RosterMember[]): Promise<SignedRoster> {
  return rawSigned(
    {
      ...prev.body,
      seq: prev.body.seq + 1,
      prevHash: await rosterHash(prev),
      members,
      keyCommit: await teamKeyAnchor(teamKey, { teamId: TEAM, keyVersion: prev.body.keyVersion }),
      signer: "alice",
    },
    alice.sign,
  );
}
async function nextOf(prev: SignedRoster, over: Partial<Parameters<typeof signRoster>[0]> = {}, key = teamKey, signer = alice) {
  return signRoster(
    {
      teamId: TEAM,
      seq: prev.body.seq + 1,
      keyVersion: prev.body.keyVersion,
      prevHash: await rosterHash(prev),
      members: [...prev.body.members, member(carol, "member")],
      signer: signer.userId,
      ...over,
    },
    key,
    signer.sign,
  );
}

describe("canonicalJson", () => {
  it("is independent of key order and has no whitespace", () => {
    const a = canonicalJson({ b: 1, a: { d: [1, "x"], c: null } });
    const b = canonicalJson({ a: { c: null, d: [1, "x"] }, b: 1 });
    expect(a).toEqual(b);
    expect(new TextDecoder().decode(a)).toBe('{"a":{"c":null,"d":[1,"x"]},"b":1}');
  });
});

describe("verifyRosterStep", () => {
  it("accepts a valid next list", async () => {
    const prev = await first();
    expect(await verifyRosterStep(prev, await nextOf(prev), teamKey)).toEqual({ ok: true });
  });

  it("accepts a rotation with a new key and keyVersion + 1", async () => {
    const prev = await first();
    const newKey = generateKey();
    const next = await nextOf(prev, { keyVersion: 2 }, newKey);
    expect(await verifyRosterStep(prev, next, newKey)).toEqual({ ok: true });
  });

  it("refuses a bad signature", async () => {
    const prev = await first();
    const next = await nextOf(prev);
    const bad = { ...next, sig: toB64url(new Uint8Array(64)) };
    expect(await verifyRosterStep(prev, bad, teamKey)).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses a body changed after signing", async () => {
    const prev = await first();
    const next = await nextOf(prev);
    const bad = { ...next, body: { ...next.body, members: next.body.members.slice(0, 2) } };
    expect(await verifyRosterStep(prev, bad, teamKey)).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses a list signed by someone who is no longer admin in the previous list", async () => {
    const prev = await first();
    // bob is a plain member in prev; his signature is valid, but he may not sign.
    const next = await nextOf(prev, {}, teamKey, bob);
    expect(await verifyRosterStep(prev, next, teamKey)).toEqual({ ok: false, reason: "not_admin" });
  });

  it("refuses a signer that claims admin only in the next list", async () => {
    const prev = await first();
    const next = await nextOf(prev, {
      members: [member(alice, "admin"), member(bob, "admin"), member(carol, "member")],
      signer: "bob",
    }, teamKey, bob);
    expect(await verifyRosterStep(prev, next, teamKey)).toEqual({ ok: false, reason: "not_admin" });
  });

  it("verifies with the signer's key as listed in prev, not in next", async () => {
    const prev = await first();
    const mallory = person("alice");
    const next = await nextOf(prev, { members: [member(mallory, "admin"), member(bob, "member")] }, teamKey, mallory);
    expect(await verifyRosterStep(prev, next, teamKey)).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses a skipped or repeated seq", async () => {
    const prev = await first();
    expect(await verifyRosterStep(prev, await nextOf(prev, { seq: 3 }), teamKey)).toEqual({ ok: false, reason: "seq" });
    expect(await verifyRosterStep(prev, await nextOf(prev, { seq: 1 }), teamKey)).toEqual({ ok: false, reason: "seq" });
  });

  it("refuses a wrong prevHash", async () => {
    const prev = await first();
    expect(await verifyRosterStep(prev, await nextOf(prev, { prevHash: toB64url(new Uint8Array(32)) }), teamKey)).toEqual({
      ok: false,
      reason: "prev_hash",
    });
  });

  it("refuses a keyCommit for another key", async () => {
    const prev = await first();
    const next = await nextOf(prev);
    expect(await verifyRosterStep(prev, next, generateKey())).toEqual({ ok: false, reason: "key_commit" });
  });

  it("refuses another key at the same key version, even one that matches what the caller passes", async () => {
    const prev = await first();
    const other = generateKey();
    const next = await nextOf(prev, {}, other);
    expect(await verifyRosterStep(prev, next, other)).toEqual({ ok: false, reason: "key_commit" });
  });

  it("refuses a keyVersion jump of 2", async () => {
    const prev = await first();
    const next = await nextOf(prev, { keyVersion: 3 });
    expect(await verifyRosterStep(prev, next, teamKey)).toEqual({ ok: false, reason: "key_version" });
  });

  it("refuses a member with a bad keySig", async () => {
    const prev = await first();
    const evil = { ...member(carol, "member"), keySig: member(bob, "member").keySig };
    const next = await nextOf(prev, { members: [...prev.body.members, evil] });
    expect(await verifyRosterStep(prev, next, teamKey)).toEqual({ ok: false, reason: "key_sig" });
  });

  it("refuses a next list naming one userId twice", async () => {
    const prev = await first();
    const next = await rawNext(prev, [member(alice, "admin"), member(bob, "member"), member(bob, "admin")]);
    expect(await verifyRosterStep(prev, next, teamKey)).toEqual({ ok: false, reason: "members" });
  });

  it("refuses a next list whose members are not sorted by userId", async () => {
    const prev = await first();
    const next = await rawNext(prev, [member(bob, "member"), member(alice, "admin")]);
    expect(await verifyRosterStep(prev, next, teamKey)).toEqual({ ok: false, reason: "members" });
  });

  it("refuses another team", async () => {
    const prev = await first();
    expect(await verifyRosterStep(prev, await nextOf(prev, { teamId: "team-2" }), teamKey)).toEqual({ ok: false, reason: "team" });
  });
});

describe("verifyStartingList", () => {
  const checkedAdmin = { userId: "alice", signPublicKey: alice.sign.publicKey };
  const me = (p: Person) => ({ userId: p.userId, publicKey: toB64url(p.encPublic), signPublicKey: toB64url(p.sign.publicKey) });

  it("accepts a list from the checked admin that adds me", async () => {
    const prev = await first();
    const list = await nextOf(prev);
    expect(await verifyStartingList(list, prev, teamKey, { checkedAdmin, me: me(carol), mustAddMe: true })).toEqual({ ok: true });
  });

  it("accepts seq 1 without prev", async () => {
    const list = await first();
    expect(await verifyStartingList(list, null, teamKey, { checkedAdmin, me: me(bob), mustAddMe: false })).toEqual({ ok: true });
  });

  it("refuses a list signed by another admin than the checked one", async () => {
    const list = await signRoster(
      { teamId: TEAM, seq: 1, keyVersion: 1, prevHash: null, members: [member(alice, "admin"), member(bob, "admin")], signer: "bob" },
      teamKey,
      bob.sign,
    );
    expect(await verifyStartingList(list, null, teamKey, { checkedAdmin, me: me(bob), mustAddMe: false })).toEqual({
      ok: false,
      reason: "not_checked_admin",
    });
  });

  it("takes me listed with an encryption key my own signing key vouched for: one I had before an account-key change", async () => {
    const prev = await first();
    const list = await nextOf(prev);
    const now = { ...me(carol), publicKey: toB64url(x25519.getPublicKey(generateKey())) };
    expect(await verifyStartingList(list, prev, teamKey, { checkedAdmin, me: now, mustAddMe: true })).toEqual({ ok: true });
  });

  it("refuses when the signing key listed for me isn't mine", async () => {
    const prev = await first();
    const list = await nextOf(prev);
    const other = { ...me(carol), signPublicKey: toB64url(ed25519.getPublicKey(ed25519.utils.randomSecretKey())) };
    expect(await verifyStartingList(list, prev, teamKey, { checkedAdmin, me: other, mustAddMe: true })).toEqual({ ok: false, reason: "not_me" });
  });

  it("refuses when I am already in prev and must be added", async () => {
    const prev = await nextOf(await first()); // already lists carol
    const list = await nextOf(prev, { members: prev.body.members });
    expect(await verifyStartingList(list, prev, teamKey, { checkedAdmin, me: me(carol), mustAddMe: true })).toEqual({
      ok: false,
      reason: "not_added",
    });
  });

  it("fails closed when I must be added but there is no previous list", async () => {
    const list = await first();
    expect(await verifyStartingList(list, null, teamKey, { checkedAdmin, me: me(bob), mustAddMe: true })).toEqual({
      ok: false,
      reason: "not_added",
    });
  });

  it("refuses a list or previous list with duplicate or unsorted members", async () => {
    const prev = await first();
    const dup = await rawNext(prev, [member(alice, "admin"), member(bob, "member"), member(bob, "admin")]);
    expect(await verifyStartingList(dup, null, teamKey, { checkedAdmin, me: me(bob), mustAddMe: false })).toEqual({ ok: false, reason: "members" });
    const badPrev = rawSigned({ ...prev.body, members: [member(bob, "member"), member(alice, "admin")] }, alice.sign);
    const list = await nextOf(badPrev);
    expect(await verifyStartingList(list, badPrev, teamKey, { checkedAdmin, me: me(carol), mustAddMe: true })).toEqual({ ok: false, reason: "members" });
  });

  it("still runs the step checks against prev", async () => {
    const prev = await first();
    const list = await nextOf(prev, { seq: 5 });
    expect(await verifyStartingList(list, prev, teamKey, { checkedAdmin, me: me(carol), mustAddMe: true })).toEqual({ ok: false, reason: "seq" });
  });

  it("refuses a bad signature without prev", async () => {
    const list = await first();
    const bad = { ...list, sig: toB64url(new Uint8Array(64)) };
    expect(await verifyStartingList(bad, null, teamKey, { checkedAdmin, me: me(bob), mustAddMe: false })).toEqual({ ok: false, reason: "signature" });
  });
});

describe("encryptSignedRoster / decryptAnyRoster", () => {
  const ref = { teamId: TEAM, keyVersion: 1 };
  it("round-trips a signed roster", async () => {
    const r = await first();
    expect(await decryptAnyRoster(teamKey, ref, await encryptSignedRoster(teamKey, ref, r))).toEqual(r);
  });

  it("refuses seq above 2^53 and zero values", async () => {
    const r = await first();
    const ref = { teamId: TEAM, keyVersion: 1 };
    for (const body of [{ ...r.body, seq: 2 ** 53 + 2 }, { ...r.body, seq: 0 }, { ...r.body, keyVersion: 0 }]) {
      const bad = { ...r, body };
      await expect(encryptSignedRoster(teamKey, ref, bad)).rejects.toThrow();
      const enc = await encrypt(teamKey, utf8(JSON.stringify(bad)), teamRosterAad(ref));
      await expect(decryptAnyRoster(teamKey, ref, enc)).rejects.toBeInstanceOf(DecryptError);
    }
  });

  it("still opens an old v1 roster from the team vectors", async () => {
    const v = teamVectors;
    const vref = { teamId: v.teamId, keyVersion: v.keyVersion };
    const hex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
    expect(await decryptAnyRoster(hex(v.teamKeyHex), vref, v.rosterEnc)).toEqual(v.roster);
  });
});

describe("frozen vectors", () => {
  const hex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
  it("reproduce sig, keyCommit and rosterHash", async () => {
    const v = vectors;
    const sign = { publicKey: ed25519.getPublicKey(hex(v.signSeedHex)), privateKey: hex(v.signSeedHex) };
    const tk = hex(v.teamKeyHex);
    const r = await signRoster(v.unsigned as Parameters<typeof signRoster>[0], tk, sign);
    expect(r.body.keyCommit).toBe(v.signed.body.keyCommit);
    expect(r.sig).toBe(v.signed.sig);
    expect(r).toEqual(v.signed);
    expect(new TextDecoder().decode(canonicalJson(v.signed.body))).toBe(v.canonicalBody);
    expect(await rosterHash(v.signed as SignedRoster)).toBe(v.rosterHash);
    expect(r.body.keyCommit).toBe(await teamKeyAnchor(tk, { teamId: v.unsigned.teamId, keyVersion: v.unsigned.keyVersion }));
    expect(fromB64url(r.sig).length).toBe(64);
  });

  it("reproduces the unicode vector (pins another platform's serializer)", async () => {
    const v = vectors.unicode;
    const sign = { publicKey: ed25519.getPublicKey(hex(v.signSeedHex)), privateKey: hex(v.signSeedHex) };
    const r = await signRoster(v.unsigned as Parameters<typeof signRoster>[0], hex(vectors.teamKeyHex), sign);
    expect(r).toEqual(v.signed);
    expect(new TextDecoder().decode(canonicalJson(v.signed.body))).toBe(v.canonicalBody);
    expect(await rosterHash(v.signed as SignedRoster)).toBe(v.rosterHash);
  });

  it("canonicalJson refuses values outside the documented form", () => {
    for (const bad of [1.5, NaN, Infinity, undefined, { a: undefined }, 2 ** 53 + 2]) {
      expect(() => canonicalJson(bad)).toThrow();
    }
  });
});
