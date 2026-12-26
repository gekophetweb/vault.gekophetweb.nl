import { beforeEach, expect, it } from "vitest";
import { createSignKeys, fromB64url, generateKey, signEncryptionKey } from "@vault/core";
import { ExtensionSession } from "./session";
import { IdbStorage } from "./storage/idb";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-26, tenth round, finding 1: a sign-in only refused an answer without the signing key this device had,
// not one with somebody else's.
beforeEach(() => void installFastArgon2());

it("a browser that had the account's own signing key refuses another one at its next sign-in", async () => {
  const server = await fakeServer();
  const storage = new IdbStorage("ext-tenth-sign-key");
  const s = new ExtensionSession({ storage, fetch: server.fetch, deviceName: "Chrome extension" });
  await s.ready;
  await s.signIn("a@example.com", server.password);
  await s.account()!.personal.idle();
  const had = (await storage.getAccount(USER_ID))!.keys!;
  expect(had.signPublicKey).toBeTruthy();
  const theirs = await createSignKeys(generateKey());
  server.state.keys = { publicKey: had.publicKey, privateKeyEnc: had.privateKeyEnc, ...theirs.upload, keySig: signEncryptionKey(theirs.keys, USER_ID, fromB64url(had.publicKey)) };
  await s.lock();
  await expect(s.signIn("a@example.com", server.password)).rejects.toMatchObject({ code: "sign_key_mismatch" });
  expect(s.state().phase).not.toBe("unlocked");
  expect((await storage.getAccount(USER_ID))!.keys!.signPublicKey).toBe(had.signPublicKey);
}, 20_000);
