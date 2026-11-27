import { beforeEach, describe, expect, it } from "vitest";
import { newItemPayload } from "@vault/core";
import { VaultLockedError } from "@vault/vault-client";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";
import { signedIn } from "./test/render";

beforeEach(() => {
  installFastArgon2();
});

describe("wipeLocal", () => {
  it("waits for a cache save queued before the wipe, so it can't recreate the slot", async () => {
    const server = await fakeServer();
    const { session, storage } = await signedIn(server);
    const realSave = storage.save.bind(storage);
    storage.save = async (...a) => {
      await new Promise((r) => setTimeout(r, 60)); // a slow save, still running at the wipe
      return realSave(...a);
    };
    const userId = session.pauseBackground();
    // Settled at once into a value, so the rejection is never left unhandled while the wipe runs.
    const saved = session.vault!.saveItem(null, newItemPayload({ name: "Late" }), null).then(
      () => null,
      (e: unknown) => e,
    );
    // A 401 elsewhere already dropped the session (and `session.vault`) before the wipe runs.
    (session as unknown as { signedOutByServer(): void }).signedOutByServer();
    expect(session.vault).toBeNull();
    await session.wipeLocal(userId);
    // The vault locked under the save: it is queued (ciphertext) but reports VaultLockedError.
    expect(await saved).toBeInstanceOf(VaultLockedError);
    expect(await storage.load(USER_ID)).toBeNull();
    expect(await storage.getAccount(USER_ID)).toBeNull();
    session.dispose();
  });
});
