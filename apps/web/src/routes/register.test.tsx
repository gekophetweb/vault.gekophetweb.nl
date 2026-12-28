import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { toB64url, type AccountSetup } from "@vault/core";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../App";
import { RegisterPage } from "./register";
import { SessionProvider } from "../session-context";
import { Session } from "../session";
import { IdbStorage } from "../idb-storage";
import { fakeServer, installFastArgon2 } from "../test/fake-server";

const captured: { setup: AccountSetup | null } = { setup: null };
vi.mock("@vault/core", async (orig) => {
  const core = await orig<typeof import("@vault/core")>();
  return {
    ...core,
    createAccount: async (...args: Parameters<typeof core.createAccount>) => {
      captured.setup = await core.createAccount(...args);
      return captured.setup;
    },
  };
});

async function setup() {
  installFastArgon2();
  const server = await fakeServer();
  const session = new Session({
    storage: new IdbStorage(`register-${Math.random()}`),
    local: localStorage,
    fetch: server.fetch,
    baseUrl: "",
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <SessionProvider session={session}>
        <MemoryRouter>
          <RegisterPage />
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
  return { server, user: userEvent.setup() };
}

const PW = "violet tractor moonlit harbor 42";

describe("RegisterPage", () => {
  it("says that each server needs a master password of its own", async () => {
    await setup();
    expect(await screen.findByText(/don't use for another Vault server or region/)).toBeTruthy();
  });

  beforeEach(() => {
    captured.setup = null;
  });

  it("blocks a weak master password", async () => {
    const { server, user } = await setup();
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.type(screen.getByLabelText("Master password"), "hunter2");
    await user.type(screen.getByLabelText("Repeat master password"), "hunter2");
    expect((screen.getByRole("button", { name: /create account/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(server.paths().filter((p) => p !== "/api/regions")).toEqual([]); // nothing about the account
  });

  it("shows and hides each master password field with the eye", async () => {
    const { user } = await setup();
    const pw = screen.getByLabelText("Master password") as HTMLInputElement;
    const pw2 = screen.getByLabelText("Repeat master password") as HTMLInputElement;
    await user.type(pw, PW);
    expect(pw.type).toBe("password");
    const [eye, eye2] = screen.getAllByRole("button", { name: "Show password" });
    await user.click(eye!);
    expect(pw.type).toBe("text");
    expect(pw2.type).toBe("password");
    expect(eye!.getAttribute("aria-label")).toBe("Hide password");
    expect(eye!.getAttribute("aria-pressed")).toBe("true");
    await user.click(eye!);
    expect(pw.type).toBe("password");
    await user.click(eye2!);
    expect(pw2.type).toBe("text");
    // The typed secret never lands in the markup.
    expect(pw.getAttribute("value")).toBeNull();
  });

  it("generates a passphrase, fills both fields and shows it", async () => {
    const { user } = await setup();
    await user.click(screen.getByRole("button", { name: /generate/i }));
    const value = screen.getByTestId("generated").textContent ?? "";
    expect(value.split("-").length).toBeGreaterThanOrEqual(5);
    await user.click(screen.getByRole("button", { name: /use password/i }));
    const pw = screen.getByLabelText("Master password") as HTMLInputElement;
    const pw2 = screen.getByLabelText("Repeat master password") as HTMLInputElement;
    expect(pw.value).toBe(value);
    expect(pw2.value).toBe(value);
    expect(pw.type).toBe("text");
    expect(screen.queryByTestId("generated")).toBeNull();
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    expect((screen.getByRole("button", { name: /create account/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("registers with recoveryAuth, never sends the secrets, and requires 'I saved it'", async () => {
    const { server, user } = await setup();
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.type(screen.getByLabelText("Master password"), PW);
    await user.type(screen.getByLabelText("Repeat master password"), PW);
    await user.click(screen.getByRole("button", { name: /create account/i }));

    const key = await screen.findByTestId("recovery-key");
    const { secrets, registration } = captured.setup!;
    expect(key.textContent).toBe(secrets.recoveryKey);

    const reg = server.state.requests.find((r) => r.path === "/api/auth/register")!;
    expect(Object.keys(reg.body).sort()).toEqual(
      ["authKey", "email", "keys", "kdf", "recoveryAuth", "salt", "wrappedAccountKey", "wrappedAccountKeyRecovery"].sort(),
    );
    expect(reg.body.keys).toEqual(registration.keys);
    expect(server.state.registeredKeys.get("new@example.com")).toEqual(registration.keys);
    expect(reg.body.authKey).toBe(registration.authKey);
    expect(typeof reg.body.recoveryAuth).toBe("string");
    const wire = JSON.stringify(server.state.requests);
    expect(wire).not.toContain(secrets.recoveryKey);
    expect(wire).not.toContain(secrets.recoveryKey.replace(/-/g, ""));
    expect(wire).not.toContain(toB64url(secrets.accountKey));
    expect(wire).not.toContain(PW);

    const next = screen.getByRole("button", { name: /continue/i }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    await user.click(next);
    expect(screen.queryByText(/check your email/i)).toBeNull();

    await user.click(screen.getByLabelText(/i saved my recovery key/i));
    expect(next.disabled).toBe(false);
    await user.click(next);
    expect(await screen.findByText(/check your email/i)).toBeTruthy();
    expect(screen.queryByTestId("recovery-key")).toBeNull();
  });
});
