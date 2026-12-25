import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PopupError, send, type ItemRow as Row } from "../../../src/messages";
import { listView } from "../../../src/views";
import { Main } from "./Main";
import { DEFAULT_SERVER, answerRows, itemRow, popupState, stubTab } from "./test-helpers";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

const unlocked = (over = {}) =>
  popupState({
    phase: "unlocked",
    vaults: [
      { id: "personal", name: "My vault", kind: "main" as const },
      { id: "t1", name: "Team Blue", kind: "team" as const },
    ],
    ...over,
  });

type ItemsView = { suggested: Row[]; items: Row[] };
const github = itemRow("a", { payload: { name: "GitHub", username: "ann", password: "gh-pw", urls: [{ url: "https://github.com", match: "domain" }] }, match: "domain" });
const gitlab = itemRow("b", { payload: { name: "GitLab", username: "bob", password: "gl-pw" } });
const mail = itemRow("c", { vault: "t1", vaultName: "Team Blue", payload: { name: "Mail", username: "team", password: "m-pw" } });

function answer(view: ItemsView, fill?: unknown) {
  sendMock.mockImplementation((async (req: { type: string }) => {
    if (req.type === "fill") return fill;
    return answerRows(view, req);
  }) as never);
}

beforeEach(() => {
  sendMock.mockReset();
  localStorage.clear();
  stubTab("https://github.com/login");
});

const work = itemRow("w", { folderId: "f1", payload: { name: "Jira", username: "ann", password: "j-pw" } });
const deep = itemRow("d", { folderId: "f2", payload: { name: "Grafana", username: "ann", password: "g-pw", totp: { secret: "JBSWY3DPEHPK3PXP" } } });
const FOLDERS = [
  { id: "f1", name: "Work", parentId: null },
  { id: "f2", name: "Monitoring", parentId: "f1" },
];

function answerWithFolders(view: ItemsView) {
  sendMock.mockImplementation((async (req: { type: string; vault?: string }) => {
    if (req.type === "folders") return req.vault === "personal" ? FOLDERS : [];
    return answerRows(view, req);
  }) as never);
}

const names = (root: HTMLElement) => [...root.querySelectorAll(".row-name")].map((e) => e.textContent);

