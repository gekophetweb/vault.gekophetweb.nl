import { beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { fakeServer, installFastArgon2 } from "../test/fake-server";
import { renderAt, signedIn } from "../test/render";

beforeEach(() => {
  installFastArgon2();
});

const PLAINTEXT_WARNING =
  "Feedback is readable by the people who run Vault. Never paste passwords, 2FA codes or recovery codes.";
const CLOSED_NOTICE = "This feedback is closed. Something new or still wrong? Send new feedback.";

const id = (n: number) => `0190a000-0000-7000-8000-${String(100 + n).padStart(12, "0")}`;

function thread(n: number, over: Record<string, unknown> = {}) {
  return {
    id: id(n),
    type: "feature",
    title: `Thread ${n}`,
    status: "new",
    lastMessageAt: "2026-11-30T10:00:00.000Z",
    unread: false,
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

async function setup(threads: Record<string, unknown>[] = [], unread = 0) {
  const server = await fakeServer();
  server.state.feedback.threads = threads;
  server.state.feedback.unread = unread;
  const { session } = await signedIn(server);
  return { server, session };
}

describe("feedback nav", () => {
  it("shows the unread count next to Feedback, and no badge at 0", async () => {
    const a = await setup([], 2);
    renderAt(a.session, "/vault");
    expect(await screen.findByRole("link", { name: "Feedback 2" })).toBeTruthy();
    a.session.dispose();

    const b = await setup([], 0);
    renderAt(b.session, "/vault");
    await waitFor(() => expect(b.server.paths()).toContain("/api/feedback/unread-count"));
    expect(await screen.findByRole("link", { name: "Feedback" })).toBeTruthy();
    b.session.dispose();
  });
});

describe("feedback list", () => {
  const threads = () => [
    thread(1, { type: "bug", title: "Crash on unlock" }),
    thread(2, { title: "Dark mode" }),
    thread(3, { title: "Old request", status: "done" }),
  ];

  it("hides closed threads by default; Show reveals them", async () => {
    const { session } = await setup(threads());
    const user = userEvent.setup();
    renderAt(session, "/feedback");
    expect(await screen.findByText("Crash on unlock")).toBeTruthy();
    expect(screen.queryByText("Old request")).toBeNull();
    expect(screen.getByText(/1 closed hidden/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show" }));
    expect(await screen.findByText("Old request")).toBeTruthy();
    expect((screen.getByLabelText("Show closed") as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText(/closed hidden/)).toBeNull();
    session.dispose();
  });

  it("sends closed=true when closed is in the URL, and keeps the type filter on reload", async () => {
    const { server, session } = await setup(threads());
    const user = userEvent.setup();
    const first = renderAt(session, "/feedback");
    await screen.findByText("Dark mode");
    await user.selectOptions(screen.getByLabelText("Type"), "bug");
    await waitFor(() => expect(screen.queryByText("Dark mode")).toBeNull());
    expect(screen.getByText("Crash on unlock")).toBeTruthy();
    expect(server.state.feedback.queries.at(-1)).toContain("type=bug");
    first.unmount();
    renderAt(session, "/feedback?type=bug&closed=1");
    expect(await screen.findByText("Crash on unlock")).toBeTruthy();
    expect((screen.getByLabelText("Type") as HTMLSelectElement).value).toBe("bug");
    expect((screen.getByLabelText("Show closed") as HTMLInputElement).checked).toBe(true);
    expect(server.state.feedback.queries.at(-1)).toContain("closed=true");
    session.dispose();
  });

  it("filters by status from the URL", async () => {
    const { session } = await setup(threads());
    renderAt(session, "/feedback?status=done");
    expect(await screen.findByText("Old request")).toBeTruthy();
    expect(screen.queryByText("Dark mode")).toBeNull();
    expect((screen.getByLabelText("Status") as HTMLSelectElement).value).toBe("done");
    session.dispose();
  });

  it("marks unread threads with a dot labelled Unread, whatever changed", async () => {
    const { session } = await setup([
      thread(1, { title: "Changed status", status: "planned", unread: true }),
      thread(2, { title: "Seen" }),
    ]);
    renderAt(session, "/feedback");
    const row = (await screen.findByText("Changed status")).closest("a")!;
    expect(within(row).getByText("Unread")).toBeTruthy();
    expect(within(row).queryByText("New reply")).toBeNull();
    expect(within(screen.getByText("Seen").closest("a")!).queryByText("Unread")).toBeNull();
    session.dispose();
  });

  it("links an empty list to New feedback", async () => {
    const { session } = await setup([]);
    renderAt(session, "/feedback");
    const empty = await screen.findByText(/No feedback yet/);
    expect(within(empty).getByRole("link", { name: "New feedback" }).getAttribute("href")).toBe(
      "/feedback/new",
    );
    session.dispose();
  });
});

describe("new feedback", () => {
  it("warns about plaintext, shows the technical details only for a bug, and sends context for a bug", async () => {
    const { server, session } = await setup();
    const user = userEvent.setup();
    renderAt(session, "/feedback/new");
    expect(await screen.findByText(PLAINTEXT_WARNING)).toBeTruthy();
    expect(screen.queryByText("Technical details we'll attach")).toBeNull();
    await user.click(screen.getByRole("radio", { name: "Bug" }));
    expect(screen.getByText("Technical details we'll attach")).toBeTruthy();
    expect(screen.getByText(/"client": "web"/)).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: "Feature request" }));
    expect(screen.queryByText("Technical details we'll attach")).toBeNull();
    await user.click(screen.getByRole("radio", { name: "Bug" }));
    await user.type(screen.getByLabelText("Title"), "It breaks");
    await user.type(screen.getByLabelText("Message"), "Steps to reproduce");
    await user.click(screen.getByRole("button", { name: "Send feedback" }));
    expect(await screen.findByRole("heading", { name: "It breaks" })).toBeTruthy();
    const sent = server.state.requests.find((r) => r.path === "/api/feedback" && r.body.title)!;
    expect(sent.body).toMatchObject({
      type: "bug",
      title: "It breaks",
      body: "Steps to reproduce",
      context: { client: "web" },
    });
    session.dispose();
  });

  it("sends no context for a feature request", async () => {
    const { server, session } = await setup();
    const user = userEvent.setup();
    renderAt(session, "/feedback/new");
    await user.type(await screen.findByLabelText("Title"), "Dark mode");
    await user.type(screen.getByLabelText("Message"), "Please");
    await user.click(screen.getByRole("button", { name: "Send feedback" }));
    expect(await screen.findByRole("heading", { name: "Dark mode" })).toBeTruthy();
    const sent = server.state.requests.find((r) => r.path === "/api/feedback" && r.body.title)!;
    expect(sent.body.type).toBe("feature");
    expect("context" in sent.body).toBe(false);
    session.dispose();
  });
});

describe("feedback thread", () => {
  it("replies on an open thread and shows the reply", async () => {
    const { session } = await setup([thread(1, { title: "Open one" })]);
    const user = userEvent.setup();
    renderAt(session, `/feedback/${id(1)}`);
    expect(await screen.findByRole("heading", { name: "Open one" })).toBeTruthy();
    expect(screen.getByText("Body of 1")).toBeTruthy();
    await user.type(screen.getByLabelText("Reply"), "More detail");
    await user.click(screen.getByRole("button", { name: "Send reply" }));
    expect(await screen.findByText("More detail")).toBeTruthy();
    expect((screen.getByLabelText("Reply") as HTMLTextAreaElement).value).toBe("");
    session.dispose();
  });

  it("shows operator messages and status changes in order", async () => {
    const entries = [
      { kind: "message", id: id(60), author: "user", body: "First", createdAt: "2026-11-30T09:00:00.000Z" },
      { kind: "status", id: id(61), from: "new", to: "planned", createdAt: "2026-11-30T10:00:00.000Z" },
      { kind: "message", id: id(62), author: "operator", body: "On it", createdAt: "2026-11-30T11:00:00.000Z" },
    ];
    const { session } = await setup([thread(1, { status: "planned", entries })]);
    renderAt(session, `/feedback/${id(1)}`);
    expect(await screen.findByText("On it")).toBeTruthy();
    expect(screen.getByText(/New to Planned/)).toBeTruthy();
    session.dispose();
  });

  it("has no reply box on a closed thread, only the notice with a link", async () => {
    const { session } = await setup([thread(1, { status: "done", title: "Shipped" })]);
    renderAt(session, `/feedback/${id(1)}`);
    expect(await screen.findByRole("heading", { name: "Shipped" })).toBeTruthy();
    expect(screen.queryByLabelText("Reply")).toBeNull();
    const notice = screen.getByText(/This feedback is closed\./);
    expect(notice.textContent).toBe(CLOSED_NOTICE);
    expect(within(notice).getByRole("link", { name: "Send new feedback" }).getAttribute("href")).toBe(
      "/feedback/new",
    );
    session.dispose();
  });

  it("keeps the typed text and shows the notice when the thread closed meanwhile (409 thread_closed)", async () => {
    const { server, session } = await setup([thread(1)]);
    const user = userEvent.setup();
    renderAt(session, `/feedback/${id(1)}`);
    await user.type(await screen.findByLabelText("Reply"), "Too late");
    server.state.feedback.closeOnReply = true;
    await user.click(screen.getByRole("button", { name: "Send reply" }));
    expect((await screen.findByText(/This feedback is closed\./)).textContent).toBe(CLOSED_NOTICE);
    expect(screen.getByDisplayValue("Too late")).toBeTruthy();
    session.dispose();
  });

  it("shows 'doesn't exist' at once for a thread the server answers 404 for (no retries)", async () => {
    const { session } = await setup([]);
    renderAt(session, `/feedback/${id(9)}`);
    expect(await screen.findByText("This feedback doesn't exist.", {}, { timeout: 1000 })).toBeTruthy();
    session.dispose();
  });

  it("marks the thread read: the unread count is fetched again", async () => {
    const { server, session } = await setup([thread(1, { unread: true })], 1);
    renderAt(session, `/feedback/${id(1)}`);
    await screen.findByRole("heading", { name: "Thread 1" });
    await waitFor(() =>
      expect(server.paths().filter((p) => p === "/api/feedback/unread-count").length).toBeGreaterThan(1),
    );
    session.dispose();
  });

  it("names a duplicate, linking the original only when it is visible", async () => {
    const { session } = await setup([
      thread(1, { status: "duplicate", duplicateOf: id(2), duplicateOfVisible: true }),
      thread(3, { status: "duplicate", duplicateOf: null, duplicateOfVisible: false }),
    ]);
    const first = renderAt(session, `/feedback/${id(1)}`);
    expect(await screen.findByText("Duplicate of an existing request")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the original" }).getAttribute("href")).toBe(`/feedback/${id(2)}`);
    first.unmount();
    renderAt(session, `/feedback/${id(3)}`);
    expect(await screen.findByText("Duplicate of an existing request")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open the original" })).toBeNull();
    session.dispose();
  });

  it("renders message text literally, never as HTML (Review Focus 1)", async () => {
    const evil = "<img src=x onerror=alert(1)>";
    const { session } = await setup([
      thread(1, {
        entries: [{ kind: "message", id: id(60), author: "user", body: evil, createdAt: "2026-11-30T09:00:00.000Z" }],
      }),
    ]);
    const { container } = renderAt(session, `/feedback/${id(1)}`);
    expect(await screen.findByText(evil)).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    session.dispose();
  });
});
