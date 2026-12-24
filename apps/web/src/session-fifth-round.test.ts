import { beforeEach, describe, expect, it, vi } from "vitest";
import { newItemPayload } from "@vault/core";
import { IdbStorage } from "./idb-storage";
import { LAST_USER_KEY, Session } from "./session";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-24, fifth round: the account record can be used to guess the master password offline, so a
// sign-out in one tab must not have another tab write it back.
type Server = Awaited<ReturnType<typeof fakeServer>>;
let n = 0;

beforeEach(() => {
  installFastArgon2();
  localStorage.clear();
});

async function tab(server: Server, storage: IdbStorage) {
  const events = new EventTarget();
  const s = new Session({ storage, local: localStorage, fetch: server.fetch as unknown as typeof fetch, baseUrl: "", signedRosters: false, events });
  await s.ready;
  return { s, events };
}
const signIn = async (s: Session, server: Server) => s.completeLogin(await s.prepareLogin("a@example.com", server.password));

/** Two tabs of one browser; `storage` is the first tab's. */
async function twoTabs() {
  const server = await fakeServer();
  const db = `fifth-round-${n++}`;
  const storage = new IdbStorage(db);
  const one = await tab(server, storage);
  await signIn(one.s, server);
  await one.s.syncAndWait();
  const two = await tab(server, new IdbStorage(db));
  /** The second tab signs out, and the first hears of it as a browser tells it. */
  const signOutElsewhere = async () => {
    const oldValue = localStorage.getItem(LAST_USER_KEY);
    await two.s.logout(() => true);
    expect(localStorage.getItem(LAST_USER_KEY)).toBeNull();
    one.events.dispatchEvent(new StorageEvent("storage", { key: LAST_USER_KEY, oldValue, newValue: null }));
  };
  return { server, storage, one: one.s, two: two.s, signOutElsewhere };
}

/** Holds the first call of `storage[method]` for which `when` holds; `reached` resolves when it is waiting. */
function hold(storage: IdbStorage, method: "save" | "putAccount", when: () => boolean = () => true) {
  let release!: () => void;
  let arrived!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (arrived = r));
  const real = storage[method].bind(storage) as (...a: unknown[]) => Promise<void>;
  vi.spyOn(storage, method).mockImplementation((async (...a: unknown[]) => {
    if (when()) {
      arrived();
      await wait;
    }
    return real(...a);
  }) as never);
  return { reached, release };
}
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("a sign-out in another tab", () => {
  it.each(["save", "putAccount"] as const)("during a re-encryption leaves nothing behind (held at %s)", async (method) => {
    const { server, storage, one, two, signOutElsewhere } = await twoTabs();
    const h = hold(storage, method, () => !!server.state.rotated);
    const run = one.rotateAccountKey(server.password).catch(() => undefined);
    await h.reached;
    await signOutElsewhere();
    h.release();
    await run;
    await settle();
    expect(one.state()).toMatchObject({ phase: "anon", userId: null });
    expect(await storage.getAccount(USER_ID)).toBeNull();
    expect(await storage.listSpaces(USER_ID)).toEqual([]);
    one.dispose();
    two.dispose();
  });

  it("during a save leaves no vault behind", async () => {
    const { storage, one, two, signOutElsewhere } = await twoTabs();
    const h = hold(storage, "save");
    void one.vault!.saveItem(null, newItemPayload({ name: "Late" }), null).catch(() => undefined);
    await h.reached;
    await signOutElsewhere();
    h.release();
    await settle();
    expect(await storage.getAccount(USER_ID)).toBeNull();
    expect(await storage.listSpaces(USER_ID)).toEqual([]);
    one.dispose();
    two.dispose();
  });

  it("and a new sign-in there as the same user keeps what that one stored", async () => {
    const { server, storage, one, two, signOutElsewhere } = await twoTabs();
    const h = hold(storage, "save");
    void one.vault!.saveItem(null, newItemPayload({ name: "Late" }), null).catch(() => undefined);
    await h.reached;
    await signOutElsewhere();
    await signIn(two, server);
    h.release();
    await settle();
    expect(await storage.getAccount(USER_ID)).not.toBeNull();
    one.dispose();
    two.dispose();
  });

  it("a session the server ended keeps this device's copy, as before", async () => {
    const { storage, one, two } = await twoTabs();
    (one as unknown as { signedOutByServer(): void }).signedOutByServer();
    await settle();
    expect(await storage.getAccount(USER_ID)).not.toBeNull();
    one.dispose();
    two.dispose();
  });
});
