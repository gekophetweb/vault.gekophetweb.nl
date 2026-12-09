import { beforeEach, describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import { TWO_REGIONS, fakeServer, installFastArgon2 } from "../test/fake-server";
import { renderAt, signedIn } from "../test/render";

beforeEach(() => {
  installFastArgon2();
});

const SETTINGS_COPY =
  "Your data is stored in the EU region (vault.example.test). Accounts are separate per region. To use another region, sign out and create an account there.";

describe("region shown after sign-in", () => {
  it("unlock names the region and offers no switch", async () => {
    const server = await fakeServer({ regions: TWO_REGIONS });
    const { session } = await signedIn(server);
    session.lock();
    renderAt(session, "/unlock");
    expect(await screen.findByText("Region: EU")).toBeTruthy();
    expect(screen.queryByLabelText("Region")).toBeNull();
    session.dispose();
  });

  it("Settings says where the data is stored", async () => {
    const server = await fakeServer({ regions: TWO_REGIONS });
    const { session } = await signedIn(server);
    renderAt(session, "/vault/settings");
    const block = within(await screen.findByRole("region", { name: "Region" }));
    expect(block.getByText(SETTINGS_COPY)).toBeTruthy();
    session.dispose();
  });

  it("shows neither with a single region", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    renderAt(session, "/vault/settings");
    await screen.findByRole("heading", { name: "Settings" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("region", { name: "Region" })).toBeNull();
    session.dispose();
  });

  it("unlock shows no region with a single region", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    session.lock();
    renderAt(session, "/unlock");
    await screen.findByLabelText("Master password");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/^Region:/)).toBeNull();
    session.dispose();
  });
});
