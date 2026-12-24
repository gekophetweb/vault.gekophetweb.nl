import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ApiError } from "@vault/api-client";
import { newItemPayload } from "@vault/core";
import { VaultLockedError } from "@vault/vault-client";
import { AppRoutes } from "../App";
import { IdbStorage } from "../idb-storage";
import { AUTO_LOCK_KEY, Session } from "../session";
import { SessionProvider } from "../session-context";
import { USER_ID, fakeServer, installFastArgon2 } from "../test/fake-server";
import { decodeQrImage } from "../qr";
import { APP_VERSION } from "../version";
import { sharedTeam, teamWorld } from "../test/teams";

// jsdom has no canvas: the image decode is stubbed here and covered with real pixels in qr.test.ts.
vi.mock("../qr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../qr")>()),
  decodeQrImage: vi.fn(),
}));

type Server = Awaited<ReturnType<typeof fakeServer>>;

function renderAt(session: Session, path: string) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionProvider session={session}>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

async function signedIn(server: Server) {
  const session = new Session({
    storage: new IdbStorage(`app-${Math.random()}`),
    local: localStorage,
    fetch: server.fetch,
    baseUrl: "",
  });
  await session.ready;
  await session.completeLogin(await session.prepareLogin("a@example.com", server.password));
  return session;
}