describe("Main", () => {
  it("shows the suggested section above the full list, in the order given", async () => {
    answer({ suggested: [github], items: [github, gitlab] });
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    const suggested = await screen.findByRole("region", { name: "Suggested for this site" });
    expect(names(suggested)).toEqual(["GitHub"]);
    const all = screen.getByRole("region", { name: "All items" });
    expect(names(all)).toEqual(["GitHub", "GitLab"]);
    expect(suggested.compareDocumentPosition(all) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("hides the suggested section when nothing matches", async () => {
    answer({ suggested: [], items: [gitlab] });
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await screen.findByText("GitLab");
    expect(screen.queryByRole("region", { name: "Suggested for this site" })).toBeNull();
  });

  it("asks for items with the search text and the tab address", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await screen.findByText("GitLab");
    expect(sendMock).toHaveBeenCalledWith({ type: "items", query: "", tabUrl: "https://github.com/login" });
    await user.type(screen.getByRole("searchbox", { name: "Search" }), "lab");
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "items", query: "lab", tabUrl: "https://github.com/login" }));
  });

  it("focuses the search box", async () => {
    answer({ suggested: [], items: [] });
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search" })));
  });

  it("switches vault with setVaultChoice", async () => {
    answer({ suggested: [], items: [] });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    const select = screen.getByRole("combobox", { name: "Vault" }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["All vaults", "My vault", "Team: Team Blue"]);
    await user.selectOptions(select, "t1");
    expect(sendMock).toHaveBeenCalledWith({ type: "setVaultChoice", choice: "t1" });
  });

  it("shows the picked vault at once and asks for the state again itself, without waiting for a broadcast", async () => {
    answer({ suggested: [], items: [] });
    const user = userEvent.setup();
    const onStateChanged = vi.fn();
    render(<Main state={unlocked({ vaultChoice: "all" })} onSettings={() => undefined} onStateChanged={onStateChanged} />);
    const select = screen.getByRole("combobox", { name: "Vault" }) as HTMLSelectElement;
    await user.selectOptions(select, "t1");
    expect(select.value).toBe("t1");
    await waitFor(() => expect(onStateChanged).toHaveBeenCalledTimes(1));
  });

  it("reloads the items for the new vault once the state follows", async () => {
    let choice = "all";
    sendMock.mockImplementation((async (req: { type: string; choice?: string }) => {
      if (req.type === "setVaultChoice") choice = req.choice!;
      return answerRows({ suggested: [], items: choice === "t1" ? [mail] : [gitlab, mail] }, req);
    }) as never);
    const user = userEvent.setup();
    const { rerender } = render(<Main state={unlocked({ vaultChoice: "all" })} onSettings={() => undefined} />);
    const all = await screen.findByRole("region", { name: "All items" });
    await within(all).findByText("GitLab");
    await user.selectOptions(screen.getByRole("combobox", { name: "Vault" }), "t1");
    rerender(<Main state={unlocked({ vaultChoice: "t1" })} onSettings={() => undefined} />);
    await waitFor(() => expect(within(all).queryByText("GitLab")).toBeNull());
    expect(within(all).getByText("Mail")).toBeTruthy();
  });

  it("shows the vault name on each row only when all vaults are shown", async () => {
    answer({ suggested: [], items: [mail] });
    const { unmount } = render(<Main state={unlocked({ vaultChoice: "all" })} onSettings={() => undefined} />);
    await screen.findByText("Mail");
    expect(screen.getByText("Team Blue", { selector: ".row-vault" })).toBeTruthy();
    unmount();
    render(<Main state={unlocked({ vaultChoice: "t1" })} onSettings={() => undefined} />);
    await screen.findByText("Mail");
    expect(document.querySelector(".row-vault")).toBeNull();
  });

  it("shows a banner when teams need approval and opens the existing confirm flow", async () => {
    answer({ suggested: [], items: [] });
    const user = userEvent.setup();
    render(
      <Main
        state={unlocked({ teamsToConfirm: [{ id: "t9", name: "Team Red" }, { id: "t8", name: null }] })}
        onSettings={() => undefined}
      />,
    );
    expect(screen.getByText("2 teams need your OK on this device")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Teams to confirm" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Review" }));
    const group = screen.getByRole("region", { name: "Teams to confirm" });
    expect(within(group).getByText("Team Red")).toBeTruthy();
    expect(within(group).getByText("A team you were in before")).toBeTruthy();
    await user.click(within(group).getAllByRole("button", { name: "I know this team" })[0]!);
    expect(sendMock).toHaveBeenCalledWith({ type: "acknowledgeTeam", teamId: "t9" });
  });

  it("offers Check again on this device for a team whose key this browser holds and the account doesn't trust", async () => {
    answer({ suggested: [], items: [] });
    const user = userEvent.setup();
    render(<Main state={unlocked({ teamsToCheck: [{ id: "t9", name: "Team Red" }, { id: "t8", name: null }] })} onSettings={() => undefined} />);
    expect(screen.getByText("2 teams need your OK on this device")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Review" }));
    const group = screen.getByRole("region", { name: "Teams to check again" });
    expect(within(group).getByText("Team Red")).toBeTruthy();
    expect(within(group).getByText("A team (name hidden until its key is trusted)")).toBeTruthy();
    expect(
      within(group).getByText(
        "This device drops its copy of the team and waits for the key your account trusts. Changes to this team on this device that haven't synced yet are discarded.",
      ),
    ).toBeTruthy();
    expect(
      within(group).getByText(
        "If you believe this device has the right key, don't check again here: checking again takes the key your account now trusts.",
      ),
    ).toBeTruthy();
    await user.click(within(group).getAllByRole("button", { name: "Check again on this device" })[0]!);
    expect(sendMock).toHaveBeenCalledWith({ type: "checkTeamAgain", teamId: "t9" });
  });

  it("lists teams waiting for a check or in conflict, pointing to the web app (no check here)", async () => {
    answer({ suggested: [], items: [] });
    render(
      <Main
        state={unlocked({
          teamsAwaitingCheck: [
            { id: "t1", name: "Team Blue", trustState: "waiting_check", admin: "an admin of Team Blue" },
            { id: "t2", name: null, trustState: "conflict", admin: "an admin of this team" },
          ],
        })}
        onSettings={() => undefined}
      />,
    );
    const group = screen.getByRole("region", { name: "Teams waiting for your check" });
    expect(within(group).getByText("Team Blue")).toBeTruthy();
    expect(within(group).getByText("Waiting for your check with an admin of Team Blue")).toBeTruthy();
    expect(within(group).getByText("This team's member list doesn't match on your devices — check again with an admin")).toBeTruthy();
    const links = within(group).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual([
      "Open the web app to check with an admin of Team Blue",
      "Open the web app to check with an admin of this team",
    ]);
    expect(links[0]!.getAttribute("href")).toBe("https://vault.gekophetweb.nl/teams");
    expect(within(group).queryByRole("button")).toBeNull();
  });

  it("lists a team that can't be verified here with its line and no link (R37)", async () => {
    answer({ suggested: [], items: [] });
    render(
      <Main
        state={unlocked({
          teamsAwaitingCheck: [{ id: "t3", name: null, trustState: "unverifiable", admin: "" }],
        })}
        onSettings={() => undefined}
      />,
    );
    const group = screen.getByRole("region", { name: "Teams waiting for your check" });
    expect(within(group).getByText("A team")).toBeTruthy();
    expect(within(group).getByText("This team's key or member list can't be verified on this device.")).toBeTruthy();
    expect(within(group).queryByRole("link")).toBeNull();
    expect(within(group).queryByText(/Waiting for your check/)).toBeNull();
  });

  it("shows nothing about checks when no team waits", () => {
    answer({ suggested: [], items: [] });
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    expect(screen.queryByRole("region", { name: "Teams waiting for your check" })).toBeNull();
  });

  it("a browser waiting to be confirmed says so; 'I have no other device' warns before it vouches", async () => {
    answer({ suggested: [], items: [] });
    const user = userEvent.setup();
    const changed = vi.fn();
    render(<Main state={unlocked({ deviceUnvouched: true })} onSettings={() => undefined} onStateChanged={changed} />);
    const group = screen.getByRole("region", { name: "Confirm this browser" });
    expect(within(group).getByText(/until another of your devices confirms this browser/)).toBeTruthy();
    await user.click(within(group).getByRole("button", { name: "I have no other device" }));
    expect(within(group).getByRole("alertdialog")).toBeTruthy();
    expect(within(group).getByText(/Only continue if you aren.t signed in anywhere else/)).toBeTruthy();
    expect(sendMock).not.toHaveBeenCalledWith({ type: "vouchDevice" });
    await user.click(within(group).getByRole("button", { name: "Cancel" }));
    expect(within(group).queryByRole("alertdialog")).toBeNull();
    await user.click(within(group).getByRole("button", { name: "I have no other device" }));
    await user.click(within(group).getByRole("button", { name: "I have no other device, open my teams" }));
    expect(sendMock).toHaveBeenCalledWith({ type: "vouchDevice" });
    await waitFor(() => expect(changed).toHaveBeenCalled());
  });

  it("shows no device notice on a confirmed browser", async () => {
    answer({ suggested: [], items: [] });
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    expect(screen.queryByRole("region", { name: "Confirm this browser" })).toBeNull();
  });

  it("says '1 team needs your OK' in the singular and shows no banner when nothing waits", async () => {
    answer({ suggested: [], items: [] });
    const { unmount } = render(<Main state={unlocked({ teamsToConfirm: [{ id: "t9", name: "Team Red" }] })} onSettings={() => undefined} />);
    expect(screen.getByText("1 team needs your OK on this device")).toBeTruthy();
    unmount();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
  });

  it("groups the vault choices: My vault, Vaults, Teams", async () => {
    answer({ suggested: [], items: [] });
    render(
      <Main
        state={unlocked({
          vaults: [
            { id: "personal", name: "My vault", kind: "main" },
            { id: "p1", name: "Archive", kind: "personal" },
            { id: "t1", name: "Team Blue", kind: "team" },
          ],
        })}
        onSettings={() => undefined}
      />,
    );
    const select = screen.getByRole("combobox", { name: "Vault" });
    expect(within(select).getByRole("group", { name: "Vaults" }).textContent).toBe("Archive");
    expect(within(select).getByRole("group", { name: "Teams" }).textContent).toBe("Team: Team Blue");
    expect(within(select).getByRole("option", { name: "My vault" }).parentElement).toBe(select);
  });

  it("offers vault settings only while an extra personal vault is chosen", async () => {
    answer({ suggested: [], items: [] });
    const onVaultSettings = vi.fn();
    const vaults = [
      { id: "personal", name: "My vault", kind: "main" as const },
      { id: "p1", name: "Archive", kind: "personal" as const },
      { id: "t1", name: "Team Blue", kind: "team" as const },
    ];
    const { rerender } = render(<Main state={unlocked({ vaults, vaultChoice: "p1" })} onSettings={() => undefined} onVaultSettings={onVaultSettings} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Vault settings" }));
    expect(onVaultSettings).toHaveBeenCalledWith("p1");
    for (const vaultChoice of ["all", "personal", "t1"]) {
      rerender(<Main state={unlocked({ vaults, vaultChoice })} onSettings={() => undefined} onVaultSettings={onVaultSettings} />);
      expect(screen.queryByRole("button", { name: "Vault settings" })).toBeNull();
    }
  });

  it("has no Fill button on a page that is not a web page", async () => {
    stubTab("chrome://extensions");
    answer({ suggested: [github], items: [github] });
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await screen.findByRole("region", { name: "Suggested for this site" });
    expect(screen.queryByRole("button", { name: /^Fill/ })).toBeNull();
    expect(sendMock).toHaveBeenCalledWith({ type: "items", query: "", tabUrl: null });
  });

  it("fills a suggested row; every row on a web page has Fill", async () => {
    answer({ suggested: [github], items: [github, gitlab] }, { filled: false, reason: "no_form" });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    const suggested = await screen.findByRole("region", { name: "Suggested for this site" });
    expect(screen.getAllByRole("button", { name: /^Fill/ })).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Fill GitLab" })).toBeTruthy();
    await user.click(within(suggested).getByRole("button", { name: "Fill GitHub" }));
    expect(sendMock).toHaveBeenCalledWith({ type: "fill", id: "a", vault: "personal", tabId: 5, confirmed: false });
    expect(await screen.findByText("No login form found on this page")).toBeTruthy();
  });

  it("has no copy buttons on a row, only a menu that names what it copies", async () => {
    answer({ suggested: [], items: [deep, gitlab] });
    const user = userEvent.setup();
    render(<Main state={unlocked({ vaultChoice: "personal" })} onSettings={() => undefined} />);
    const more = await screen.findByRole("button", { name: "More for Grafana" });
    expect(screen.queryByRole("button", { name: /^Copy/ })).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await user.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByRole("menu", { name: "More for Grafana" });
    expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Copy username", "Copy password", "Copy 2FA code", "Edit"]);
    // A row without a 2FA secret doesn't offer the code.
    await user.click(screen.getByRole("button", { name: "More for GitLab" }));
    expect(screen.queryByRole("menu", { name: "More for Grafana" })).toBeNull();
    expect(within(screen.getByRole("menu", { name: "More for GitLab" })).getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
      "Copy username",
      "Copy password",
      "Edit",
    ]);
  });

  it("copies a password from the row menu and says what was copied", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(await screen.findByRole("button", { name: "More for GitLab" }));
    await user.click(screen.getByRole("menuitem", { name: "Copy password" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(await screen.findByText("Password copied")).toBeTruthy();
    expect(write).toHaveBeenCalledWith("gl-pw");
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "copied" }));
  });

  it("copies a 2FA code from the row menu", async () => {
    answer({ suggested: [], items: [deep] });
    const user = userEvent.setup();
    render(<Main state={unlocked({ vaultChoice: "personal" })} onSettings={() => undefined} now={() => 0} />);
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(await screen.findByRole("button", { name: "More for Grafana" }));
    await user.click(screen.getByRole("menuitem", { name: "Copy 2FA code" }));
    await waitFor(() => expect(write).toHaveBeenCalledWith(expect.stringMatching(/^\d{6}$/)));
    expect(await screen.findByText("2FA code copied")).toBeTruthy();
  });

  it("works the row menu with the keyboard", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    const more = await screen.findByRole("button", { name: "More for GitLab" });
    more.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Copy username");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Copy password");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Edit");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Copy username");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("opens the edit form straight from the row menu, and Back leads to the item's details", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "More for GitLab" }));
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect((await screen.findByLabelText("Username") as HTMLInputElement).value).toBe("bob");
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { name: "GitLab" })).toBeTruthy();
  });

  it("closes the row menu on a click outside", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "More for GitLab" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    await user.click(screen.getByRole("heading", { name: "All items" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("shows items in their folders, folders closed until opened", async () => {
    answerWithFolders({ suggested: [], items: [gitlab, work, deep] });
    const user = userEvent.setup();
    render(<Main state={unlocked({ vaultChoice: "personal" })} onSettings={() => undefined} />);
    const all = await screen.findByRole("region", { name: "All items" });
    const workFolder = await within(all).findByRole("button", { name: /Work/ });
    expect(workFolder.getAttribute("aria-expanded")).toBe("false");
    expect(names(all)).toEqual(["GitLab"]);
    await user.click(workFolder);
    expect(names(all)).toEqual(["Jira", "GitLab"]);
    await user.click(within(all).getByRole("button", { name: /Monitoring/ }));
    expect(names(all)).toEqual(["Grafana", "Jira", "GitLab"]);
  });

  it("groups by vault when all vaults are shown", async () => {
    answerWithFolders({ suggested: [], items: [gitlab, mail] });
    render(<Main state={unlocked({ vaultChoice: "all" })} onSettings={() => undefined} />);
    const all = await screen.findByRole("region", { name: "All items" });
    expect((await within(all).findByRole("button", { name: /My vault/ })).getAttribute("aria-expanded")).toBe("true");
    expect(within(all).getByRole("button", { name: /Team Blue/ }).getAttribute("aria-expanded")).toBe("true");
    expect(names(all)).toEqual(["GitLab", "Mail"]);
  });

  it("opens every matching folder while searching", async () => {
    answerWithFolders({ suggested: [], items: [deep] });
    const user = userEvent.setup();
    render(<Main state={unlocked({ vaultChoice: "personal" })} onSettings={() => undefined} />);
    await user.type(screen.getByRole("searchbox", { name: "Search" }), "graf");
    const all = screen.getByRole("region", { name: "All items" });
    await waitFor(() => expect(names(all)).toEqual(["Grafana"]));
  });

  it("switches to a flat list and remembers it", async () => {
    answerWithFolders({ suggested: [], items: [gitlab, work] });
    const user = userEvent.setup();
    const { unmount } = render(<Main state={unlocked({ vaultChoice: "personal" })} onSettings={() => undefined} />);
    await screen.findByRole("button", { name: /Work/ });
    await user.click(screen.getByRole("button", { name: "List" }));
    const all = screen.getByRole("region", { name: "All items" });
    expect(names(all)).toEqual(["GitLab", "Jira"]);
    expect(within(all).queryByRole("button", { name: /Work/ })).toBeNull();
    unmount();
    render(<Main state={unlocked({ vaultChoice: "personal" })} onSettings={() => undefined} />);
    expect((await screen.findByRole("button", { name: "List" })).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the sync status line", async () => {
    answer({ suggested: [], items: [] });
    render(<Main state={unlocked({ status: { pending: 2, rejected: 0, lastError: "Can't reach the server.", warnings: [] } })} onSettings={() => undefined} />);
    expect(screen.getByRole("status").textContent).toContain("2 changes waiting to sync");
    expect(screen.getByRole("status").textContent).toContain("Can't reach the server.");
  });

  it("shows the changes the server refused", async () => {
    answer({ suggested: [], items: [] });
    render(<Main state={unlocked({ status: { pending: 0, rejected: 1, lastError: null, warnings: [] } })} onSettings={() => undefined} />);
    expect(screen.getByRole("status").textContent).toContain("1 change the server refused");
  });

  it("shows every warning of the vaults, next to a sync error", async () => {
    answer({ suggested: [], items: [] });
    render(<Main state={unlocked({ status: { pending: 0, rejected: 0, lastError: "Server error", warnings: ["Ops: older", "My vault: older too"] } })} onSettings={() => undefined} />);
    expect(screen.getAllByRole("alert").map((x) => x.textContent)).toEqual(["Ops: older", "My vault: older too"]);
    expect(screen.getByRole("status").textContent).toContain("Server error");
  });

  it("opens the details of a row and goes back", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "GitLab" }));
    expect(await screen.findByRole("heading", { name: "GitLab" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("searchbox", { name: "Search" })).toBeTruthy();
  });

  it("opens the add form from + and settings from the menu button", async () => {
    answer({ suggested: [], items: [] });
    const user = userEvent.setup();
    const onSettings = vi.fn();
    render(<Main state={unlocked()} onSettings={onSettings} />);
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(onSettings).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Add item" }));
    expect(screen.getByRole("heading", { name: "Add item" })).toBeTruthy();
  });

  it("follows the live list: a changed item shows its new value, a removed one returns to the list", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    const { rerender } = render(<Main state={unlocked()} onSettings={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "GitLab" }));
    await screen.findByRole("heading", { name: "GitLab" });
    expect(screen.getByText("bob")).toBeTruthy();
    const renamed = itemRow("b", { payload: { name: "GitLab", username: "robert", password: "new-pw" } });
    answer({ suggested: [], items: [renamed] });
    rerender(<Main state={unlocked()} onSettings={() => undefined} />);
    expect(await screen.findByText("robert")).toBeTruthy();
    answer({ suggested: [], items: [] });
    rerender(<Main state={unlocked()} onSettings={() => undefined} />);
    expect(await screen.findByRole("searchbox", { name: "Search" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "GitLab" })).toBeNull();
  });

  it("drops the rows and the screen when the vault locks, even if still mounted", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    const { rerender, container } = render(<Main state={unlocked()} onSettings={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "GitLab" }));
    await screen.findByRole("heading", { name: "GitLab" });
    rerender(<Main state={unlocked({ phase: "locked" })} onSettings={() => undefined} />);
    expect(container.textContent).toBe("");
    answer({ suggested: [], items: [] });
    rerender(<Main state={unlocked()} onSettings={() => undefined} />);
    expect(await screen.findByRole("searchbox", { name: "Search" })).toBeTruthy();
    expect(screen.queryByText("GitLab")).toBeNull();
  });

  it("clears the rows and shows the error when a refresh fails", async () => {
    answer({ suggested: [], items: [gitlab] });
    const { rerender } = render(<Main state={unlocked()} onSettings={() => undefined} />);
    await screen.findByText("GitLab");
    sendMock.mockRejectedValue(new PopupError("network", "x"));
    rerender(<Main state={unlocked()} onSettings={() => undefined} />);
    expect((await screen.findByRole("alert")).textContent).toContain("Can't reach the server.");
    expect(screen.queryByText("GitLab")).toBeNull();
  });

  it("keeps an open edit form, with Save disabled, when its item disappears", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    const { rerender } = render(<Main state={unlocked()} onSettings={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "GitLab" }));
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const username = await screen.findByLabelText("Username");
    await user.clear(username);
    await user.type(username, "typing");
    answer({ suggested: [], items: [] });
    rerender(<Main state={unlocked()} onSettings={() => undefined} />);
    expect(await screen.findByText("This item was removed or is unavailable.")).toBeTruthy();
    expect((screen.getByLabelText("Username") as HTMLInputElement).value).toBe("typing");
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the details of the saved item, also a new one that wasn't in the list yet", async () => {
    const saved = itemRow("new-id", { payload: { name: "example.com", username: "ann", password: "pw" } });
    let items: Row[] = [gitlab];
    sendMock.mockImplementation((async (req: { type: string }) => {
      if (req.type === "items" || req.type === "item") return answerRows({ suggested: [], items }, req);
      if (req.type === "folders") return [];
      if (req.type === "saveItem") {
        items = [gitlab, saved];
        return "new-id";
      }
      return undefined;
    }) as never);
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await screen.findByText("GitLab");
    await user.click(screen.getByRole("button", { name: "Add item" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("heading", { name: "example.com" })).toBeTruthy();
    expect(screen.getByText("ann")).toBeTruthy();
  });
});

