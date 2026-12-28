import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PopupError, send } from "../../../src/messages";
import { SignIn } from "./SignIn";
import { DEFAULT_SERVER, popupState, stubPermissions } from "./test-helpers";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);
let perms: ReturnType<typeof stubPermissions>;

beforeEach(() => {
  sendMock.mockReset();
  sendMock.mockResolvedValue(undefined as never);
  perms = stubPermissions();
});

describe("SignIn", () => {
  it("shows the extension version", () => {
    render(<SignIn state={popupState()} />);
    expect(screen.getByText(/^Version \S+$/)).toBeTruthy();
  });

  it("says that each server needs a master password of its own", () => {
    render(<SignIn state={popupState()} />);
    expect(screen.getByText(/don't use for another Vault server or region/)).toBeTruthy();
  });

  it("submits signIn with the email and master password", async () => {
    const user = userEvent.setup();
    render(<SignIn state={popupState()} />);
    await user.type(screen.getByLabelText("Email"), "ann@example.com");
    await user.type(screen.getByLabelText("Master password"), "hunter2!");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(sendMock).toHaveBeenCalledWith({ type: "signIn", email: "ann@example.com", password: "hunter2!" });
  });

  it("shows the 2FA field once the state asks for it and submits submitTotp", async () => {
    const user = userEvent.setup();
    render(<SignIn state={popupState({ totpRequired: true })} />);
    expect(screen.queryByLabelText("Master password")).toBeNull();
    await user.type(screen.getByLabelText("2FA code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    expect(sendMock).toHaveBeenCalledWith({ type: "submitTotp", code: "123456" });
  });

  it("shows the web app's wrong-password message", async () => {
    const user = userEvent.setup();
    sendMock.mockRejectedValue(new PopupError("wrong_password", "Wrong master password"));
    render(<SignIn state={popupState()} />);
    await user.type(screen.getByLabelText("Email"), "ann@example.com");
    await user.type(screen.getByLabelText("Master password"), "x");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Wrong master password.");
  });

  it("shows the confirm-email message with a link to the web app's sign-in", async () => {
    const user = userEvent.setup();
    sendMock.mockRejectedValue(new PopupError("email_unverified", "x"));
    render(<SignIn state={popupState()} />);
    await user.type(screen.getByLabelText("Email"), "ann@example.com");
    await user.type(screen.getByLabelText("Master password"), "x");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Confirm your email address first");
    expect(screen.getByRole("link", { name: /web app/i }).getAttribute("href")).toBe(`${DEFAULT_SERVER}/login`);
  });

  it("shows the notice and links to register and recover on the configured server", () => {
    render(<SignIn state={popupState({ notice: "Your session ended. Sign in again.", server: "http://localhost:5173" })} />);
    expect(screen.getByRole("status").textContent).toContain("Your session ended. Sign in again.");
    expect(screen.getByRole("link", { name: "Create an account" }).getAttribute("href")).toBe("http://localhost:5173/register");
    expect(screen.getByRole("link", { name: "Forgot password" }).getAttribute("href")).toBe("http://localhost:5173/recover");
  });

  it("offers an access button when the server's permission is missing and requests it on click", async () => {
    const user = userEvent.setup();
    perms.contains.mockResolvedValue(false);
    render(<SignIn state={popupState({ server: "http://localhost:5173" })} />);
    const button = await screen.findByRole("button", { name: "Allow access to localhost:5173" });
    await user.click(button);
    expect(perms.request).toHaveBeenCalledWith({ origins: ["http://localhost:5173/*"] });
    await waitFor(() => expect(screen.queryByRole("button", { name: /Allow access/ })).toBeNull());
    expect(perms.contains).toHaveBeenCalledWith({ origins: ["http://localhost:5173/*"] });
  });

  it("does not offer the access button when the permission is there", async () => {
    render(<SignIn state={popupState()} />);
    await waitFor(() => expect(perms.contains).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Allow access/ })).toBeNull();
  });

  it("asks for the new server's permission, then sends setServer", async () => {
    const user = userEvent.setup();
    render(<SignIn state={popupState()} />);
    await user.click(screen.getByText("Advanced"));
    const field = screen.getByLabelText("Server address");
    await user.clear(field);
    await user.type(field, "http://localhost:5173/");
    await user.click(screen.getByRole("button", { name: "Save server" }));
    expect(perms.request).toHaveBeenCalledWith({ origins: ["http://localhost:5173/*"] });
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "setServer", origin: "http://localhost:5173" }));
  });

  it("does not set the server when the permission is refused", async () => {
    const user = userEvent.setup();
    perms.request.mockResolvedValue(false);
    render(<SignIn state={popupState()} />);
    await user.click(screen.getByText("Advanced"));
    const field = screen.getByLabelText("Server address");
    await user.clear(field);
    await user.type(field, "http://localhost:5173");
    await user.click(screen.getByRole("button", { name: "Save server" }));
    expect((await screen.findByRole("alert")).textContent).toContain("access");
    expect(sendMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "setServer" }));
  });

  it("refuses http for a remote host and accepts it for localhost", async () => {
    const user = userEvent.setup();
    render(<SignIn state={popupState()} />);
    await user.click(screen.getByText("Advanced"));
    const field = screen.getByLabelText("Server address");
    await user.clear(field);
    await user.type(field, "http://example.com");
    await user.click(screen.getByRole("button", { name: "Save server" }));
    expect((await screen.findByRole("alert")).textContent).toContain("https");
    expect(perms.request).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "setServer" }));
    await user.clear(field);
    await user.type(field, "http://localhost:3000");
    await user.click(screen.getByRole("button", { name: "Save server" }));
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "setServer", origin: "http://localhost:3000" }));
  });

  it("sends cancelSignIn from the 2FA step with Start over", async () => {
    const user = userEvent.setup();
    render(<SignIn state={popupState({ totpRequired: true })} />);
    await user.click(screen.getByRole("button", { name: "Start over" }));
    expect(sendMock).toHaveBeenCalledWith({ type: "cancelSignIn" });
  });

  it("does not offer Start over on the first step", () => {
    render(<SignIn state={popupState()} />);
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
  });

  it("rejects an address that is not http(s)", async () => {
    const user = userEvent.setup();
    render(<SignIn state={popupState()} />);
    await user.click(screen.getByText("Advanced"));
    const field = screen.getByLabelText("Server address");
    await user.clear(field);
    await user.type(field, "ftp://example.com");
    await user.click(screen.getByRole("button", { name: "Save server" }));
    expect((await screen.findByRole("alert")).textContent).toContain("http");
    expect(perms.request).not.toHaveBeenCalled();
  });
});
