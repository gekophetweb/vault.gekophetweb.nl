import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSignKeys, fromB64url, generateKey, signEncryptionKey } from "@vault/core";
import { FileSettings } from "./platform/settings";
import { MobileSession } from "./session";
import { FileVaultStorage } from "./storage";
import { FakeSecrets } from "./test/fake-secrets";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";
import { NodeFs } from "./test/node-fs";

// Security review 2026-12-26, tenth round, finding 1: a sign-in only refused an answer without the signing key this device had,
// not one with somebody else's.
let dir: string;
beforeEach(async () => {
  installFastArgon2();
  dir = await mkdtemp(join(tmpdir(), "tenth-round-"));
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

it("a phone that had the account's own signing key refuses another one at its next sign-in", async () => {
  const server = await fakeServer();
  const fs = new NodeFs();
  const storage = new FileVaultStorage(fs, join(dir, "vault"));
  const settings = new FileSettings(fs, join(dir, "settings.json"));
  const s = new MobileSession({ storage, secrets: new FakeSecrets(), settings, deviceName: "Pixel 8", allowDevHttp: false, fetch: server.fetch as unknown as typeof globalThis.fetch });
  await s.ready;
  await s.signIn("a@example.com", server.password);
  await s.account()!.sync();
  const had = (await storage.getAccount(USER_ID))!.keys!;
  expect(had.signPublicKey).toBeTruthy();
  const theirs = await createSignKeys(generateKey());
  server.state.keys = { publicKey: had.publicKey, privateKeyEnc: had.privateKeyEnc, ...theirs.upload, keySig: signEncryptionKey(theirs.keys, USER_ID, fromB64url(had.publicKey)) };
  await s.lock();
  await expect(s.signIn("a@example.com", server.password)).rejects.toMatchObject({ code: "sign_key_mismatch" });
  expect(s.state().phase).not.toBe("unlocked");
  expect((await storage.getAccount(USER_ID))!.keys!.signPublicKey).toBe(had.signPublicKey);
}, 20_000);
