import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { importEncrypted, newItemPayload, rewrapForNewPassword } from "@vault/core";
import type { DecryptedFolder } from "@vault/vault-client";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { buildTree, findFolder, folderOptions, FolderTree, subtreeIds } from "../components/FolderTree";
import { IdbStorage } from "../idb-storage";
import { RECOVERED_KEY_UNSEEN, Session } from "../session";
import { SessionProvider } from "../session-context";
import { USER_ID, fakeServer, installFastArgon2 } from "../test/fake-server";
import { renderAt, signedIn } from "../test/render";
import { sharedTeam, teamWorld } from "../test/teams";
import { ExportPage } from "./export";

// Security review 2026-12-23, third round.
beforeEach(() => {
  installFastArgon2();
  localStorage.clear();
});

const STRONG = "violet tractor moonlit harbor 42";
const until = () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  return { gate, open };
};

describe("export (M5, L6)", () => {
  async function teamExport() {
    const w = await teamWorld();
    const team = await sharedTeam(w, "Ops / Night", "admin");
    await w.session.account!.team(team)!.vault.saveItem(null, newItemPayload({ name: "Router" }), null);
    await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Mine" }), null);
    await w.session.syncAndWait();
    const download = vi.fn();
    const user = userEvent.setup();
    const page = render(
      <SessionProvider session={w.session}>
        <MemoryRouter initialEntries={[`/vault/export?space=${team}`]}>
          <ExportPage download={download} />
        </MemoryRouter>
      </SessionProvider>,
    );
    await user.click(screen.getByRole("radio", { name: "Export this team" }));
    return { w, team, download, user, page };
  }

  it("a team that can't be exported any more stops the export: no switch to My vault with the typed password", async () => {
    const { w, team, download, user } = await teamExport();
    await user.type(screen.getByLabelText("Export password"), STRONG);
    await user.type(screen.getByLabelText("Repeat export password"), STRONG);
    await w.b.setRole(team, USER_ID, "member");
    await act(() => w.session.syncAndWait());
    expect((await screen.findByRole("alert")).textContent).toContain("Ops / Night");
    expect(screen.getByLabelText<HTMLInputElement>("Export password").value).toBe("");
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Download encrypted export of My vault" });
    expect(button.disabled).toBe(true);
    expect(download).not.toHaveBeenCalled();
    w.session.dispose();
  });

  it("names the team in the button, the message and the file name", async () => {
    const { w, download, user } = await teamExport();
    await user.type(screen.getByLabelText("Export password"), STRONG);
    await user.type(screen.getByLabelText("Repeat export password"), STRONG);
    await user.click(screen.getByRole("button", { name: "Download encrypted export of Team: Ops / Night" }));
    expect((await screen.findByRole("status")).textContent).toContain("Ops / Night");
    expect(download.mock.calls[0]![0]).toMatch(/^vault-export-Ops-Night-\d{4}-\d{2}-\d{2}\.json$/);
    expect((await importEncrypted(download.mock.calls[0]![1] as string, STRONG)).items.map((i) => i.payload.name)).toEqual(["Router"]);
    w.session.dispose();
  });

  async function plainExport() {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const download = vi.fn();
    const user = userEvent.setup();
    const { gate, open } = until();
    const real = session.api.getAccount.bind(session.api);
    const asked = vi.spyOn(session.api, "getAccount").mockImplementation(async () => {
      await gate;
      return real();
    });
    const page = render(
      <SessionProvider session={session}>
        <MemoryRouter>
          <ExportPage download={download} />
        </MemoryRouter>
      </SessionProvider>,
    );
    await user.click(screen.getByRole("radio", { name: "Plain JSON" }));
    await user.type(screen.getByLabelText("Master password"), server.password);
    return { session, download, user, open, asked, page };
  }

  it("a plain export still waiting when the page is left never arrives", async () => {
    const { session, download, user, open, asked, page } = await plainExport();
    await user.click(screen.getByRole("button", { name: /^Download unencrypted/ }));
    await waitFor(() => expect(asked).toHaveBeenCalled());
    page.unmount();
    open();
    await new Promise((r) => setTimeout(r, 50));
    expect(download).not.toHaveBeenCalled();
    session.dispose();
  });

  it("the choices can't be changed while it runs, and it gives up when the server doesn't answer", async () => {
    const { session, download, asked, open } = await plainExport();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByRole("button", { name: /^Download unencrypted/ }));
      await waitFor(() => expect(asked).toHaveBeenCalled());
      expect(screen.getByRole<HTMLInputElement>("radio", { name: /^Encrypted file/ }).closest("fieldset")!.disabled).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect((await screen.findByRole("alert")).textContent).toBe("Plain export needs a connection");
      open();
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(download).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      session.dispose();
    }
  });
});

