import { beforeEach, describe, expect, it } from "vitest";
import { createSignKeys, fromB64url, generateKey, signEncryptionKey } from "@vault/core";
import { IdbStorage } from "./idb-storage";
import { Session } from "./session";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-26, tenth round, finding 1: a sign-in only refused an answer without the signing key this device had,
// not one with somebody else's.
beforeEach(() => {
  installFastArgon2();
});

describe("a device whose stored record has the account's own signing key", () => {
  it("refuses a signing key that isn't the account's at its next sign-in, every time", async () => {
    const server = await fakeServer();
    const storage = new IdbStorage(`tenth-${Math.random()}`);
    const s = new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "" });
    await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
    await s.syncAndWait();
    const had = (await storage.getAccount(USER_ID))!.keys!;
    expect(had.signPublicKey).toBeTruthy();
    s.dispose();

    const theirs = await createSignKeys(generateKey());
    server.state.keys = {
      publicKey: had.publicKey,
      privateKeyEnc: had.privateKeyEnc,
      ...theirs.upload,
      keySig: signEncryptionKey(theirs.keys, USER_ID, fromB64url(had.publicKey)),
    };
    const again = new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "" });
    for (let i = 0; i < 2; i++) {
      await expect(again.prepareLogin("a@example.com", server.password).then((p) => again.completeLogin(p))).rejects.toMatchObject({ code: "sign_key_mismatch" });
      expect(again.state().phase).not.toBe("unlocked");
      expect((await storage.getAccount(USER_ID))!.keys!.signPublicKey).toBe(had.signPublicKey);
    }
    again.dispose();
  });
});