let argon: { n: number };
beforeEach(() => {
  argon = installFastArgon2();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("app flows", () => {
  it("idle auto-lock in the vault lands on /unlock and no item data stays on screen", async () => {
    localStorage.setItem(AUTO_LOCK_KEY, "1");
    const server = await fakeServer();
    const session = await signedIn(server);
    const id = await session.vault!.saveItem(null, newItemPayload({ name: "Bank", username: "alice" }), null);

    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderAt(session, `/vault/item/${id}`);
    expect(await screen.findByDisplayValue("alice")).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });
    expect(await screen.findByRole("heading", { name: "Unlock your vault" })).toBeTruthy();
    expect(session.state().phase).toBe("locked");
    expect(screen.queryByDisplayValue("alice")).toBeNull();
    expect(screen.queryByText("Bank")).toBeNull();
    expect(document.body.textContent).not.toContain("alice");
    session.dispose();
  });

  it("idle auto-lock also runs on a page outside the vault, such as the email confirmation", async () => {
    localStorage.setItem(AUTO_LOCK_KEY, "1");
    const server = await fakeServer();
    const session = await signedIn(server);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderAt(session, "/verify?token=abc");
    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });
    expect(session.state().phase).toBe("locked");
    session.dispose();
  });

  it("the item editor saves a new item", async () => {
    const server = await fakeServer();
    const session = await signedIn(server);
    const user = userEvent.setup();
    renderAt(session, "/vault/new");
    await user.type(await screen.findByLabelText("Name"), "Mail");
    await user.type(screen.getByLabelText("Username"), "bob");
    await user.type(screen.getByLabelText("Password"), "pw-123");
    await user.click(screen.getByRole("button", { name: "Save item" }));
    await waitFor(() => expect(session.vault!.items().map((i) => i.payload.name)).toEqual(["Mail"]));
    const saved = session.vault!.items()[0]!;
    expect(saved.payload).toMatchObject({ username: "bob", password: "pw-123" });
    expect(await screen.findByRole("button", { name: "Save changes" })).toBeTruthy();
    session.dispose();
  });

  it("the item editor loads a two-factor secret from an uploaded QR image", async () => {
    const server = await fakeServer();
    const session = await signedIn(server);
    const user = userEvent.setup();
    const decode = vi.mocked(decodeQrImage);
    renderAt(session, "/vault/new");
    await user.type(await screen.findByLabelText("Name"), "Mail");
    const file = new File(["png"], "qr.png", { type: "image/png" });

    decode.mockResolvedValueOnce("https://example.com");
    await user.upload(screen.getByLabelText("QR code image"), file);
    expect((await screen.findByRole("alert")).textContent).toContain("isn't a two-factor setup code");

    decode.mockResolvedValueOnce("otpauth://totp/Mail:bob?secret=JBSWY3DPEHPK3PXP&issuer=Mail");
    await user.upload(screen.getByLabelText("QR code image"), file);
    expect(await screen.findByText("Two-factor code")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Save item" }));
    await waitFor(() => expect(session.vault!.items()).toHaveLength(1));
    expect(session.vault!.items()[0]!.payload.totp).toMatchObject({ secret: "JBSWY3DPEHPK3PXP", issuer: "Mail", label: "bob" });
    session.dispose();
  });

  it("the header shows the release version", async () => {
    const server = await fakeServer();
    const session = await signedIn(server);
    renderAt(session, "/vault");
    const banner = await screen.findByRole("banner");
    expect(APP_VERSION).toMatch(/\S/);
    expect(within(banner).getByText(APP_VERSION).getAttribute("title")).toBe("Version");
    session.dispose();
  });

  it("the No folder view lists only items outside any folder", async () => {
    const server = await fakeServer();
    const session = await signedIn(server);
    const vault = session.vault!;
    const work = await vault.saveFolder(null, "Work", null);
    await vault.saveItem(null, newItemPayload({ name: "Loose" }), null);
    await vault.saveItem(null, newItemPayload({ name: "Filed" }), work);
    const user = userEvent.setup();
    renderAt(session, "/vault");
    const view = await screen.findByRole("button", { name: "No folder 1" });
    await user.click(view);
    expect(await screen.findByRole("heading", { name: "No folder" })).toBeTruthy();
    expect(screen.getByText("Loose")).toBeTruthy();
    expect(screen.queryByText("Filed")).toBeNull();
    session.dispose();
  });

  it("the Menu button opens the sidebar drawer, which closes on a pick, the backdrop or Escape", async () => {
    const server = await fakeServer();
    const session = await signedIn(server);
    const user = userEvent.setup();
    const { container } = renderAt(session, "/vault");
    const menu = await screen.findByRole("button", { name: "Menu" });
    const sidebar = container.querySelector("#sidebar")!;
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(sidebar.classList.contains("open")).toBe(false);

    await user.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    expect(sidebar.classList.contains("open")).toBe(true);
    // Picking a view navigates, also when it is the view already shown, and closes the drawer.
    await user.click(screen.getByRole("button", { name: /^All items/ }));
    expect(menu.getAttribute("aria-expanded")).toBe("false");

    await user.click(menu);
    await user.click(container.querySelector(".nav-backdrop")!);
    expect(menu.getAttribute("aria-expanded")).toBe("false");

    await user.click(menu);
    await user.keyboard("{Escape}");
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".nav-backdrop")).toBeNull();
    session.dispose();
  });

  it("a folder view lists its subfolders' items too, under their folder, which collapses on click", async () => {
    const server = await fakeServer();
    const session = await signedIn(server);
    const vault = session.vault!;
    const work = await vault.saveFolder(null, "Work", null);
    const banking = await vault.saveFolder(null, "Banking", work);
    await vault.saveFolder(null, "Elsewhere", null);
    await vault.saveItem(null, newItemPayload({ name: "Intranet" }), work);
    await vault.saveItem(null, newItemPayload({ name: "Bank" }), banking);
    await vault.saveItem(null, newItemPayload({ name: "Loose" }), null);
    const user = userEvent.setup();
    renderAt(session, `/vault?folder=${work}`);
    expect(await screen.findByRole("heading", { name: "Work" })).toBeTruthy();
    expect(screen.getByText("Intranet")).toBeTruthy();
    expect(screen.getByText("Bank")).toBeTruthy();
    expect(screen.queryByText("Loose")).toBeNull();
    const sub = screen.getByRole("button", { name: "Banking 1" });
    expect(sub.closest("ul")?.className).toBe("item-list");
    // Clicking the subfolder folds it away; the folder view stays.
    await user.click(sub);
    expect(sub.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Bank")).toBeNull();
    expect(screen.getByRole("heading", { name: "Work" })).toBeTruthy();
    expect(screen.getByText("Intranet")).toBeTruthy();
    await user.click(sub);
    expect(screen.getByText("Bank")).toBeTruthy();
    session.dispose();
  });

  it("shows a notice when the item changes elsewhere, and saves built on the version it opened", async () => {
    const server = await fakeServer();
    const session = await signedIn(server);
    const vault = session.vault!;
    const id = await vault.saveItem(null, newItemPayload({ name: "Shop", username: "one" }), null);
    const opened = vault.items().find((i) => i.id === id)!;
    const user = userEvent.setup();
    renderAt(session, `/vault/item/${id}`);
    await screen.findByDisplayValue("one");
    expect(screen.queryByText(/changed on another device/i)).toBeNull();

    // Another tab (or a pull from another device) changes the item while the editor is open.
    await act(async () => {
      await vault.saveItem(id, newItemPayload({ name: "Shop", username: "remote" }), null);
    });
    expect(await screen.findByText(/changed on another device\. saving will keep both versions/i)).toBeTruthy();

    const save = vi.spyOn(vault, "saveItem");
    const username = screen.getByLabelText("Username");
    await user.clear(username);
    await user.type(username, "mine");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    const opts = save.mock.calls[0]![3];
    expect(opts?.builtOn?.version).toBe(opened.version);
    session.dispose();
  });

  it("an unlock that finds the account keys changed lands on sign in with the message", async () => {
    const server = await fakeServer();
    const storage = new IdbStorage(`app-${Math.random()}`);
    const first = new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "" });
    await first.completeLogin(await first.prepareLogin("a@example.com", server.password));
    first.dispose();
    // A cache from before keypairs existed, while another device already uploaded one.
    const { keys: _keys, ...legacy } = (await storage.getAccount(USER_ID))!;
    void _keys;
    await storage.putAccount(legacy);
    server.state.keysConflict = true;
    const session = new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "" });
    await session.ready;
    const user = userEvent.setup();
    renderAt(session, "/unlock");
    await user.type(await screen.findByLabelText("Master password"), server.password);
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByText("Your account keys changed on another device. Sign in again.")).toBeTruthy();
    session.dispose();
  });

  it("an unlock overtaken by a lock stays on the unlock screen without an error", async () => {
    const server = await fakeServer();
    const session = await signedIn(server);
    session.lock();
    vi.spyOn(session, "unlock").mockRejectedValue(new VaultLockedError());
    const user = userEvent.setup();
    renderAt(session, "/unlock");
    await user.type(await screen.findByLabelText("Master password"), server.password);
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(session.unlock).toHaveBeenCalled());
    expect(screen.getByRole("heading", { name: "Unlock your vault" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    session.dispose();
  });

  it("login asks for the TOTP code and signs in with a single Argon2 run", async () => {
    const server = await fakeServer({ totp: "246810" });
    const session = new Session({
      storage: new IdbStorage(`app-${Math.random()}`),
      local: localStorage,
      fetch: server.fetch,
      baseUrl: "",
    });
    await session.ready;
    argon.n = 0;
    const user = userEvent.setup();
    renderAt(session, "/login");
    await user.type(await screen.findByLabelText("Email"), "a@example.com");
    await user.type(screen.getByLabelText("Master password"), server.password);
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    const code = await screen.findByLabelText("Code from your authenticator app");
    expect(screen.getByRole("heading", { name: "Two-step verification" })).toBeTruthy();
    await user.type(code, "000000");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    await user.clear(code);
    await user.type(code, "246810");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByRole("heading", { name: "All items" })).toBeTruthy();
    expect(argon.n).toBe(1);
    const logins = server.state.requests.filter((r) => r.path === "/api/auth/login");
    expect(logins.map((l) => l.body.totpCode)).toEqual([undefined, "000000", "246810"]);
    expect(new Set(logins.map((l) => l.body.authKey)).size).toBe(1);
    fireEvent.keyDown(document); // activity, harmless
    session.dispose();
  });
});