describe("late answers and sign-outs (L7, L8, L15)", () => {
  it("a password change answered after someone else signed in leaves their record alone", async () => {
    const { session, storage } = await signedIn(await fakeServer());
    const other = "0190a000-0000-7000-8000-0000000000ff";
    const mine = (await storage.getAccount(USER_ID))!;
    const theirs = { ...mine, userId: other, email: "b@example.com" };
    await storage.putAccount(theirs);
    await storage.clear(USER_ID);
    (session as unknown as { st: object }).st = { phase: "unlocked", userId: other, email: "b@example.com" };
    await session.updateAccountCache(USER_ID, await rewrapForNewPassword(new Uint8Array(32).fill(7), STRONG));
    expect(await storage.getAccount(other)).toEqual(theirs);
    expect(await storage.getAccount(USER_ID)).toBeNull();
    session.dispose();
  });

  it("a deletion answered after someone else signed in doesn't sign them out", async () => {
    const { session, storage } = await signedIn(await fakeServer());
    const gone = "0190a000-0000-7000-8000-0000000000ff";
    await storage.putAccount({ ...(await storage.getAccount(USER_ID))!, userId: gone, email: "b@example.com" });
    expect(await session.wipeLocal(gone)).toBe(true);
    expect(await storage.getAccount(gone)).toBeNull();
    expect(session.state()).toMatchObject({ phase: "unlocked", userId: USER_ID });
    expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).not.toBeNull();
    session.dispose();
  });

  it("revoking this device counts unsynced team changes", async () => {
    const w = await teamWorld();
    const team = await sharedTeam(w, "Ops");
    renderAt(w.session, "/vault/settings");
    const devices = within(await screen.findByRole("region", { name: "Devices" }));
    const button = await devices.findByRole("button", { name: "Revoke This browser" });
    await w.session.account!.team(team)!.vault.saveItem(null, newItemPayload({ name: "Unsynced" }), null);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await userEvent.click(button);
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0]![0]).toContain("1 unsynced change will be lost");
    confirm.mockRestore();
    w.session.dispose();
  });

  it("a save the server refused counts as unsynced at sign-out", async () => {
    const { session } = await signedIn(await fakeServer());
    const real = session.vault!.status.bind(session.vault);
    vi.spyOn(session.vault!, "status").mockImplementation(() => ({ ...real(), pending: 0, rejected: 2 }));
    const confirm = vi.fn(() => false);
    expect(await session.logout(confirm)).toBe(false);
    expect(confirm).toHaveBeenCalledWith(2);
    session.dispose();
  });
});

