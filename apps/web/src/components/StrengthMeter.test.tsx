import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StrengthMeter, strengthOk } from "./StrengthMeter";

// Security audit 2026-12-29, fifteenth round, finding 19.
describe("the strength of a new master password", () => {
  it("a long one that guessing starts with isn't accepted, and says why", () => {
    expect(strengthOk("Password1234")).toBe(false);
    render(<StrengthMeter password="Password1234" />);
    expect(screen.getByText("Strength: weak. Common words and patterns are guessed first.")).toBeTruthy();
  });

  it("a short one has no such reason, and four random words are fine", () => {
    render(<StrengthMeter password="x7!q" />);
    expect(screen.getByText("Strength: weak")).toBeTruthy();
    expect(strengthOk("ladder brisk onion cable")).toBe(true);
  });
});
