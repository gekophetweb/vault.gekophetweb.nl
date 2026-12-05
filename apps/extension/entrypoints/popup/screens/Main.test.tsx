import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PopupError, send, type ItemRow as Row, type ItemsView } from "../../../src/messages";
import { Main } from "./Main";
import { itemRow, popupState, stubTab } from "./test-helpers";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

const unlocked = (over = {}) =>
  popupState({
    phase: "unlocked",
    vaults: [
      { id: "personal", name: "My vault" },
      { id: "t1", name: "Team Blue" },
    ],
    ...over,
  });

const github = itemRow("a", { payload: { name: "GitHub", username: "ann", password: "gh-pw", urls: [{ url: "https://github.com", match: "domain" }] }, match: "domain" });
const gitlab = itemRow("b", { payload: { name: "GitLab", username: "bob", password: "gl-pw" } });
const mail = itemRow("c", { vault: "t1", vaultName: "Team Blue", payload: { name: "Mail", username: "team", password: "m-pw" } });

function answer(view: ItemsView, fill?: unknown) {
  sendMock.mockImplementation((async (req: { type: string }) => {
    if (req.type === "items") return view;
    if (req.type === "fill") return fill;
    return undefined;
  }) as never);
}

beforeEach(() => {
  sendMock.mockReset();
  stubTab("https://github.com/login");
});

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
    expect([...select.options].map((o) => o.textContent)).toEqual(["All vaults", "My vault", "Team Blue"]);
    await user.selectOptions(select, "t1");
    expect(sendMock).toHaveBeenCalledWith({ type: "setVaultChoice", choice: "t1" });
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

  it("lists unverified teams and acknowledges one", async () => {
    answer({ suggested: [], items: [] });
    const user = userEvent.setup();
    render(
      <Main
        state={unlocked({ teamsToConfirm: [{ id: "t9", name: "Team Red" }, { id: "t8", name: null }] })}
        onSettings={() => undefined}
      />,
    );
    const group = screen.getByRole("region", { name: "Teams to confirm" });
    expect(within(group).getByText("Team Red")).toBeTruthy();
    expect(within(group).getByText("A team you were in before")).toBeTruthy();
    await user.click(within(group).getAllByRole("button", { name: "I know this team" })[0]!);
    expect(sendMock).toHaveBeenCalledWith({ type: "acknowledgeTeam", teamId: "t9" });
  });

  it("has no Fill button on a page that is not a web page", async () => {
    stubTab("chrome://extensions");
    answer({ suggested: [github], items: [github] });
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await screen.findByRole("region", { name: "Suggested for this site" });
    expect(screen.queryByRole("button", { name: /^Fill/ })).toBeNull();
    expect(sendMock).toHaveBeenCalledWith({ type: "items", query: "", tabUrl: null });
  });

  it("fills a suggested row; only suggested rows have Fill", async () => {
    answer({ suggested: [github], items: [github, gitlab] }, { filled: false, reason: "no_form" });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    const suggested = await screen.findByRole("region", { name: "Suggested for this site" });
    expect(screen.getAllByRole("button", { name: /^Fill/ })).toHaveLength(1);
    await user.click(within(suggested).getByRole("button", { name: "Fill GitHub" }));
    expect(sendMock).toHaveBeenCalledWith({ type: "fill", id: "a", vault: "personal", tabId: 5, confirmed: false });
    expect(await screen.findByText("No login form found on this page")).toBeTruthy();
  });

  it("copies a password from a row", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(await screen.findByRole("button", { name: "Copy password for GitLab" }));
    expect(write).toHaveBeenCalledWith("gl-pw");
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "copied" }));
  });

  it("shows the sync status line", async () => {
    answer({ suggested: [], items: [] });
    render(<Main state={unlocked({ status: { pending: 2, lastError: "Can't reach the server." } })} onSettings={() => undefined} />);
    expect(screen.getByRole("status").textContent).toContain("2 changes waiting to sync");
    expect(screen.getByRole("status").textContent).toContain("Can't reach the server.");
  });

  it("opens the details of a row and goes back", async () => {
    answer({ suggested: [], items: [gitlab] });
    const user = userEvent.setup();
    render(<Main state={unlocked()} onSettings={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: "GitLab" }));
    expect(screen.getByRole("heading", { name: "GitLab" })).toBeTruthy();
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
    await user.click(screen.getByRole("button", { name: "Edit" }));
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
      if (req.type === "items") return { suggested: [], items };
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
