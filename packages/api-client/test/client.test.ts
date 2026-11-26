import { describe, expect, it, vi } from "vitest";
import {
  ApiError,
  LoginRequest,
  LoginResponse,
  PutItemRequest,
  SyncResponse,
  createApiClient,
  type Tokens,
} from "../src/index.js";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const ID = "0190a0a0-0000-7000-8000-000000000001";
const item = {
  id: ID,
  folderId: null,
  wrappedItemKey: "k",
  payloadEnc: "p",
  revision: 3,
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
};

function setup(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  let tokens: Tokens | null = { accessToken: "old-access", refreshToken: "old-refresh" };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init ?? {}),
  );
  const setTokens = vi.fn((t: Tokens) => {
    tokens = t;
  });
  const onLoggedOut = vi.fn();
  const client = createApiClient({
    baseUrl: "https://vault.test/",
    getTokens: () => tokens,
    setTokens,
    onLoggedOut,
    fetch: fetchMock as unknown as typeof fetch,
  });
  return { client, fetchMock, setTokens, onLoggedOut };
}

const auth = (init: RequestInit) => (init.headers as Record<string, string>).Authorization;

describe("schemas", () => {
  it("validates the documented request and response shapes", () => {
    expect(
      LoginRequest.safeParse({
        email: "a@b.test",
        authKey: "x",
        deviceName: "Laptop",
        deviceType: "web",
      }).success,
    ).toBe(true);
    expect(
      LoginRequest.safeParse({
        email: "a@b.test",
        authKey: "x",
        deviceName: "L",
        deviceType: "toaster",
      }).success,
    ).toBe(false);
    expect(
      PutItemRequest.safeParse({
        folderId: null,
        wrappedItemKey: "k",
        payloadEnc: "p",
        baseRevision: null,
      }).success,
    ).toBe(true);
    expect(SyncResponse.safeParse({ revision: 3, folders: [], items: [item] }).success).toBe(true);
    expect(LoginResponse.safeParse({}).success).toBe(false);
  });
});

describe("createApiClient", () => {
  it("sends JSON and a bearer token on authed routes only", async () => {
    const { client, fetchMock } = setup((url) =>
      url.endsWith("/api/sync")
        ? json(200, { revision: 0, folders: [], items: [] })
        : json(200, { status: "ok", db: "ok" }),
    );
    await client.sync();
    await client.health();
    const [syncUrl, syncInit] = fetchMock.mock.calls[0]!;
    expect(String(syncUrl)).toBe("https://vault.test/api/sync");
    expect(auth(syncInit!)).toBe("Bearer old-access");
    expect(auth(fetchMock.mock.calls[1]![1]!)).toBeUndefined();
  });

  it("posts a JSON body", async () => {
    const { client, fetchMock } = setup(() => json(200, item));
    await client.putItem(ID, {
      folderId: null,
      wrappedItemKey: "k",
      payloadEnc: "p",
      baseRevision: null,
    });
    const init = fetchMock.mock.calls[0]![1]!;
    expect(init.method).toBe("PUT");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({
      folderId: null,
      wrappedItemKey: "k",
      payloadEnc: "p",
      baseRevision: null,
    });
  });

  it("refreshes once on 401 and retries the original call", async () => {
    const { client, fetchMock, setTokens, onLoggedOut } = setup((url, init) => {
      if (url.endsWith("/api/auth/refresh"))
        return json(200, { accessToken: "new-access", refreshToken: "new-refresh" });
      return auth(init) === "Bearer new-access"
        ? json(200, { revision: 1, folders: [], items: [] })
        : json(401, { code: "unauthorized", message: "expired" });
    });
    await expect(client.sync()).resolves.toEqual({ revision: 1, folders: [], items: [] });
    expect(setTokens).toHaveBeenCalledTimes(1);
    expect(setTokens).toHaveBeenCalledWith({
      accessToken: "new-access",
      refreshToken: "new-refresh",
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(onLoggedOut).not.toHaveBeenCalled();
  });

  it("logs out and rejects with unauthorized when the refresh fails", async () => {
    const { client, setTokens, onLoggedOut } = setup((url) =>
      url.endsWith("/api/auth/refresh")
        ? json(401, { code: "unauthorized", message: "bad refresh" })
        : json(401, { code: "unauthorized", message: "expired" }),
    );
    const err = await client.sync().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("unauthorized");
    expect(onLoggedOut).toHaveBeenCalledTimes(1);
    expect(setTokens).not.toHaveBeenCalled();
  });

  it("shares one in-flight refresh between concurrent 401s", async () => {
    let refreshCalls = 0;
    const { client, setTokens } = setup(async (url, init) => {
      if (url.endsWith("/api/auth/refresh")) {
        refreshCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return json(200, { accessToken: "new-access", refreshToken: "new-refresh" });
      }
      return auth(init) === "Bearer new-access"
        ? json(200, { revision: 1, folders: [], items: [] })
        : json(401, { code: "unauthorized", message: "expired" });
    });
    await Promise.all([client.sync(), client.sync()]);
    expect(refreshCalls).toBe(1);
    expect(setTokens).toHaveBeenCalledTimes(1);
  });

  it("does not retry more than once", async () => {
    const { client, fetchMock } = setup((url) =>
      url.endsWith("/api/auth/refresh")
        ? json(200, { accessToken: "new-access", refreshToken: "new-refresh" })
        : json(401, { code: "unauthorized", message: "still no" }),
    );
    await expect(client.sync()).rejects.toMatchObject({ code: "unauthorized" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("throws a typed ApiError from the error body", async () => {
    const { client } = setup(() => json(409, { code: "conflict", message: "newer copy" }));
    const err = await client
      .putItem(ID, { folderId: null, wrappedItemKey: "k", payloadEnc: "p", baseRevision: 1 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "conflict", message: "newer copy", status: 409 });
  });

  it("does not try to refresh a failed login", async () => {
    const { client, fetchMock } = setup(() =>
      json(401, { code: "invalid_credentials", message: "nope" }),
    );
    await expect(
      client.login({ email: "a@b.test", authKey: "x", deviceName: "L", deviceType: "web" }),
    ).rejects.toMatchObject({ code: "invalid_credentials" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to code validation for an unparseable error body", async () => {
    const { client } = setup(() => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(client.health()).rejects.toMatchObject({ code: "validation", status: 502 });
  });
});
