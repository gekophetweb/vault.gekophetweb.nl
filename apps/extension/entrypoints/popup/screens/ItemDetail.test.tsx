import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { send } from "../../../src/messages";
import { ItemDetail } from "./ItemDetail";
import { itemRow } from "./test-helpers";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

// RFC 6238 test secret, SHA1: at t = 59 s the 6-digit code is 287082 with 1 s left.
const row = itemRow("a", {
  folderId: "f1",
  payload: {
    name: "GitHub",
    username: "ann",
    password: "s3cret-pw",
    urls: [{ url: "https://github.com/login", match: "domain" }],
    totp: { secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", algorithm: "SHA1", digits: 6, period: 30 },
    notes: "remember me",
    fields: [
      { name: "Pin", value: "1234", hidden: true },
      { name: "Region", value: "EU", hidden: false },
    ],
  },
});
const base = { row, tabUrl: "https://github.com/login" as string | null, tabId: 5 as number | undefined, onBack: vi.fn(), onEdit: vi.fn(), now: () => 59_000 };

/** What the next `fill` requests answer, in order (the last one repeats). */
let fills: unknown[] = [];

beforeEach(() => {
  sendMock.mockReset();
  fills = [];
  sendMock.mockImplementation((async (req: { type: string }) => {
    if (req.type === "folders") return [{ id: "f1", name: "Work", parentId: null }];
    if (req.type === "fill") return fills.length > 1 ? fills.shift() : fills[0];
    return undefined;
  }) as never);
  base.onBack.mockReset();
  base.onEdit.mockReset();
});

describe("ItemDetail", () => {
  it("shows the fields, masks secrets and reveals the password on request", async () => {
    const user = userEvent.setup();
    render(<ItemDetail {...base} />);
    expect(screen.getByRole("heading", { name: "GitHub" })).toBeTruthy();
    expect(screen.getByText("My vault")).toBeTruthy();
    expect(await screen.findByText("Work")).toBeTruthy();
    expect(screen.getByText("ann")).toBeTruthy();
    expect(screen.getByText("remember me")).toBeTruthy();
    expect(screen.getByText("Region")).toBeTruthy();
    expect(screen.getByText("EU")).toBeTruthy();
    expect(screen.queryByText("s3cret-pw")).toBeNull();
    expect(screen.queryByText("1234")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show password" }));
    expect(screen.getByText("s3cret-pw")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Hide password" }));
    expect(screen.queryByText("s3cret-pw")).toBeNull();
  });

  it("copies the password, username and a custom field, and tells the background", async () => {
    const user = userEvent.setup();
    render(<ItemDetail {...base} />);
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(screen.getByRole("button", { name: "Copy password" }));
    expect(write).toHaveBeenLastCalledWith("s3cret-pw");
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "copied" }));
    await user.click(screen.getByRole("button", { name: "Copy username" }));
    expect(write).toHaveBeenLastCalledWith("ann");
    await user.click(screen.getByRole("button", { name: "Copy Pin" }));
    expect(write).toHaveBeenLastCalledWith("1234");
  });

  it("shows the TOTP code with the seconds remaining and copies it", async () => {
    const user = userEvent.setup();
    render(<ItemDetail {...base} />);
    // The code is computed asynchronously: the placeholder dots show first.
    await waitFor(() => expect(screen.getByTestId("totp-code").textContent).toBe("287082"));
    expect(screen.getByLabelText("1 seconds left")).toBeTruthy();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(screen.getByRole("button", { name: "Copy code" }));
    expect(write).toHaveBeenLastCalledWith("287082");
  });

  it("opens the first URL in a new tab", async () => {
    const create = vi.spyOn(browser.tabs, "create").mockResolvedValue({} as never);
    const user = userEvent.setup();
    render(<ItemDetail {...base} />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(create).toHaveBeenCalledWith({ url: "https://github.com/login" });
  });

  it("shows the host Open goes to, as the browser reads it (security review 2026-12-25, seventh round)", () => {
    const r = itemRow("x", { payload: { name: "Bank", urls: [{ url: "https://b\u0430nk.example/bank.example", match: "host" }] } });
    render(<ItemDetail {...base} row={r} />);
    const open = screen.getByRole("button", { name: "Open" });
    // The second letter is a Cyrillic one: written out, that shows.
    expect(document.getElementById(open.getAttribute("aria-describedby")!)?.textContent).toBe("Opens xn--bnk-6cd.example");
  });

  it("reads a scheme-less host:port as https", async () => {
    const create = vi.spyOn(browser.tabs, "create").mockResolvedValue({} as never);
    const user = userEvent.setup();
    const r = itemRow("x", { payload: { name: "Nas", urls: [{ url: "example.com:8080/login", match: "host" }] } });
    render(<ItemDetail {...base} row={r} />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(create).toHaveBeenCalledWith({ url: "https://example.com:8080/login" });
  });

  it.each(["data:text/html,<b>x</b>", "file:///x", "javascript:alert(1)", "chrome://settings"])("never opens %s", (url) => {
    const create = vi.spyOn(browser.tabs, "create").mockResolvedValue({} as never);
    const r = itemRow("x", { payload: { name: "Bad", urls: [{ url, match: "host" }] } });
    render(<ItemDetail {...base} row={r} />);
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it("hides Fill on a page that is not a web page", () => {
    render(<ItemDetail {...base} tabUrl={null} tabId={5} />);
    expect(screen.queryByRole("button", { name: /^Fill/ })).toBeNull();
  });

  it("closes the popup after a successful fill", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);
    fills = [{ filled: true }];
    const user = userEvent.setup();
    render(<ItemDetail {...base} />);
    await user.click(screen.getByRole("button", { name: "Fill GitHub" }));
    expect(sendMock).toHaveBeenCalledWith({ type: "fill", id: "a", vault: "personal", tabId: 5, confirmed: false });
    await waitFor(() => expect(close).toHaveBeenCalled());
  });

  it("asks before filling a different site and re-sends bound to the site shown", async () => {
    fills = [{ filled: false, reason: "needs_confirm", itemSite: "https://github.com", tabSite: "https://evil.test" }, { filled: true }];
    const user = userEvent.setup();
    render(<ItemDetail {...base} tabUrl="https://evil.test/" />);
    await user.click(screen.getByRole("button", { name: "Fill GitHub" }));
    expect(await screen.findByText("This item is for https://github.com. Fill it into https://evil.test?")).toBeTruthy();
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);
    await user.click(screen.getByRole("button", { name: "Fill" }));
    expect(sendMock).toHaveBeenLastCalledWith({ type: "fill", id: "a", vault: "personal", tabId: 5, confirmed: true, site: "https://evil.test" });
    await waitFor(() => expect(close).toHaveBeenCalled());
  });

  it("says the page is not secure for an http page", async () => {
    fills = [{ filled: false, reason: "needs_confirm", itemSite: "https://github.com", tabSite: "http://github.com" }];
    const user = userEvent.setup();
    render(<ItemDetail {...base} tabUrl="http://github.com/" />);
    await user.click(screen.getByRole("button", { name: "Fill GitHub" }));
    expect(await screen.findByText("This page is not secure (http://github.com). This item is for https://github.com. Fill it anyway?")).toBeTruthy();
  });

  it("says so when the item has no website", async () => {
    fills = [{ filled: false, reason: "needs_confirm", itemSite: "", tabSite: "https://evil.test" }];
    const user = userEvent.setup();
    render(<ItemDetail {...base} tabUrl="https://evil.test/" />);
    await user.click(screen.getByRole("button", { name: "Fill GitHub" }));
    expect(await screen.findByText("This item has no website. Fill it into https://evil.test?")).toBeTruthy();
  });

  it("cancels the question without filling", async () => {
    fills = [{ filled: false, reason: "needs_confirm", itemSite: "https://github.com", tabSite: "https://evil.test" }, { filled: true }];
    const user = userEvent.setup();
    render(<ItemDetail {...base} tabUrl="https://evil.test/" />);
    await user.click(screen.getByRole("button", { name: "Fill GitHub" }));
    await screen.findByText(/Fill it into https:\/\/evil\.test/);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/Fill it into/)).toBeNull();
    expect(sendMock.mock.calls.filter(([r]) => r.type === "fill")).toHaveLength(1);
  });

  it.each([
    ["no_form", "No login form found on this page"],
    ["not_web", "This page can't be filled."],
    ["wrong_site", "The page changed. Try again."],
  ])("explains a %s result", async (reason, text) => {
    fills = [{ filled: false, reason }];
    const user = userEvent.setup();
    render(<ItemDetail {...base} />);
    await user.click(screen.getByRole("button", { name: "Fill GitHub" }));
    expect(await screen.findByText(text)).toBeTruthy();
  });

  it("goes to the editor", async () => {
    const user = userEvent.setup();
    render(<ItemDetail {...base} />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(base.onEdit).toHaveBeenCalled();
  });

  it("deletes only after a confirmation", async () => {
    const user = userEvent.setup();
    render(<ItemDetail {...base} />);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(sendMock.mock.calls.some(([r]) => r.type === "deleteItem")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/Move this item to the trash/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByText("Move this item to the trash?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Move to trash" }));
    expect(sendMock).toHaveBeenCalledWith({ type: "deleteItem", id: "a", vault: "personal" });
    await waitFor(() => expect(base.onBack).toHaveBeenCalled());
  });
});
