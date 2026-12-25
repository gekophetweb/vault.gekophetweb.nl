import { beforeEach, describe, expect, it } from "vitest";
import { createSignKeys, generateKey, generateKeyPair, newItemPayload, signEncryptionKey } from "@vault/core";
import { IdbStorage } from "./idb-storage";
import { Session } from "./session";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-25, ninth round, finding 1.
beforeEach(() => {
  installFastArgon2();
});
type Server = Awaited<ReturnType<typeof fakeServer>>;
const newSession = (server: Server, storage = new IdbStorage(`ninth-${Math.random()}`)) => new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "" });
const login = async (s: Session, password: string) => s.completeLogin(await s.prepareLogin("a@example.com", password));

describe("a signing key someone else stored on the account", () => {
  it("doesn't keep the owner out, and they replace it with the master password", async () => {
    const server = await fakeServer();
    const first = newSession(server);
    await login(first, server.password);
    await first.vault!.saveItem(null, newItemPayload({ name: "Bank" }), null);
    await first.syncAndWait();
    first.dispose();
    const { publicKey, privateKeyEnc } = server.state.keys!;
    const theirs = await createSignKeys(generateKey());
    server.state.keys = { publicKey, privateKeyEnc, ...theirs.upload, keySig: signEncryptionKey(theirs.keys, USER_ID, generateKeyPair().publicKey) };

    const storage = new IdbStorage(`ninth-${Math.random()}`);
    const s = newSession(server, storage);
    await login(s, server.password);
    await s.syncAndWait();
    expect(s.vault!.items().map((i) => i.payload.name)).toEqual(["Bank"]);
    expect(s.account!.signKeyNotOurs()).toBe(true);
    expect(() => s.account!.signKeys()).toThrow(expect.objectContaining({ code: "sign_key_mismatch" }));

    const { authKey, accountKey } = await s.confirmPassword(server.password);
    await s.replaceSignKey({ authKey }, accountKey);
    expect(s.account!.signKeyNotOurs()).toBe(false);
    expect(s.account!.signKeys().privateKey.length).toBeGreaterThan(0);
    expect(server.state.keys!.signPublicKey).not.toBe(theirs.upload.signPublicKey);
    // Kept on the device: it opens again from what is cached.
    s.lock();
    await s.unlock(server.password);
    expect(s.account!.signKeyNotOurs()).toBe(false);
    s.dispose();
  });
});
