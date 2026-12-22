import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../App";
import { RecoverPage } from "./recover";
import { SessionProvider } from "../session-context";
import { Session } from "../session";
import { IdbStorage } from "../idb-storage";
import { fakeServer, installFastArgon2 } from "../test/fake-server";

const PW = "violet tractor moonlit harbor 42";

describe("RecoverPage", () => {
  it("with 2FA on, lets go of the new password at the code step and sends the same keys with the code", async () => {
    installFastArgon2();
    const server = await fakeServer({ totp: "123456" });
    const session = new Session({ storage: new IdbStorage(`recover-${Math.random()}`), local: localStorage, fetch: server.fetch, baseUrl: "" });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <SessionProvider session={session}>
          <MemoryRouter>
            <RecoverPage />
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Email"));
    await user.type(screen.getByLabelText("Email"), "a@example.com");
    await user.type(screen.getByLabelText("Recovery key"), server.state.acct.secrets.recoveryKey);
    await user.click(screen.getByRole("button", { name: /continue/i }));

    await user.type(await screen.findByLabelText("New master password"), PW);
    await user.type(screen.getByLabelText("Repeat new master password"), PW);
    await user.click(screen.getByRole("button", { name: /set new master password/i }));

    const code = await screen.findByLabelText("Code from your authenticator app");
    // The password fields (and the password in them) are gone while the code is awaited.
    expect(screen.queryByLabelText("New master password")).toBeNull();
    expect(document.body.innerHTML).not.toContain(PW);
    await user.type(code, "123456");
    await user.click(screen.getByRole("button", { name: /set new master password/i }));

    await screen.findByText("Save your new recovery key");
    const recs = server.state.requests.filter((r) => r.path === "/api/auth/recover").map((r) => r.body);
    expect(recs).toHaveLength(2);
    expect(recs[1]!.totpCode).toBe("123456");
    expect(recs[1]!.authKey).toBe(recs[0]!.authKey);
    expect(recs[1]!.newRecovery).toEqual(recs[0]!.newRecovery);
  });
});
