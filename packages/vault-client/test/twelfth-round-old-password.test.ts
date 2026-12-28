import { describe, expect, it } from "vitest";
import { deriveLoginKeys, generateKey, newItemPayload, rewrapForNewPassword, type KdfParams } from "@vault/core";
import { MemoryStorage, OLD_PASSWORD_NEEDED, OLDER_KEY_COPY_MESSAGE, Vault, followKeyChange, personalCrypto, spaceApi, type KeyChangeAnswer } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

// Security audit 2026-12-27, twelfth round, finding 4: after a theft the owner changes the password and the key, on another device. This
// one was off and holds the only good copies, under a key that the new password doesn't open.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
const c = (n: number) => "A".repeat(n);
const JUNK = `v1.${c(16)}.${c(40)}`;

async function world(items: string[]) {
  const api = new FakeApi();
  const storage = new MemoryStorage();
  const [oldKey, newKey] = [generateKey(), generateKey()];
  const open = (key: Uint8Array) => Vault.open({ api: spaceApi(api as never, null), storage, userId: A, spaceId: "personal", crypto: personalCrypto(key) });
  const laptop = await open(oldKey);
  for (const name of items) await laptop.saveItem(null, newItemPayload({ name, password: "pw-" + name }), null);
  await laptop.sync();
  laptop.close();
  await laptop.idle();
  for (const [id, row] of api.itemRows) api.itemRows.set(id, { ...row, wrappedItemKey: JUNK, payloadEnc: JUNK, revision: ++api.revision });
  const cached = await rewrapForNewPassword(oldKey, "the password from before", FAST);
  /** Signs in with the new password, and what the user filled in as the old one. */
  const signIn = async (answer?: KeyChangeAnswer) => {
    const { wrapKey } = await deriveLoginKeys(answer?.previousPassword ?? "the new password", cached.salt, FAST);
    return followKeyChange({ storage, userId: A, cached, change: "newer", answer, wrapKeys: [generateKey(), wrapKey], accountKey: newKey, keyIds: [] });
  };
  return { storage, signIn, open: () => open(newKey) };
}

describe("a sign-in after both the password and the key changed elsewhere", () => {
  it("asks for the old password before it lets go of the items here, and changes nothing until then", async () => {
    const { storage, signIn } = await world(["Bank", "Mail"]);
    const before = storage.snapshot(A);
    await expect(signIn()).rejects.toMatchObject({ code: OLD_PASSWORD_NEEDED, message: expect.stringContaining("2 items") });
    await expect(signIn({ previousPassword: "not that one" })).rejects.toMatchObject({ code: OLD_PASSWORD_NEEDED, message: expect.stringContaining("isn't the master password") });
    expect(storage.snapshot(A)).toEqual(before);
  });

  it("with the old password, the good copies wait for the user", async () => {
    const { signIn, open } = await world(["Bank", "Mail"]);
    await signIn({ previousPassword: "the password from before" });
    const v = await open();
    await v.sync();
    expect(v.items().map((i) => i.payload.password).sort()).toEqual(["pw-Bank", "pw-Mail"]);
    expect(v.rejected().map((r) => r.message)).toEqual([OLDER_KEY_COPY_MESSAGE, OLDER_KEY_COPY_MESSAGE]);
  });

  it("goes on without them when the user says so", async () => {
    const { storage, signIn } = await world(["Bank"]);
    expect(await signIn({ discardChanges: true })).toMatchObject({ lost: 0, unchecked: true });
    expect(storage.snapshot(A)!.items).toEqual([]);
  });

  it("asks nothing when this device holds nothing", async () => {
    const { signIn } = await world([]);
    expect(await signIn()).toMatchObject({ lost: 0 });
  });
});
