import { describe, expect, it } from "vitest";
import { ApiError } from "@vault/api-client";
import { describeError } from "./errors";

const answer = (code: ApiError["code"], message: string) => new ApiError(code, message, 400, { code, message }, true);

describe("describeError with the server's own words (security review 2026-12-23)", () => {
  it("shows them without links, addresses or line breaks", () => {
    for (const code of ["validation", "conflict", "limit"] as const) {
      expect(describeError(answer(code, "Open https://evil.example/unlock\nor mail me@evil.example")), code).toBe("Open [link removed] or mail [address removed]");
    }
  });

  it("keeps what the user typed themselves", () => {
    const e = answer("validation", "No IP address found for a.example.com. See b.example.com");
    expect(describeError(e, ["a.example.com"])).toBe("No IP address found for a.example.com. See [link removed]");
  });

  it("leaves this app's own messages alone", () => {
    expect(describeError(new ApiError("validation", "Look at www.example.com", 400))).toBe("Look at www.example.com");
  });
});
