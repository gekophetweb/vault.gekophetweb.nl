import { beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { fakeServer, installFastArgon2 } from "../test/fake-server";
import { renderAt, signedIn } from "../test/render";

beforeEach(() => {
  installFastArgon2();
});

const id = (n: number) => `0190a000-0000-7000-8000-${String(100 + n).padStart(12, "0")}`;

function thread(n: number, over: Record<string, unknown> = {}) {
  return {
    id: id(n),
    type: "feature",
    title: `Thread ${n}`,
    status: "new",
    lastMessageAt: "2026-11-30T10:00:00.000Z",
    unread: false,
    opUnread: false,
    userEmail: `user${n}@example.com`,
    context: null,
    duplicateOf: null,
    duplicateOfVisible: false,
    createdAt: "2026-11-30T09:00:00.000Z",
    entries: [
      { kind: "message", id: id(n + 50), author: "user", body: `Body of ${n}`, createdAt: "2026-11-30T09:00:00.000Z" },
    ],
    ...over,
  };
}

async function setup(threads: Record<string, unknown>[] = [], opts: { operator?: boolean; unread?: number; pageSize?: number } = {}) {
  const server = await fakeServer();
  server.state.isOperator = opts.operator ?? true;
  server.state.feedback.threads = threads;
  server.state.feedback.adminUnread = opts.unread ?? 0;
  if (opts.pageSize) server.state.feedback.pageSize = opts.pageSize;
  const { session } = await signedIn(server);
  return { server, session };
}

const patches = (server: Awaited<ReturnType<typeof setup>>["server"]) =>
  server.state.requests.filter((r) => /^\/api\/admin\/feedback\/[^/]+$/.test(r.path) && "status" in r.body);

describe("operator nav and access", () => {
  it("hides the Admin link for a non-operator and shows it with a badge for an operator", async () => {
    const a = await setup([], { operator: false });
    renderAt(a.session, "/vault");
    await waitFor(() => expect(a.server.paths()).toContain("/api/account"));
    expect(await screen.findByRole("link", { name: "Feedback" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /^Admin/ })).toBeNull();
    expect(a.server.paths()).not.toContain("/api/admin/feedback/unread-count");
    a.session.dispose();

    const b = await setup([], { operator: true, unread: 3 });
    renderAt(b.session, "/vault");
    expect(await screen.findByRole("link", { name: "Admin 3" })).toBeTruthy();
    b.session.dispose();
  });

  it("sends a non-operator on /admin/feedback to /vault", async () => {
    const { server, session } = await setup([thread(1)], { operator: false });
    renderAt(session, "/admin/feedback");
    expect(await screen.findByRole("link", { name: "Trash" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Feedback inbox" })).toBeNull();
    expect(server.paths()).not.toContain("/api/admin/feedback");
    session.dispose();
  });
});

describe("operator session change", () => {
  it("shows no Admin link to a non-operator who signs in after an operator signed out", async () => {
    const { server, session } = await setup([], { operator: true });
    renderAt(session, "/vault");
    expect(await screen.findByRole("link", { name: "Admin" })).toBeTruthy();
    await session.logout(() => true);
    await screen.findByRole("button", { name: /sign in|log in/i });
    server.state.isOperator = false;
    await session.completeLogin(await session.prepareLogin("a@example.com", server.password));
    expect(await screen.findByRole("link", { name: "Feedback" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /^Admin/ })).toBeNull();
    session.dispose();
  });
});

describe("operator list", () => {
  it("shows email, type, title, status, and an unread dot", async () => {
    const { session } = await setup([thread(1, { type: "bug", title: "Crash", opUnread: true }), thread(2, { title: "Dark mode", status: "planned" })]);
    renderAt(session, "/admin/feedback");
    const row = (await screen.findByText("Crash")).closest("a")!;
    expect(within(row).getByText("user1@example.com")).toBeTruthy();
    expect(within(row).getByText(/Bug/)).toBeTruthy();
    expect(within(row).getByLabelText("Unread")).toBeTruthy();
    const other = screen.getByText("Dark mode").closest("a")!;
    expect(within(other).getByText("Planned")).toBeTruthy();
    expect(within(other).queryByLabelText("Unread")).toBeNull();
    session.dispose();
  });

  it("narrows the list with Unread only, and keeps it in the URL", async () => {
    const { server, session } = await setup([thread(1, { title: "Seen" }), thread(2, { title: "Fresh", opUnread: true })]);
    const user = userEvent.setup();
    renderAt(session, "/admin/feedback");
    expect(await screen.findByText("Seen")).toBeTruthy();
    await user.click(screen.getByLabelText("Unread only"));
    await waitFor(() => expect(screen.queryByText("Seen")).toBeNull());
    expect(screen.getByText("Fresh")).toBeTruthy();
    expect(server.state.feedback.queries.at(-1)).toContain("unread=true");
    session.dispose();
  });

  it("filters by type and status", async () => {
    const { server, session } = await setup([
      thread(1, { type: "bug", title: "A bug" }),
      thread(2, { title: "A planned one", status: "planned" }),
    ]);
    const user = userEvent.setup();
    renderAt(session, "/admin/feedback");
    await screen.findByText("A bug");
    await user.selectOptions(screen.getByLabelText("Type"), "bug");
    await waitFor(() => expect(screen.queryByText("A planned one")).toBeNull());
    await user.selectOptions(screen.getByLabelText("Type"), "");
    await user.selectOptions(screen.getByLabelText("Status"), "planned");
    await waitFor(() => expect(screen.queryByText("A bug")).toBeNull());
    expect(server.state.feedback.queries.at(-1)).toContain("status=planned");
    session.dispose();
  });

  it("appends the second page with Load more", async () => {
    const { session } = await setup([thread(1), thread(2), thread(3)], { pageSize: 2 });
    const user = userEvent.setup();
    renderAt(session, "/admin/feedback");
    expect(await screen.findByText("Thread 2")).toBeTruthy();
    expect(screen.queryByText("Thread 3")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Thread 3")).toBeTruthy();
    expect(screen.getByText("Thread 1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    session.dispose();
  });
});

describe("operator thread", () => {
  it("sends one PATCH with the reply text as body when the status changes", async () => {
    const { server, session } = await setup([thread(1)]);
    const user = userEvent.setup();
    renderAt(session, `/admin/feedback/${id(1)}`);
    await screen.findByRole("heading", { name: "Thread 1" });
    await user.type(screen.getByLabelText("Reply"), "Thanks");
    await user.selectOptions(screen.getByLabelText("Status"), "planned");
    await user.click(screen.getByRole("button", { name: "Save status" }));
    await waitFor(() => expect(patches(server)).toHaveLength(1));
    expect(patches(server)[0]!.body).toEqual({ status: "planned", body: "Thanks" });
    expect(await screen.findByText(/changed from New to Planned/)).toBeTruthy();
    expect((screen.getByLabelText("Reply") as HTMLTextAreaElement).value).toBe("");
    expect(server.state.requests.filter((r) => r.path.endsWith("/messages"))).toHaveLength(0);
    session.dispose();
  });

  it("sends a PATCH without body for a status change alone", async () => {
    const { server, session } = await setup([thread(1)]);
    const user = userEvent.setup();
    renderAt(session, `/admin/feedback/${id(1)}`);
    await screen.findByRole("heading", { name: "Thread 1" });
    await user.selectOptions(screen.getByLabelText("Status"), "done");
    await user.click(screen.getByRole("button", { name: "Save status" }));
    await waitFor(() => expect(patches(server)).toHaveLength(1));
    expect(patches(server)[0]!.body).toEqual({ status: "done" });
    // The operator can still reply on a closed thread.
    expect(screen.getByLabelText("Reply")).toBeTruthy();
    session.dispose();
  });

  it("replies as the operator", async () => {
    const { server, session } = await setup([thread(1)]);
    const user = userEvent.setup();
    renderAt(session, `/admin/feedback/${id(1)}`);
    await user.type(await screen.findByLabelText("Reply"), "On it");
    await user.click(screen.getByRole("button", { name: "Send reply" }));
    expect(await screen.findByText("On it")).toBeTruthy();
    expect(server.state.requests.find((r) => r.path === `/api/admin/feedback/${id(1)}/messages`)!.body).toEqual({ body: "On it" });
    session.dispose();
  });

  it("shows Duplicate of only for Duplicate, and the server's validation error without it", async () => {
    const { server, session } = await setup([thread(1), thread(2)]);
    const user = userEvent.setup();
    renderAt(session, `/admin/feedback/${id(1)}`);
    await screen.findByRole("heading", { name: "Thread 1" });
    expect(screen.queryByLabelText("Duplicate of")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Status"), "duplicate");
    expect(screen.getByLabelText("Duplicate of")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save status" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/duplicate/i);
    expect(patches(server)[0]!.body).toEqual({ status: "duplicate" });
    await user.type(screen.getByLabelText("Duplicate of"), id(2));
    await user.click(screen.getByRole("button", { name: "Save status" }));
    await waitFor(() => expect(patches(server)).toHaveLength(2));
    expect(patches(server)[1]!.body).toEqual({ status: "duplicate", duplicateOf: id(2) });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    session.dispose();
  });

  it("shows the bug context as a definition list", async () => {
    const { session } = await setup([
      thread(1, { type: "bug", context: { client: "web", appVersion: "1.2.3", userAgent: "TestAgent/1" } }),
    ]);
    renderAt(session, `/admin/feedback/${id(1)}`);
    const term = await screen.findByText("App version");
    expect(term.tagName).toBe("DT");
    expect(term.nextElementSibling!.textContent).toBe("1.2.3");
    expect(screen.getByText("TestAgent/1").tagName).toBe("DD");
    session.dispose();
  });

  it("does not carry a half-typed reply over to another thread (same page instance)", async () => {
    const { session } = await setup([
      thread(1, { title: "First", status: "duplicate", duplicateOf: id(2) }),
      thread(2, { title: "Second" }),
    ]);
    const user = userEvent.setup();
    renderAt(session, `/admin/feedback/${id(1)}`);
    await user.type(await screen.findByLabelText("Reply"), "half typed");
    await user.click(screen.getByRole("link", { name: "Open the original" }));
    await screen.findByRole("heading", { name: "Second" });
    expect((screen.getByLabelText("Reply") as HTMLTextAreaElement).value).toBe("");
    session.dispose();
  });
});

describe("back to inbox", () => {
  it("keeps the inbox filters", async () => {
    const { session } = await setup([thread(1, { type: "bug", title: "A bug" }), thread(2, { title: "Other" })]);
    const user = userEvent.setup();
    renderAt(session, "/admin/feedback?type=bug");
    await user.click(await screen.findByText("A bug"));
    await user.click(await screen.findByRole("link", { name: "Back to inbox" }));
    await screen.findByText("A bug");
    expect(screen.queryByText("Other")).toBeNull();
    expect((screen.getByLabelText("Type") as HTMLSelectElement).value).toBe("bug");
    session.dispose();
  });
});

describe("feedback text is plain text", () => {
  it("shows an HTML title literally in the list row and the thread heading", async () => {
    const { session } = await setup([thread(1, { title: "<b>x</b>" })]);
    const user = userEvent.setup();
    renderAt(session, "/admin/feedback");
    const row = await screen.findByText("<b>x</b>");
    expect(row.innerHTML).toBe("&lt;b&gt;x&lt;/b&gt;");
    await user.click(row);
    const heading = await screen.findByRole("heading", { name: "<b>x</b>" });
    expect(heading.querySelector("b")).toBeNull();
    session.dispose();
  });
});
