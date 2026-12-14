import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../App";
import { IdbStorage } from "../idb-storage";
import { Session } from "../session";
import { SessionProvider } from "../session-context";
import { USER_ID, fakeServer, installFastArgon2 } from "../test/fake-server";
import { LoginPage } from "./login";

describe("LoginPage", () => {
  it("asks before it takes an encryption key this device already replaced", async () => {
    installFastArgon2();
    const server = await fakeServer();
    const storage = new IdbStorage(`login-${Math.random()}`);
    const session = new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "" });
    await session.completeLogin(await session.prepareLogin("a@example.com", server.password));
    const rec = (await storage.getAccount(USER_ID))!;
    session.lock();
    await storage.putAccount({ ...rec, accountKeyVersion: 2, keyIds: [...rec.keyIds!, "the-newer-key"] });

    const user = userEvent.setup();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <SessionProvider session={session}>
          <MemoryRouter>
            <LoginPage />
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("checkbox")).toBeNull();
    await user.type(screen.getByLabelText("Master password"), server.password);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toContain("before your last key change");
    expect(session.state().phase).toBe("anon");
    await user.click(screen.getByRole("checkbox", { name: /restored the server from a backup/ }));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await expect.poll(() => session.state().phase).toBe("unlocked");
    session.dispose();
  });

  it("a yes to that question goes when the email changes: it was for the other account", async () => {
    installFastArgon2();
    const server = await fakeServer();
    const storage = new IdbStorage(`login-${Math.random()}`);
    const session = new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "" });
    await session.completeLogin(await session.prepareLogin("a@example.com", server.password));
    const rec = (await storage.getAccount(USER_ID))!;
    session.lock();
    await storage.putAccount({ ...rec, accountKeyVersion: 2, keyIds: [...rec.keyIds!, "the-newer-key"] });

    const user = userEvent.setup();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <SessionProvider session={session}>
          <MemoryRouter>
            <LoginPage />
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>,
    );
    await user.type(screen.getByLabelText("Master password"), server.password);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await user.click(await screen.findByRole("checkbox", { name: /restored the server from a backup/ }));
    const email = screen.getByLabelText("Email");
    await user.clear(email);
    await user.type(email, "a@example.com");
    expect(screen.queryByRole("checkbox")).toBeNull();
    // Asked again: the earlier yes doesn't carry over.
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toContain("before your last key change");
    expect((screen.getByRole("checkbox", { name: /restored the server from a backup/ }) as HTMLInputElement).checked).toBe(false);
    expect(session.state().phase).toBe("anon");
    session.dispose();
  });
});
