import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PopupError, send } from "../../../src/messages";
import { ItemForm } from "./ItemForm";
import { itemRow } from "./test-helpers";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

const VAULTS = [
  { id: "personal", name: "My vault", kind: "main" as const },
  { id: "t1", name: "Team Blue", kind: "team" as const },
];
const FOLDERS: Record<string, { id: string; name: string; parentId: string | null }[]> = {
  personal: [{ id: "fp", name: "Personal stuff", parentId: null }],
  t1: [{ id: "ft", name: "Team stuff", parentId: null }],
};

type Props = Parameters<typeof ItemForm>[0];
const base = { tabUrl: "https://www.example.com/login?x" as string | null, vaults: VAULTS, vaultChoice: "all", onBack: vi.fn(), onSaved: vi.fn() };
const add = (over: Partial<Props> = {}) => ({ target: null, item: null, ...base, ...over }) as Props;

const saves = () => sendMock.mock.calls.map((c) => c[0] as { type: string; [k: string]: unknown }).filter((r) => r.type === "saveItem");

beforeEach(() => {
  sendMock.mockReset();
  base.onBack.mockReset();
  base.onSaved.mockReset();
  sendMock.mockImplementation((async (req: { type: string; vault?: string }) => {
    if (req.type === "folders") return FOLDERS[req.vault ?? ""] ?? [];
    if (req.type === "saveItem") return "new-id";
    return undefined;
  }) as never);
});

const value = (name: RegExp | string) => (screen.getByLabelText(name) as HTMLInputElement).value;

