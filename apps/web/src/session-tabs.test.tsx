import { beforeEach, describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { newItemPayload } from "@vault/core";
import { OTHER_TAB_NOTICE } from "./App";
import { IdbStorage } from "./idb-storage";
import { Session, type WriterLocks } from "./session";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";
import { renderAt } from "./test/render";

/** navigator.locks for one browser profile: exclusive locks, ifAvailable answers null when taken. */
class FakeLocks implements WriterLocks {
  readonly held = new Set<string>();
  async request(name: string, _o: { mode: "exclusive"; ifAvailable: true }, cb: (lock: unknown) => Promise<void> | void) {
    if (this.held.has(name)) return cb(null);
    this.held.add(name);
    try {
      return await cb({ name, mode: "exclusive" });
    } finally {
      this.held.delete(name);
    }
  }
}

type Server = Awaited<ReturnType<typeof fakeServer>>;

/** One tab: its own Session over the profile's shared IndexedDB and lock manager. */
function tab(server: Server, dbName: string, locks: FakeLocks) {
  const storage = new IdbStorage(dbName);
  let saves = 0;
  const realSave = storage.save.bind(storage);
  storage.save = async (...a) => {
    saves++;
    return realSave(...a);
  };
  const session = new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "", locks });
  return { session, storage, saves: () => saves };
}

const login = async (s: Session, server: Server) => {
  await s.ready;
  await s.completeLogin(await s.prepareLogin("a@example.com", server.password));
};

const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  installFastArgon2();
});

describe("single writer per user (two tabs)", () => {
  it("the second tab shows the notice, opens no vault and never saves the cache", async () => {
    const server = await fakeServer();
    const locks = new FakeLocks();
    const db = `tabs-${Math.random()}`;
    const first = tab(server, db, locks);
    await login(first.session, server);
    expect(first.session.state().phase).toBe("unlocked");
    expect(locks.held.has(`vault:${USER_ID}`)).toBe(true);

    const second = tab(server, db, locks);
    await login(second.session, server);
    expect(second.session.inOtherTab()).toBe(true);
    expect(second.session.vault).toBeNull();
    expect(second.session.state().phase).not.toBe("unlocked");
    renderAt(second.session, "/vault");
    expect(await screen.findByText(OTHER_TAB_NOTICE)).toBeTruthy();

    // The first tab keeps working; the second still writes nothing.
    await first.session.vault!.saveItem(null, newItemPayload({ name: "From tab 1" }), null);
    await first.session.vault!.idle();
    await settle();
    expect(second.saves()).toBe(0);
    first.session.dispose();
    second.session.dispose();
  });

  it("lock releases the lock and unlock takes it again; logout releases it", async () => {
    const server = await fakeServer();
    const locks = new FakeLocks();
    const first = tab(server, `tabs-${Math.random()}`, locks);
    await login(first.session, server);
    const id = await first.session.vault!.saveItem(null, newItemPayload({ name: "Kept" }), null);
    first.session.lock();
    await settle();
    expect(locks.held.size).toBe(0);
    await first.session.unlock(server.password);
    expect(first.session.state().phase).toBe("unlocked");
    expect(locks.held.size).toBe(1);
    expect(first.session.vault!.items().map((i) => i.id)).toEqual([id]);
    await first.session.logout(() => true);
    await settle();
    expect(locks.held.size).toBe(0);
  });
});
