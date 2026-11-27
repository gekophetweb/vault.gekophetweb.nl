import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { TotpConfig } from "@vault/core";
import { TotpCode } from "./TotpCode";

// RFC 6238 appendix B: the ASCII secret "12345678901234567890", SHA1, 8 digits.
const SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const RFC: TotpConfig = { secret: SECRET, algorithm: "SHA1", digits: 8, period: 30 };

describe("TotpCode", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 59_000, shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the RFC code at t=59 s and counts down into the next period", async () => {
    render(<TotpCode config={RFC} />);
    expect(await screen.findByText("94287082")).toBeTruthy();
    expect(screen.getByText("1", { selector: ".totp-seconds" })).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(await screen.findByText("30", { selector: ".totp-seconds" })).toBeTruthy();
    expect(screen.queryByText("94287082")).toBeNull();
  });

  it("never puts the secret in the DOM", async () => {
    const { container } = render(<TotpCode config={{ ...RFC, issuer: "Example", label: "me" }} />);
    await screen.findByText("94287082");
    const html = document.documentElement.outerHTML;
    expect(html).not.toContain(SECRET);
    expect(html.toLowerCase()).not.toContain(SECRET.toLowerCase());
    expect(container.querySelector("[data-secret]")).toBeNull();
  });

  it("copies the current code", async () => {
    const writeText = vi.fn(async () => {});
    const readText = vi.fn(async () => "");
    Object.defineProperty(navigator, "clipboard", { value: { writeText, readText }, configurable: true });
    render(<TotpCode config={RFC} />);
    await screen.findByText("94287082");
    await act(async () => {
      screen.getByRole("button", { name: /copy code/i }).click();
    });
    expect(writeText).toHaveBeenCalledWith("94287082");
  });
});
