import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { teamWorld } from "../test/teams";

beforeEach(() => {
  installFastArgon2();
});

describe("DeviceVouchBanner (a device waiting to be confirmed)", () => {
  it("shows nothing on a confirmed device", async () => {
    const w = await teamWorld();
    renderAt(w.session, "/teams");
    await screen.findByRole("heading", { name: "Teams" });
    expect(screen.queryByRole("heading", { name: "Confirm this device" })).toBeNull();
    w.session.dispose();
  });

  it("asks for another device; 'I have no other device' warns first, and only then vouches", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    let unvouched = true;
    vi.spyOn(account, "deviceUnvouched").mockImplementation(() => unvouched);
    const vouch = vi.spyOn(account, "vouchThisDevice").mockImplementation(async () => {
      unvouched = false;
    });
    const user = userEvent.setup();
    renderAt(w.session, "/teams");

    await screen.findByRole("heading", { name: "Confirm this device" });
    expect(screen.getByText(/until another of your devices confirms it/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "I have no other device" }));
    // The warning comes first: nothing is vouched yet.
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(screen.getByText(/Only continue if you aren.t signed in anywhere else/)).toBeTruthy();
    expect(vouch).not.toHaveBeenCalled();

    // Cancel goes back without vouching.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(vouch).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "I have no other device" }));
    await user.click(screen.getByRole("button", { name: "I have no other device, open my teams" }));
    expect(vouch).toHaveBeenCalledTimes(1);
    // The banner goes once the account says so (any account change re-reads it).
    (account as unknown as { emit(): void }).emit();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Confirm this device" })).toBeNull());
    w.session.dispose();
  });

  it("the vault's sidebar points to it", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.account!, "deviceUnvouched").mockReturnValue(true);
    const user = userEvent.setup();
    renderAt(w.session, "/vault");
    const notice = await screen.findByText(/This device waits to be confirmed by another of your devices/);
    await user.click(notice.querySelector("button")!);
    await screen.findByRole("heading", { name: "Confirm this device" });
    w.session.dispose();
  });
});