describe("ItemForm - add", () => {
  it("prefills the site address with the host rule and the name from the host", async () => {
    render(<ItemForm {...add()} />);
    expect(screen.getByRole("heading", { name: "Add item" })).toBeTruthy();
    expect(value("Website 1")).toBe("https://www.example.com");
    expect((screen.getByLabelText("Match rule 1") as HTMLSelectElement).value).toBe("host");
    expect(value("Name")).toBe("example.com");
  });

  it("has no website row and an empty name on a page that isn't a web page", () => {
    render(<ItemForm {...add({ tabUrl: null })} />);
    expect(screen.queryByLabelText("Website 1")).toBeNull();
    expect(value("Name")).toBe("");
  });

  it("strips only a leading www from the name", () => {
    render(<ItemForm {...add({ tabUrl: "https://login.www.example.com/" })} />);
    expect(value("Name")).toBe("login.www.example.com");
  });

  it("defaults the vault to personal with 'all' and to the team with a team choice", async () => {
    const { unmount } = render(<ItemForm {...add()} />);
    expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("personal");
    expect(within(screen.getByLabelText("Vault")).getAllByRole("option").map((o) => o.textContent)).toEqual(["My vault", "Team: Team Blue"]);
    unmount();
    render(<ItemForm {...add({ vaultChoice: "t1" })} />);
    expect((screen.getByLabelText("Vault") as HTMLSelectElement).value).toBe("t1");
    expect(await screen.findByRole("option", { name: "Team stuff" })).toBeTruthy();
  });

  it("reloads the folders when the vault changes and resets the folder", async () => {
    const user = userEvent.setup();
    render(<ItemForm {...add()} />);
    await user.selectOptions(await screen.findByLabelText("Folder"), "fp");
    await user.selectOptions(screen.getByLabelText("Vault"), "t1");
    expect(await screen.findByRole("option", { name: "Team stuff" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Personal stuff" })).toBeNull();
    expect((screen.getByLabelText("Folder") as HTMLSelectElement).value).toBe("");
  });

  it("saves with id null, the chosen vault and folder, then reports the saved item", async () => {
    const user = userEvent.setup();
    render(<ItemForm {...add()} />);
    await user.selectOptions(screen.getByLabelText("Vault"), "t1");
    await user.selectOptions(await screen.findByLabelText("Folder"), "ft");
    await user.type(screen.getByLabelText("Username"), "ann");
    await user.type(screen.getByLabelText("Password"), "pw-1");
    await user.type(screen.getByLabelText("Notes"), "hello");
    await user.click(screen.getByRole("checkbox", { name: "Favourite" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(base.onSaved).toHaveBeenCalledWith({ vault: "t1", id: "new-id" }));
    const [req] = saves();
    expect(req).toMatchObject({ id: null, vault: "t1", folderId: "ft" });
    expect(req?.payload).toMatchObject({
      name: "example.com",
      username: "ann",
      password: "pw-1",
      notes: "hello",
      favorite: true,
      urls: [{ url: "https://www.example.com", match: "host" }],
    });
  });

  it("needs a name", async () => {
    const user = userEvent.setup();
    render(<ItemForm {...add({ tabUrl: null })} />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/name/i);
    expect(saves()).toHaveLength(0);
  });

  it("accepts a TOTP secret or an otpauth link and blocks saving an invalid one", async () => {
    const user = userEvent.setup();
    render(<ItemForm {...add()} />);
    await user.type(screen.getByLabelText("Two-factor secret"), "not a secret!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/setup key|otpauth/i);
    expect(saves()).toHaveLength(0);

    await user.clear(screen.getByLabelText("Two-factor secret"));
    await user.type(screen.getByLabelText("Two-factor secret"), "otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ&digits=8");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]?.payload).toMatchObject({ totp: { secret: "GEZDGNBVGY3TQOJQ", digits: 8 } });
  });

  it("shows a save error and stays open", async () => {
    sendMock.mockImplementation((async (req: { type: string }) => {
      if (req.type === "saveItem") throw new PopupError("network", "x");
      return [];
    }) as never);
    const user = userEvent.setup();
    render(<ItemForm {...add()} />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/reach the server/);
    expect(base.onSaved).not.toHaveBeenCalled();
  });

  it("'Use this password' puts the generated value into the password field", async () => {
    const user = userEvent.setup();
    render(<ItemForm {...add()} />);
    await user.click(screen.getByRole("button", { name: "Generate" }));
    const v = (await screen.findByTestId("generated")).textContent ?? "";
    expect(v).not.toBe("");
    await user.click(screen.getByRole("button", { name: "Use this password" }));
    expect(value("Password")).toBe(v);
    expect(screen.queryByTestId("generated")).toBeNull();
  });

  it("goes back without saving", async () => {
    const user = userEvent.setup();
    render(<ItemForm {...add()} />);
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(base.onBack).toHaveBeenCalled();
    expect(saves()).toHaveLength(0);
  });
});

const existing = itemRow("a", {
  vault: "t1",
  vaultName: "Team: Blue",
  team: true,
  folderId: "ft",
  payload: {
    name: "GitHub",
    username: "ann",
    password: "old-pw",
    urls: [{ url: "https://github.com", match: "host" }],
    totp: { secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", algorithm: "SHA1", digits: 6, period: 30 },
    fields: [{ name: "Pin", value: "1234", hidden: true }],
    passwordHistory: [{ password: "older", changedAt: "2026-01-01T00:00:00.000Z" }],
    favorite: true,
  },
});
const edit = (over: Partial<Props> = {}) => ({ target: { vault: "t1", id: "a" }, item: existing, ...base, ...over }) as Props;

describe("ItemForm - edit", () => {
  it("loads the item, shows the vault read-only and keeps fields and history on save", async () => {
    const user = userEvent.setup();
    render(<ItemForm {...edit()} />);
    expect(screen.getByRole("heading", { name: "Edit item" })).toBeTruthy();
    expect(value("Name")).toBe("GitHub");
    expect(value("Username")).toBe("ann");
    expect(value("Password")).toBe("old-pw");
    expect(value("Website 1")).toBe("https://github.com");
    expect((screen.getByLabelText("Match rule 1") as HTMLSelectElement).value).toBe("host");
    expect(screen.queryByLabelText("Vault")).toBeNull();
    expect(screen.getByText("Team: Blue")).toBeTruthy();
    expect(screen.getByText("Everyone in this team can see it.")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: "Favourite" }) as HTMLInputElement).checked).toBe(true);
    expect(await screen.findByRole("option", { name: "Team stuff" })).toBeTruthy();
    expect((screen.getByLabelText("Folder") as HTMLSelectElement).value).toBe("ft");

    await user.clear(screen.getByLabelText("Username"));
    await user.type(screen.getByLabelText("Username"), "bob");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(base.onSaved).toHaveBeenCalledWith({ vault: "t1", id: "new-id" }));
    expect(saves()[0]).toMatchObject({ id: "a", vault: "t1", folderId: "ft" });
    expect(saves()[0]?.payload).toMatchObject({
      username: "bob",
      password: "old-pw",
      fields: existing.payload.fields,
      passwordHistory: existing.payload.passwordHistory,
      totp: existing.payload.totp,
    });
  });

  it("sends the changed password; the background records the old one in the history", async () => {
    const user = userEvent.setup();
    render(<ItemForm {...edit()} />);
    await user.clear(screen.getByLabelText("Password"));
    await user.type(screen.getByLabelText("Password"), "brand-new");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]?.payload).toMatchObject({ password: "brand-new", passwordHistory: existing.payload.passwordHistory });
  });

  it("saves on top of the version it was opened on, with the opened payload as the base", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ItemForm {...edit()} />);
    // A remote change arrives while the form is open: the live row differs from the opened one.
    const live = itemRow("a", {
      vault: "t1",
      vaultName: "Team Blue",
      revision: 2,
      version: "v-remote",
      payload: { name: "GitHub", username: "remote", fields: [{ name: "Remote", value: "x", hidden: false }] },
    });
    rerender(<ItemForm {...edit({ item: live })} />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]?.builtOn).toEqual({
      id: "a",
      revision: existing.revision,
      version: existing.version,
      updatedAt: existing.updatedAt,
      folderId: "ft",
      payload: existing.payload,
    });
    expect(saves()[0]?.payload).toMatchObject({ fields: existing.payload.fields, passwordHistory: existing.payload.passwordHistory });
  });

  it("sends no builtOn when adding", async () => {
    const user = userEvent.setup();
    render(<ItemForm {...add()} />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).not.toHaveProperty("builtOn");
  });

  it("removes the stored TOTP secret on request", async () => {
    const user = userEvent.setup();
    render(<ItemForm {...edit()} />);
    await user.click(screen.getByRole("button", { name: "Remove two-factor secret" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect((saves()[0]?.payload as { totp?: unknown }).totp).toBeUndefined();
  });

  it("does not overwrite what the user typed when the live item changes", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ItemForm {...edit()} />);
    await user.clear(screen.getByLabelText("Username"));
    await user.type(screen.getByLabelText("Username"), "typing");
    rerender(<ItemForm {...edit({ item: itemRow("a", { vault: "t1", vaultName: "Team Blue", payload: { name: "Renamed", username: "remote" } }) })} />);
    expect(value("Username")).toBe("typing");
    expect(value("Name")).toBe("GitHub");
  });

  it("keeps the edits and disables Save when the item disappears", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ItemForm {...edit()} />);
    await user.clear(screen.getByLabelText("Username"));
    await user.type(screen.getByLabelText("Username"), "typing");
    rerender(<ItemForm {...edit({ item: null })} />);
    expect(screen.getByText("This item was removed or is unavailable.")).toBeTruthy();
    expect(value("Username")).toBe("typing");
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(base.onBack).toHaveBeenCalled();
  });
});
