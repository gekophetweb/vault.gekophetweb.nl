import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IdbStorage } from "../idb-storage";
import { goToOrigin } from "../regions";
import { Session } from "../session";
import { TWO_REGIONS, fakeServer, installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";

vi.mock("../regions", async (orig) => ({ ...(await orig<object>()), goToOrigin: vi.fn() }));
const goMock = vi.mocked(goToOrigin);

beforeEach(() => {
  installFastArgon2();
  goMock.mockReset();
});

async function openAt(path: string, regions: typeof TWO_REGIONS | null = TWO_REGIONS) {
  const server = await fakeServer(regions ? { regions } : {});
  const session = new Session({ storage: new IdbStorage(`rp-${Math.random()}`), local: localStorage, fetch: server.fetch, baseUrl: "" });
  await session.ready;
  renderAt(session, path);
  return userEvent.setup();
}

describe("region picker", () => {
  it("shows the current region on sign-in and goes to the other region's sign-in page", async () => {
    const user = await openAt("/login");
    const select = (await screen.findByLabelText("Region")) as HTMLSelectElement;
    expect(select.selectedOptions[0]?.textContent).toBe("EU");
    await user.selectOptions(select, "usa");
    expect(goMock).toHaveBeenCalledWith("https://usa.vault.example.test/login");
  });

  it("carries nothing typed into the other region's address", async () => {
    const user = await openAt("/login");
    await user.type(screen.getByLabelText("Email"), "ann@example.com");
    await user.selectOptions(await screen.findByLabelText("Region"), "usa");
    const url = goMock.mock.calls[0]![0];
    expect(url).not.toContain("?");
    expect(url).not.toContain("ann");
  });

  it("says on sign-up where the vault is stored", async () => {
    await openAt("/register");
    expect(await screen.findByLabelText("Region")).toBeTruthy();
    expect(screen.getByText("Your vault is stored in the EU region.")).toBeTruthy();
  });

  it("is on the recover page", async () => {
    await openAt("/recover");
    expect(await screen.findByLabelText("Region")).toBeTruthy();
  });

  it("is not there with a single region", async () => {
    await openAt("/login", null);
    await screen.findByLabelText("Email");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByLabelText("Region")).toBeNull();
  });
});
