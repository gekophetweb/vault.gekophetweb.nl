import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../App";
import { VerifyPage } from "./verify";
import { SessionProvider } from "../session-context";
import { Session } from "../session";
import { IdbStorage } from "../idb-storage";
import { fakeServer, installFastArgon2 } from "../test/fake-server";

const PW = "correct horse battery staple";

async function setup(token = "good-token") {
  installFastArgon2();
  const server = await fakeServer({ password: PW });
  const session = new Session({
    storage: new IdbStorage(`verify-${Math.random()}`),
    local: localStorage,
    fetch: server.fetch,
    baseUrl: "",
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <SessionProvider session={session}>
        <MemoryRouter initialEntries={[`/verify?token=${token}`]}>
          <VerifyPage />
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
  return { server, user: userEvent.setup() };
}

const verifyCalls = (server: Awaited<ReturnType<typeof fakeServer>>) =>
  server.state.requests.filter((r) => r.path === "/api/auth/verify-email");

describe("VerifyPage", () => {
  it("does not confirm on opening the link: it asks for the master password first", async () => {
    const { server } = await setup();
    expect(screen.getByLabelText("Master password")).toBeTruthy();
    expect(verifyCalls(server)).toEqual([]);
  });

  it("sends the token with the login key derived from the password, never the password", async () => {
    const { server, user } = await setup();
    await user.type(screen.getByLabelText("Master password"), PW);
    await user.click(screen.getByRole("button", { name: /confirm/i }));
    expect(await screen.findByRole("heading", { name: "Email confirmed" })).toBeTruthy();
    const [call] = verifyCalls(server);
    // The salt comes with the link: each sign-up for an address has its own, and sign-in's is made up until one is confirmed.
    expect(server.state.requests.some((r) => r.path === "/api/auth/prelogin")).toBe(false);
    expect(call!.body).toEqual({ token: "good-token", authKey: server.state.acct.registration.authKey });
    expect(JSON.stringify(server.state.requests)).not.toContain(PW);
  });

  it("a password that doesn't belong to this sign-up says so and lets the user try again", async () => {
    const { user } = await setup();
    await user.type(screen.getByLabelText("Master password"), "not my password at all");
    await user.click(screen.getByRole("button", { name: /confirm/i }));
    expect(await screen.findByText(/doesn't match the sign-up this link belongs to/i)).toBeTruthy();
    expect(screen.getByLabelText("Master password")).toBeTruthy();
  });

  it("a link without a token says so", async () => {
    await setup("");
    expect(screen.getByRole("heading", { name: "This link didn't work" })).toBeTruthy();
  });
});
