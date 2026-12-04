// Frozen on-disk / on-wire format vectors.
//
// Changing any value in test-vectors/formats.json means existing user data no longer
// decrypts. Never regenerate it to make a failing test pass: fix the code instead.
// This file only DECRYPTS the frozen ciphertexts with the public API; it never encrypts.
import { describe, expect, it } from "vitest";
import formats from "../test-vectors/formats.json";
import {
  decryptFolderName,
  decryptItem,
  deriveRecoveryAuth,
  formatRecoveryKey,
  openAccountKey,
  parseRecoveryKey,
  recoverAccount,
} from "../src/index.js";

const hex = (s: string): Uint8Array => new Uint8Array((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));

describe("frozen format vectors", () => {
  it("account key wrap opens with the wrap key", async () => {
    const v = formats.accountKeyWrap;
    expect(await openAccountKey(hex(v.wrapKeyHex), v.wrappedAccountKey)).toEqual(hex(v.accountKeyHex));
  });

  it("recovery wrap opens with the recovery key string", async () => {
    const v = formats.recoveryWrap;
    expect(await recoverAccount(v.recoveryKey, v.wrappedAccountKeyRecovery)).toEqual(hex(v.accountKeyHex));
  });

  it("recovery key string format is stable", () => {
    const v = formats.recoveryWrap;
    expect(formatRecoveryKey(hex(v.recoveryBytesHex))).toBe(v.recoveryKey);
    expect(parseRecoveryKey(v.recoveryKey)).toEqual(hex(v.recoveryBytesHex));
  });

  it("item decrypts to the frozen payload", async () => {
    const v = formats.item;
    const payload = await decryptItem(hex(v.accountKeyHex), v.id, v.wrappedItemKey, v.payloadEnc);
    expect(payload).toEqual(JSON.parse(v.payloadJson));
    expect(payload.name).toBe("Bank \u2713");
  });

  it("folder name decrypts", async () => {
    const v = formats.folder;
    expect(await decryptFolderName(hex(v.accountKeyHex), v.id, v.nameEnc)).toBe(v.name);
  });
});

describe("frozen recovery-auth vector", () => {
  it("derives the frozen recoveryAuth from the recovery key", async () => {
    const v = formats.recoveryAuth;
    expect(await deriveRecoveryAuth(v.recoveryKey)).toBe(v.recoveryAuth);
  });
});
