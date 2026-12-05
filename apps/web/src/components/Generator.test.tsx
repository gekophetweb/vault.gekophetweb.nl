import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { Generator } from "./Generator";
import { PasswordField } from "./PasswordField";

const generated = () => screen.getByTestId("generated").textContent ?? "";

describe("Generator", () => {
  it("regenerates when the options change and shows the entropy", () => {
    render(<Generator onUse={() => {}} />);
    const first = generated();
    expect(first).toHaveLength(20);
    fireEvent.change(screen.getByLabelText(/length/i), { target: { value: "32" } });
    const second = generated();
    expect(second).toHaveLength(32);
    expect(second).not.toBe(first);
    fireEvent.click(screen.getByLabelText(/symbols/i));
    expect(generated()).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(screen.getByText(/bits/)).toBeTruthy();
  });

  it("switches to passphrases", () => {
    // Four EFF words contain "-" (drop-down, felt-tip, t-shirt, yo-yo), so splitting a random
    // passphrase on "-" miscounts now and then. Draw zeros: every word is "abacus".
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((a) => {
      (a as Uint32Array).fill(0);
      return a;
    });
    try {
      render(<Generator onUse={() => {}} />);
      fireEvent.click(screen.getByRole("radio", { name: /passphrase/i }));
      expect(generated()).toBe(Array(5).fill("abacus").join("-"));
      fireEvent.change(screen.getByLabelText(/words/i), { target: { value: "7" } });
      expect(generated()).toBe(Array(7).fill("abacus").join("-"));
    } finally {
      spy.mockRestore();
    }
  });

  it("hands the value to onUse", () => {
    const onUse = vi.fn();
    render(<Generator onUse={onUse} />);
    const v = generated();
    fireEvent.click(screen.getByRole("button", { name: /use password/i }));
    expect(onUse).toHaveBeenCalledWith(v);
  });

  it("'Use' puts the generated value in the password field", () => {
    function Harness() {
      const [pw, setPw] = useState("old");
      return <PasswordField label="Password" value={pw} onChange={setPw} />;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /generate/i }));
    const v = generated();
    fireEvent.click(screen.getByRole("button", { name: /use password/i }));
    const input = screen.getByLabelText("Password") as HTMLInputElement;
    expect(input.value).toBe(v);
    // The secret is set as a property, never as a markup attribute.
    expect(input.getAttribute("value")).toBeNull();
  });
});
