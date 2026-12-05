import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RegionsInfo } from "@vault/api-client";
import { send, type Request } from "../../../src/messages";
import { Settings } from "./Settings";
import { SignIn } from "./SignIn";
import { Unlock } from "./Unlock";
import { DEFAULT_SERVER, popupState, stubPermissions } from "./test-helpers";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

const TWO: RegionsInfo = {
  current: "eu",
  regions: [
    { id: "eu", name: "EU", origin: DEFAULT_SERVER },
    { id: "usa", name: "USA", origin: "https://usa.vault.example.test" },
  ],
};

function answerRegions(list: RegionsInfo | null) {
  sendMock.mockImplementation((async (req: Request) => (req.type === "regions" ? list : undefined)) as never);
}
const sent = (type: string) => sendMock.mock.calls.map((c) => c[0] as Request).filter((r) => r.type === type);
const settle = () => new Promise((r) => setTimeout(r, 30));

beforeEach(() => {
  sendMock.mockReset();
});

describe("region dropdown on sign-in", () => {
  it("shows the current region and switches server after the browser grants access", async () => {
    const perms = stubPermissions();
    answerRegions(TWO);
    const user = userEvent.setup();
    render(<SignIn state={popupState()} />);
    const select = (await screen.findByLabelText("Region")) as HTMLSelectElement;
    expect(select.selectedOptions[0]?.textContent).toBe("EU");
    await user.selectOptions(select, "usa");
    expect(perms.request).toHaveBeenCalledWith({ origins: ["https://usa.vault.example.test/*"] });
    await waitFor(() => expect(sent("setServer")).toEqual([{ type: "setServer", origin: "https://usa.vault.example.test" }]));
  });

  it("stays on the current region when the browser refuses access", async () => {
    stubPermissions(true, false);
    answerRegions(TWO);
    const user = userEvent.setup();
    render(<SignIn state={popupState()} />);
    const select = (await screen.findByLabelText("Region")) as HTMLSelectElement;
    await user.selectOptions(select, "usa");
    expect((await screen.findByRole("alert")).textContent).toContain("The browser did not give the extension access to that address.");
    expect(sent("setServer")).toEqual([]);
    expect(select.value).toBe("eu");
  });

  it("is not there without a list", async () => {
    stubPermissions();
    answerRegions(null);
    render(<SignIn state={popupState()} />);
    await settle();
    expect(screen.queryByLabelText("Region")).toBeNull();
  });

  it("is not there for a server outside its own list", async () => {
    stubPermissions();
    answerRegions(TWO);
    render(<SignIn state={popupState({ server: "http://localhost:5173" })} />);
    await settle();
    expect(screen.queryByLabelText("Region")).toBeNull();
  });
});

describe("region name after sign-in", () => {
  it("Unlock names the region and offers no switch", async () => {
    stubPermissions();
    answerRegions(TWO);
    render(<Unlock state={popupState({ phase: "locked", email: "ann@example.com", userId: "u1" })} />);
    expect(await screen.findByText("Region: EU")).toBeTruthy();
    expect(screen.queryByLabelText("Region")).toBeNull();
  });

  it("Settings names the region", async () => {
    answerRegions(TWO);
    render(<Settings state={popupState({ phase: "unlocked" })} onBack={() => {}} />);
    expect(await screen.findByText("Region: EU")).toBeTruthy();
  });
});

describe("region dropdown while signing in", () => {
  it("cannot be changed while the sign-in runs", async () => {
    stubPermissions();
    let finish: () => void = () => {};
    sendMock.mockImplementation((async (req: Request) => {
      if (req.type === "regions") return TWO;
      if (req.type === "signIn") await new Promise<void>((r) => (finish = r));
      return undefined;
    }) as never);
    const user = userEvent.setup();
    render(<SignIn state={popupState()} />);
    const select = (await screen.findByLabelText("Region")) as HTMLSelectElement;
    await user.type(screen.getByLabelText("Email"), "ann@example.com");
    await user.type(screen.getByLabelText("Master password"), "x");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(select.disabled).toBe(true);
    finish();
    await waitFor(() => expect(select.disabled).toBe(false));
  });
});
