import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { send } from "../../../src/messages";
import { DEFAULT_GENERATOR_SETTINGS, local } from "../../../src/storage/stores";
import { Generator } from "./Generator";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

const generated = async () => (await screen.findByTestId("generated")).textContent ?? "";

beforeEach(() => {
  sendMock.mockReset();
  sendMock.mockResolvedValue(undefined as never);
});

describe("Generator", () => {
  it("regenerates when the options change, shows the entropy and remembers the options", async () => {
    render(<Generator />);
    const first = await generated();
    expect(first).toHaveLength(20);
    fireEvent.change(screen.getByLabelText(/length/i), { target: { value: "32" } });
    const second = await generated();
    expect(second).toHaveLength(32);
    expect(second).not.toBe(first);
    fireEvent.click(screen.getByLabelText(/symbols/i));
    expect(await generated()).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(screen.getByText(/bits/)).toBeTruthy();
    await waitFor(async () => {
      const saved = await local.getGeneratorOptions();
      expect(saved.password.length).toBe(32);
      expect(saved.password.symbols).toBe(false);
    });
  });

  it("starts from the options saved last time", async () => {
    await local.setGeneratorOptions({
      ...DEFAULT_GENERATOR_SETTINGS,
      mode: "passphrase",
      passphrase: { words: 4, separator: ".", capitalize: false, includeNumber: false },
    });
    render(<Generator />);
    const phrase = await generated();
    expect(phrase.split(".").length).toBeGreaterThanOrEqual(4);
    expect(screen.getByRole("radio", { name: /passphrase/i })).toHaveProperty("checked", true);
  });

  it("switches to passphrases", async () => {
    // Some EFF words contain "-"; draw zeros so every word is "abacus".
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((a) => {
      (a as Uint32Array).fill(0);
      return a;
    });
    render(<Generator />);
    await generated();
    fireEvent.click(screen.getByRole("radio", { name: /passphrase/i }));
    expect(await generated()).toBe(Array(5).fill("abacus").join("-"));
    fireEvent.change(screen.getByLabelText(/words/i), { target: { value: "7" } });
    expect(await generated()).toBe(Array(7).fill("abacus").join("-"));
    await waitFor(async () => expect((await local.getGeneratorOptions()).mode).toBe("passphrase"));
  });

  it("hands the value to onUse", async () => {
    const onUse = vi.fn();
    render(<Generator onUse={onUse} />);
    const v = await generated();
    fireEvent.click(screen.getByRole("button", { name: "Use this password" }));
    expect(onUse).toHaveBeenCalledWith(v);
  });

  it("has no use button without onUse", async () => {
    render(<Generator />);
    await generated();
    expect(screen.queryByRole("button", { name: "Use this password" })).toBeNull();
  });

  it("copies the value and tells the background", async () => {
    const user = userEvent.setup();
    render(<Generator />);
    const v = await generated();
    await user.click(screen.getByRole("button", { name: "Copy password" }));
    expect(await navigator.clipboard.readText()).toBe(v);
    expect(sendMock).toHaveBeenCalledWith({ type: "copied" });
  });
});
