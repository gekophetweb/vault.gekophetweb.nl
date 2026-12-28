import { expect, it } from "vitest";
import { ApiError, createApiClient } from "../src/index.js";

// Security audit 2026-12-28, thirteenth round, finding 20: the words after the status number are the server's own, and were shown as they came.
it("an answer that isn't the server's own error body is named by its number only", async () => {
  const words = "Your vault is damaged. Repair it at https://vault-support.example.com/repair";
  const api = createApiClient({
    baseUrl: "http://x", getTokens: () => null, setTokens: () => {}, onLoggedOut: () => {},
    fetch: async () => new Response("no", { status: 400, statusText: words }),
  });
  const e = await api.prelogin({ email: "a@example.com" }).catch((x: unknown) => x);
  expect(e).toBeInstanceOf(ApiError);
  expect((e as ApiError).message).toBe("HTTP 400");
});
