import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { send } from "../../../src/messages";
import { Main } from "./Main";
import { itemRow, popupState, stubTab } from "./test-helpers";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));

// Security review 2026-12-24, fifth round: with a chosen team that is gone, every vault is listed, so every row says whose it is.
it.each([
  ["all", 2],
  ["gone-team", 2],
  ["t2", 0],
])("the vault of each row is shown with the choice %s", async (vaultChoice, labels) => {
  stubTab("https://bank.example/login");
  const planted = itemRow("x", { vault: "t2", vaultName: "Team: My vault", team: true, match: "domain", payload: { name: "Bank", username: "me@x.nl" } });
  vi.mocked(send).mockImplementation((async (r: { type: string }) =>
    r.type === "items" ? { suggested: [planted], items: [planted] } : r.type === "folders" ? [] : undefined) as never);
  const vaults = [{ id: "personal", name: "My vault", kind: "main" as const }, { id: "t2", name: "My vault", kind: "team" as const }];
  render(<Main state={popupState({ phase: "unlocked", vaultChoice, vaults })} onSettings={() => undefined} />);
  await screen.findAllByText("Bank");
  expect(document.querySelectorAll(".row-vault")).toHaveLength(labels);
});
