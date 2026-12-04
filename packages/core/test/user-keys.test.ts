import { describe, expect, it } from "vitest";
import { DecryptError, createUserKeys, generateKey, generateKeyPair, openUserKeys, toB64url, wrapKey, utf8 } from "../src/index.js";

describe("user keys", () => {
  it("createUserKeys -> openUserKeys round-trips", async () => {
    const ak = generateKey();
    const { upload, keys } = await createUserKeys(ak);
    const opened = await openUserKeys(ak, upload);
    expect(opened.publicKey).toEqual(keys.publicKey);
    expect(opened.privateKey).toEqual(keys.privateKey);
  });

  it("rejects a mismatched public key", async () => {
    const ak = generateKey();
    const { upload } = await createUserKeys(ak);
    const other = toB64url(generateKeyPair().publicKey);
    await expect(openUserKeys(ak, { ...upload, publicKey: other })).rejects.toBeInstanceOf(DecryptError);
  });

  it("rejects the wrong account key and a wrong AAD", async () => {
    const ak = generateKey();
    const { upload, keys } = await createUserKeys(ak);
    await expect(openUserKeys(generateKey(), upload)).rejects.toBeInstanceOf(DecryptError);
    const badAad = await wrapKey(ak, keys.privateKey, utf8("other"));
    await expect(openUserKeys(ak, { publicKey: upload.publicKey, privateKeyEnc: badAad })).rejects.toBeInstanceOf(DecryptError);
  });
});
