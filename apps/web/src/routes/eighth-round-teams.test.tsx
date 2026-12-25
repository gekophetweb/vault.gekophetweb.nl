import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { teamWorld } from "../test/teams";

// Security review 2026-12-25, eighth round.
beforeEach(() => {
  installFastArgon2();
});

describe("a team closed at an admin's list in which they changed their key and are no admin any more", () => {
  it.each([true, false])("the Teams page names who to check with and who can be removed apart (their address known: %s)", async (known) => {
    const w = await teamWorld();
    const account = w.session.account!;
    Object.defineProperty(account, "signedRosters", { value: true });
    const left = "0190a000-0000-7000-8000-0000000000c3";
    vi.spyOn(account, "teamsAwaitingCheck").mockReturnValue([
      {
        id: "closed-team",
        trustState: "waiting_check",
        admin: "0190a000-0000-7000-8000-0000000000b2",
        adminEmail: "b@example.com",
        canRemove: true,
        handoverAdmin: left,
        ...(known ? { handoverAdminEmail: "m@example.com" } : {}),
      },
    ]);
    const remove = vi.spyOn(account, "remove").mockResolvedValue();
    const asked = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderAt(w.session, "/teams");
    expect(await screen.findByText("Waiting for your check with b@example.com")).toBeTruthy();
    const who = known ? "m@example.com" : "the admin who changed their key";
    expect(screen.getByText(new RegExp(`^${known ? "m@example.com" : "An admin"} changed their own key in this team`))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: `Remove ${who}` }));
    expect(asked).toHaveBeenCalledWith(`Remove ${who} from this team?`);
    await waitFor(() => expect(remove).toHaveBeenCalledWith("closed-team", left, known ? { emails: new Map([[left, "m@example.com"]]) } : {}));
    w.session.dispose();
  });
});