describe("Main: what the list holds (security review 2026-12-25, eighth round)", () => {
  it("says so when an item is gone by the time it is copied or opened", async () => {
    sendMock.mockImplementation((async (req: { type: string }) => (req.type === "item" ? null : answerRows({ suggested: [], items: [gitlab] }, req))) as never);
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "More for GitLab" }));
    await user.click(screen.getByRole("menuitem", { name: "Copy password" }));
    expect(await screen.findByText("Can't copy the password")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "GitLab" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That item is no longer available.");
  });

  it("doesn't open an item the answer for which comes after the vault locked", async () => {
    let give: (r: Row) => void = () => undefined;
    sendMock.mockImplementation(((req: { type: string }) =>
      req.type === "item" ? new Promise<Row>((r) => (give = r)) : Promise.resolve(answerRows({ suggested: [], items: [gitlab] }, req))) as never);
    const user = userEvent.setup();
    const { rerender } = render(<Main state={unlocked()} onSettings={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "GitLab" }));
    rerender(<Main state={unlocked({ phase: "locked" })} onSettings={() => undefined} />);
    rerender(<Main state={unlocked()} onSettings={() => undefined} />);
    await act(async () => give(gitlab));
    expect(screen.getByRole("searchbox", { name: "Search" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "GitLab" })).toBeNull();
  });

  it("says how many items the list leaves out", async () => {
    sendMock.mockImplementation((async (req: { type: string }) => (req.type === "items" ? { ...listView({ suggested: [], items: [gitlab] }), more: 1234 } : undefined)) as never);
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    expect(await screen.findByText(/^1,234 more items aren't shown/)).toBeTruthy();
  });
});

describe("Main: teams waiting for an admin to check the new key", () => {
  it("says so per team, and points to the web app for the check with an admin (no button)", () => {
    answer({ suggested: [], items: [] });
    render(
      <Main
        state={unlocked({ teamsAwaitingReconfirm: [{ id: "t1", name: "Team Blue" }, { id: "t2", name: null }] })}
        onSettings={() => undefined}
      />,
    );
    const group = screen.getByRole("region", { name: "Teams waiting for an admin" });
    expect(within(group).getByText("Team Blue")).toBeTruthy();
    expect(within(group).getByText("A team")).toBeTruthy();
    expect(within(group).getAllByText("Waiting for an admin to check your new key")).toHaveLength(2);
    // The check itself runs in the web app (as for "Teams waiting for your check"): one link per team.
    const links = within(group).getAllByRole("link", { name: "Open the web app to check with an admin" });
    expect(links).toHaveLength(2);
    expect(links.every((l) => l.getAttribute("href") === `${DEFAULT_SERVER}/teams`)).toBe(true);
    expect(within(group).queryByRole("button")).toBeNull();
  });
});