describe("deeply nested folders (L9)", () => {
  const chain = (n: number): DecryptedFolder[] =>
    Array.from({ length: n }, (_, i) => ({ id: `f${i}`, name: `F${i}`, parentId: i === 0 ? null : `f${i - 1}`, revision: 1, version: "v", updatedAt: "2026-12-23T00:00:00Z", deletedAt: null }));

  it("20,000 levels build, list and search without running out of stack", () => {
    const folders = chain(20_000);
    const tree = buildTree(folders);
    expect(folderOptions(folders)).toHaveLength(20_000);
    expect(subtreeIds(tree[0]!)).toHaveLength(20_000);
    expect(findFolder(tree, "f19999")?.depth).toBe(19_999);
  });

  it("the page shows every folder, nested no deeper than 50 levels", () => {
    const none = () => {};
    const { container } = render(<FolderTree folders={chain(300)} selected={null} onSelect={none} onCreate={none} onRename={none} onDelete={none} />);
    expect(container.querySelectorAll(".folder-name")).toHaveLength(300);
    let deepest = 0;
    for (const row of container.querySelectorAll(".folder-name")) {
      let depth = 0;
      for (let e = row.closest("ul"); e; e = e.parentElement!.closest("ul")) depth++;
      deepest = Math.max(deepest, depth);
    }
    expect(deepest).toBe(50);
  });

  it("a page that breaks shows an error screen that can still lock the vault", async () => {
    const { session } = await signedIn(await fakeServer());
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const Broken = () => {
      if (session.state().phase === "unlocked") throw new RangeError("boom");
      return <p>Locked page</p>;
    };
    render(
      <SessionProvider session={session}>
        <ErrorBoundary>
          <Broken />
        </ErrorBoundary>
      </SessionProvider>,
    );
    expect(screen.getByRole("heading", { name: "This page stopped working" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Lock" }));
    expect(session.state().phase).toBe("locked");
    expect(await screen.findByText("Locked page")).toBeTruthy();
    quiet.mockRestore();
    session.dispose();
  });
});

describe("a recovery that is left before the new key is saved (L11)", () => {
  const start = async (server: Awaited<ReturnType<typeof fakeServer>>) => {
    const session = new Session({ storage: new IdbStorage(`recovery-${Math.random()}`), local: localStorage, fetch: server.fetch, baseUrl: "", signedRosters: false });
    await session.ready;
    return { session, rec: await session.startRecovery("A@example.com", server.state.acct.secrets.recoveryKey) };
  };
  const marks = () => Object.keys({ ...localStorage }).filter((k) => k.startsWith("vault.recoveryUnsaved"));

  it("is said at the next sign-in, until the user confirms it", async () => {
    const server = await fakeServer();
    const { session, rec } = await start(server);
    let marked: string[] = [];
    const real = server.fetch.getMockImplementation()!;
    server.fetch.mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/auth/recover")) marked = marks();
      return real(input, init);
    });
    await session.finishRecovery(rec, STRONG);
    expect(marked).toHaveLength(1); // before the request: the tab may close while it is on its way
    // The fake server keeps taking the first password's keys.
    server.state.newSalt = null as never;
    await session.completeLogin(await session.prepareLogin("a@example.com", server.password));
    expect(session.keyNotice()).toBe(RECOVERED_KEY_UNSEEN);
    session.dismissKeyNotice();
    expect(marks()).toEqual([]);
    session.dispose();
  });

  it("isn't said once the key was saved", async () => {
    const { session, rec } = await start(await fakeServer());
    await session.finishRecovery(rec, STRONG);
    expect(marks()).toHaveLength(1);
    session.recoveredKeySaved("A@example.com ");
    expect(marks()).toEqual([]);
    session.dispose();
  });

  it("isn't said after a recovery the server refused", async () => {
    const { session, rec } = await start(await fakeServer({ totp: "123456" }));
    await expect(session.finishRecovery(rec, STRONG)).rejects.toMatchObject({ code: "totp_required" });
    expect(marks()).toEqual([]);
    session.dispose();
  });
});

describe("the item pages (L12, L13)", () => {
  it("a link to a team that is gone says so, and its items open from My vault", async () => {
    const w = await teamWorld();
    await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Mine", username: "me" }), null);
    await w.session.syncAndWait();
    renderAt(w.session, "/vault?space=0190a000-0000-7000-8000-00000000dead&folder=0190a000-0000-7000-8000-00000000beef");
    expect(await screen.findByText(/isn't available on this device/)).toBeTruthy();
    await userEvent.click(await screen.findByText("Mine"));
    expect(screen.getByLabelText<HTMLInputElement>("Username").value).toBe("me");
    expect(screen.queryByText("Item not found")).toBeNull();
    w.session.dispose();
  });

  it("an item can't move to a team while it has unsaved edits", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Ops");
    const id = await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Mine" }), null);
    await w.session.syncAndWait();
    renderAt(w.session, `/vault/item/${id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Move to team…" }));
    const move = screen.getByRole<HTMLButtonElement>("button", { name: "Move to team" });
    expect(move.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "typed" } });
    expect(move.disabled).toBe(true);
    expect(screen.getByText(/Save or discard your changes/)).toBeTruthy();
    w.session.dispose();
  });
});
