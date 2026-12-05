import { render, screen } from "@testing-library/react";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { send } from "../../src/messages";
import { App } from "./App";
import { popupState, stubPermissions } from "./screens/test-helpers";

vi.mock("../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

beforeEach(() => {
  stubPermissions();
});

describe("App", () => {
  it("routes by phase and follows the background's changes", async () => {
    sendMock.mockResolvedValue(popupState({ phase: "anon" }));
    render(<App />);
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
    sendMock.mockResolvedValue(popupState({ phase: "locked", email: "ann@example.com" }));
    await fakeBrowser.runtime.onMessage.trigger({ type: "changed" }, {}, () => undefined);
    expect(await screen.findByRole("button", { name: "Unlock" })).toBeTruthy();
  });
});