describe("storage notices", () => {
  it("the banner tells the user to close other tabs while an upgrade is blocked, and to reload after one elsewhere", async () => {
    const { StorageNoticeBanner } = await import("../App");
    const { BLOCKED_NOTICE, RELOAD_NOTICE } = await import("../idb-storage");
    let notice: "blocked" | "reload" | null = null;
    const fns = new Set<() => void>();
    const storage = {
      notice: () => notice,
      subscribeNotice: (fn: () => void) => {
        fns.add(fn);
        return () => fns.delete(fn);
      },
    };
    const set = (n: typeof notice) => {
      notice = n;
      act(() => fns.forEach((fn) => fn()));
    };
    render(<StorageNoticeBanner storage={storage} />);
    expect(screen.queryByRole("alert")).toBeNull();
    set("blocked");
    expect(screen.getByRole("alert").textContent).toBe(BLOCKED_NOTICE);
    set("reload");
    expect(screen.getByRole("alert").textContent).toContain(RELOAD_NOTICE);
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    set(null);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("personal vaults in the vault shell", () => {
  const options = () => within(screen.getByLabelText("Space")).getAllByRole("option").map((o) => o.textContent);

  it("switcher lists My vault, then personal vaults, then teams", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Ops");
    await w.session.account!.createVault("Zeta");
    await w.session.account!.createVault("Alpha");
    renderAt(w.session, "/vault");
    await screen.findByLabelText("Space");
    expect(options()).toEqual(["My vault", "Alpha", "Zeta", "Team: Ops", "All items"]);
    w.session.dispose();
  });

  it("New vault creates and switches to it", async () => {
    const w = await teamWorld();
    const user = userEvent.setup();
    renderAt(w.session, "/vault");
    await user.click(await screen.findByRole("button", { name: "New vault" }));
    await user.type(screen.getByLabelText("Vault name"), "Hobby");
    await user.click(screen.getByRole("button", { name: "Create vault" }));
    await waitFor(() => expect(w.session.account!.personalVaults().map((t) => t.name)).toEqual(["Hobby"]));
    const created = w.session.account!.personalVaults()[0]!;
    await waitFor(() => expect((screen.getByLabelText("Space") as HTMLSelectElement).value).toBe(created.id));
    expect(await screen.findByRole("link", { name: "Vault settings" })).toBeTruthy();
    w.session.dispose();
  });

  it("the limit error on New vault shows the limit message", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.account!, "createVault").mockRejectedValue(new ApiError("limit", "Team limit reached", 400));
    const user = userEvent.setup();
    renderAt(w.session, "/vault");
    await user.click(await screen.findByRole("button", { name: "New vault" }));
    await user.type(screen.getByLabelText("Vault name"), "Hobby");
    await user.click(screen.getByRole("button", { name: "Create vault" }));
    expect((await screen.findByRole("alert")).textContent).toContain("You've reached the limit of 20 teams and vaults.");
    w.session.dispose();
  });

  it('banner shows "N teams need your OK on this device" and its button opens the confirm list', async () => {
    const w = await teamWorld();
    for (const name of ["One", "Two"]) {
      const id = await w.b.createTeam(name);
      w.world.team(id).members.set(USER_ID, { role: "member", status: "accepted", wrappedTeamKey: null });
      await (await w.b.confirm(id, USER_ID)).commit();
    }
    await w.session.syncAndWait();
    const user = userEvent.setup();
    renderAt(w.session, "/vault");
    expect(await screen.findByText("2 teams need your OK on this device")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Review" }));
    const odd = within(await screen.findByRole("region", { name: "Added without an invite you accepted" }));
    await user.click(odd.getAllByRole("button", { name: "I know this team" })[0]!);
    expect(await screen.findByText("1 team needs your OK on this device")).toBeTruthy();
    w.session.dispose();
  });

  it("an unverified personal vault counts in the banner, and Review leads to where it is acknowledged", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const id = await account.createVault("Hobby");
    // This device never saw the vault being made (as when another device of the user added it).
    const internals = account as unknown as { known: Set<string>; view: unknown };
    internals.known.delete(id);
    internals.view = null;
    expect(account.team(id)!.unverified).toBe(true);
    expect(account.team(id)!.kind).toBe("personal");
    const user = userEvent.setup();
    renderAt(w.session, "/vault");
    expect(await screen.findByText("1 team needs your OK on this device")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Review" }));
    const odd = within(await screen.findByRole("region", { name: "Added without an invite you accepted" }));
    expect(odd.getByText("Hobby")).toBeTruthy();
    await user.click(odd.getByRole("button", { name: "I know this team" }));
    await waitFor(() => expect(screen.queryByText(/needs? your OK on this device/)).toBeNull());
    expect(account.team(id)!.unverified).toBe(false);
    expect(within(screen.getByLabelText("Space")).getByText("Hobby")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Your teams" })).queryByText("Hobby")).toBeNull();
    w.session.dispose();
  });

  it("no banner when every team is confirmed here", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Ops");
    renderAt(w.session, "/vault");
    await screen.findByLabelText("Space");
    expect(screen.queryByText(/need.* your OK on this device/)).toBeNull();
    w.session.dispose();
  });
});
