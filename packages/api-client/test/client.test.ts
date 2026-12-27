import { describe, expect, it, vi } from "vitest";
import {
  ApiError,
  ApiErrorBody,
  LoginRequest,
  LoginResponse,
  PutItemRequest,
  RegisterRequest,
  TwoFactorDisableRequest,
  TwoFactorEnableRequest,
  TwoFactorSetupRequest,
  TwoFactorSetupResponse,
  SyncResponse,
  SealedIn,
  WrappedKeyIn,
  PutSignKeyRequest,
  UserKeysDto,
  TeamMemberDto,
  MemberPublicKeyResponse,
  TeamDto,
  CreateTeamRequest,
  ConfirmMemberRequest,
  SetMemberRoleRequest,
  TEAM_SIGNATURE_HEADER,
  RotateTeamRequest,
  MAX_PAYLOAD_CHARS,
  MAX_NAME_CHARS,
  MAX_ITEMS_PER_USER,
  MAX_FOLDERS_PER_USER,
  createApiClient,
  type Tokens,
} from "../src/index.js";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const ENC = "v1.AAAAAAAAAAAAAAAA.c29tZS1jaXBoZXJ0ZXh0";
const ID = "0190a0a0-0000-7000-8000-000000000001";
const item = {
  id: ID,
  folderId: null,
  wrappedItemKey: ENC,
  payloadEnc: ENC,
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
  /** What another tab writes to the shared token store. */
  const storeElsewhere = (t: Tokens) => {
    tokens = t;
  };
  return { client, fetchMock, setTokens, onLoggedOut, storeElsewhere };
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
        wrappedItemKey: ENC,
        payloadEnc: ENC,
        baseRevision: null,
      }).success,
    ).toBe(true);
    expect(
      PutItemRequest.safeParse({
        folderId: null,
        wrappedItemKey: `v1.AAAAAAAAAAAAAAAA.${"x".repeat(500)}`,
        payloadEnc: ENC,
        baseRevision: null,
      }).success,
    ).toBe(false);
    expect(SyncResponse.safeParse({ revision: 3, epoch: "e1", reset: false, folders: [], items: [item] }).success).toBe(true);
    expect(LoginResponse.safeParse({}).success).toBe(false);
  });
});

describe("createApiClient", () => {
  it("sends JSON and a bearer token on authed routes only", async () => {
    const { client, fetchMock } = setup((url) =>
      url.endsWith("/api/sync")
        ? json(200, { revision: 0, epoch: "e1", reset: false, folders: [], items: [] })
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
      wrappedItemKey: ENC,
      payloadEnc: ENC,
      baseRevision: null,
    });
    const init = fetchMock.mock.calls[0]![1]!;
    expect(init.method).toBe("PUT");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({
      folderId: null,
      wrappedItemKey: ENC,
      payloadEnc: ENC,
      baseRevision: null,
    });
  });

  it("refreshes once on 401 and retries the original call", async () => {
    const { client, fetchMock, setTokens, onLoggedOut } = setup((url, init) => {
      if (url.endsWith("/api/auth/refresh"))
        return json(200, { accessToken: "new-access", refreshToken: "new-refresh" });
      return auth(init) === "Bearer new-access"
        ? json(200, { revision: 1, epoch: "e1", reset: false, folders: [], items: [] })
        : json(401, { code: "unauthorized", message: "expired" });
    });
    await expect(client.sync()).resolves.toEqual({ revision: 1, epoch: "e1", reset: false, folders: [], items: [] });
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
        ? json(200, { revision: 1, epoch: "e1", reset: false, folders: [], items: [] })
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
      .putItem(ID, { folderId: null, wrappedItemKey: ENC, payloadEnc: ENC, baseRevision: 1 })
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

  it("maps an unparseable 5xx body (a proxy error page) to internal, not validation", async () => {
    const { client } = setup(() => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(client.health()).rejects.toMatchObject({ code: "internal", status: 502, serverBody: false });
  });

  it("falls back to code validation for an unparseable 4xx body, without serverBody", async () => {
    const { client } = setup(() => new Response("nope", { status: 400 }));
    await expect(client.health()).rejects.toMatchObject({ code: "validation", status: 400, serverBody: false });
  });

  it("marks errors whose body parsed as an ApiErrorBody, keeping a structured field", async () => {
    const { client } = setup(() => json(400, { code: "validation", message: "bad", field: "folderId" }));
    const err = await client.health().catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "validation", status: 400, serverBody: true, field: "folderId" });
  });

  it("a fetch failure is a network error without serverBody", async () => {
    const { client } = setup(() => {
      throw new TypeError("fetch failed");
    });
    await expect(client.health()).rejects.toMatchObject({ code: "network", status: 0, serverBody: false });
  });
});

describe("request validation", () => {
  const base = { folderId: null, wrappedItemKey: ENC, payloadEnc: ENC, baseRevision: null };
  const kdf = { alg: "argon2id", memoryKiB: 65536, iterations: 3, parallelism: 1 } as const;

  it("rejects malformed or oversized EncStrings in requests", () => {
    expect(PutItemRequest.safeParse(base).success).toBe(true);
    expect(PutItemRequest.safeParse({ ...base, payloadEnc: "plain" }).success).toBe(false);
    expect(PutItemRequest.safeParse({ ...base, payloadEnc: "v1.short.abc" }).success).toBe(false);
    const huge = "v1.AAAAAAAAAAAAAAAA." + "A".repeat(90_000);
    expect(PutItemRequest.safeParse({ ...base, payloadEnc: huge }).success).toBe(false);
  });

  it("bounds kdf params, authKey, salt and deviceName; recoveryAuth is required", () => {
    const reg = {
      email: "a@b.test",
      kdf,
      salt: "s".repeat(22),
      authKey: "a".repeat(43),
      wrappedAccountKey: ENC,
      wrappedAccountKeyRecovery: ENC,
      recoveryAuth: "r".repeat(43),
    };
    expect(RegisterRequest.safeParse(reg).success).toBe(true);
    expect(RegisterRequest.safeParse({ ...reg, recoveryAuth: undefined }).success).toBe(false);
    expect(RegisterRequest.safeParse({ ...reg, authKey: "a".repeat(65) }).success).toBe(false);
    expect(RegisterRequest.safeParse({ ...reg, salt: "s".repeat(65) }).success).toBe(false);
    const bigMem = { ...kdf, memoryKiB: 2_000_000 };
    expect(RegisterRequest.safeParse({ ...reg, kdf: bigMem }).success).toBe(false);
    const manyIter = { ...kdf, iterations: 21 };
    expect(RegisterRequest.safeParse({ ...reg, kdf: manyIter }).success).toBe(false);
    const longName = {
      email: "a@b.test",
      authKey: "x",
      deviceName: "d".repeat(101),
      deviceType: "web",
    };
    expect(LoginRequest.safeParse(longName).success).toBe(false);
  });
});

describe("recovery challenge", () => {
  it("posts to /api/auth/recover/challenge unauthenticated", async () => {
    const { client, fetchMock } = setup(() => json(200, { wrappedAccountKeyRecovery: ENC }));
    await expect(
      client.recoverChallenge({ email: "a@b.test", recoveryAuth: "r" }),
    ).resolves.toEqual({
      wrappedAccountKeyRecovery: ENC,
    });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      "https://vault.test/api/auth/recover/challenge",
    );
    expect(auth(fetchMock.mock.calls[0]![1]!)).toBeUndefined();
  });
});

describe("two-factor", () => {
  it("validates the request and response shapes", () => {
    expect(TwoFactorSetupResponse.safeParse({ secret: "ABC", otpauthUri: "otpauth://totp/x" }).success).toBe(true);
    expect(TwoFactorSetupResponse.safeParse({ secret: "ABC" }).success).toBe(false);
    expect(TwoFactorSetupRequest.safeParse({ authKey: "k" }).success).toBe(true);
    expect(TwoFactorSetupRequest.safeParse({}).success).toBe(false);
    expect(LoginRequest.safeParse({ email: "a@b.test", authKey: "x", totpCode: "1".repeat(17), deviceName: "L", deviceType: "web" }).success).toBe(false);
    expect(ApiErrorBody.safeParse({ code: "locked", message: "m", retryAfter: 60 }).success).toBe(true);
    expect(TwoFactorEnableRequest.safeParse({ code: "123456" }).success).toBe(true);
    expect(TwoFactorEnableRequest.safeParse({}).success).toBe(false);
    expect(TwoFactorDisableRequest.safeParse({ authKey: "k", code: "123456" }).success).toBe(true);
    expect(TwoFactorDisableRequest.safeParse({ code: "123456" }).success).toBe(false);
  });

  it("calls setup, enable and disable with a bearer token", async () => {
    const { client, fetchMock } = setup((url) =>
      url.endsWith("/setup")
        ? json(200, { secret: "ABC", otpauthUri: "otpauth://totp/x" })
        : new Response(null, { status: 204 }),
    );
    await expect(client.twoFactorSetup({ authKey: "k" })).resolves.toEqual({ secret: "ABC", otpauthUri: "otpauth://totp/x" });
    await expect(client.twoFactorEnable({ code: "123456" })).resolves.toEqual({});
    await expect(client.twoFactorDisable({ authKey: "k", code: "123456" })).resolves.toEqual({});
    // Enable and disable refresh right after (see "after a change of the account's credentials").
    const sent = fetchMock.mock.calls.filter((c) => !String(c[0]).endsWith("/api/auth/refresh"));
    expect(sent.map((c) => String(c[0]))).toEqual([
      "https://vault.test/api/account/2fa/setup",
      "https://vault.test/api/account/2fa/enable",
      "https://vault.test/api/account/2fa/disable",
    ]);
    for (const c of sent) expect(auth(c[1]!)).toBe("Bearer old-access");
  });
});

describe("refresh failure policy", () => {
  const expired = json(401, { code: "unauthorized", message: "expired" });

  it("a 503 on refresh is a network error and does not log out", async () => {
    const { client, setTokens, onLoggedOut } = setup((url) =>
      url.endsWith("/api/auth/refresh")
        ? json(503, { code: "validation", message: "down" })
        : expired.clone(),
    );
    await expect(client.sync()).rejects.toMatchObject({ code: "network" });
    expect(onLoggedOut).not.toHaveBeenCalled();
    expect(setTokens).not.toHaveBeenCalled();
  });

  it("a network failure on refresh does not log out", async () => {
    const { client, onLoggedOut } = setup((url) => {
      if (url.endsWith("/api/auth/refresh")) throw new TypeError("fetch failed");
      return expired.clone();
    });
    await expect(client.sync()).rejects.toMatchObject({ code: "network" });
    expect(onLoggedOut).not.toHaveBeenCalled();
  });

  it("calls onLoggedOut once for 3 concurrent 401s with a failed refresh", async () => {
    const { client, onLoggedOut } = setup(async (url) => {
      if (url.endsWith("/api/auth/refresh")) {
        await new Promise((r) => setTimeout(r, 20));
        return json(401, { code: "unauthorized", message: "revoked" });
      }
      return expired.clone();
    });
    const results = await Promise.allSettled([client.sync(), client.sync(), client.sync()]);
    for (const r of results) {
      expect(r).toMatchObject({ status: "rejected", reason: { code: "unauthorized" } });
    }
    expect(onLoggedOut).toHaveBeenCalledTimes(1);
  });

  it("does not refresh on a 401 invalid_credentials", async () => {
    const { client, fetchMock, onLoggedOut } = setup(() =>
      json(401, { code: "invalid_credentials", message: "wrong password" }),
    );
    const kdf = { alg: "argon2id", memoryKiB: 65536, iterations: 3, parallelism: 1 } as const;
    await expect(
      client.changePassword({
        currentAuthKey: "x",
        kdf,
        salt: "s",
        authKey: "y",
        wrappedAccountKey: ENC,
      }),
    ).rejects.toMatchObject({ code: "invalid_credentials" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onLoggedOut).not.toHaveBeenCalled();
  });
});

describe("after a change of the account's credentials (security review 2026-12-23)", () => {
  const fresh = { accessToken: "new-access", refreshToken: "new-refresh" };
  const change = (client: ReturnType<typeof setup>["client"]) => [
    () => client.changePassword({} as never),
    () => client.commitKeyRotation(ID, {} as never),
    () => client.twoFactorEnable({ code: "123456" }),
    () => client.twoFactorDisable({ authKey: "k", code: "123456" }),
  ];

  it("refreshes right away, so copied tokens of this device stop working", async () => {
    for (let n = 0; n < 4; n++) {
      const { client, fetchMock, setTokens } = setup((url) => (url.endsWith("/auth/refresh") ? json(200, fresh) : new Response(null, { status: 204 })));
      await change(client)[n]!();
      expect(fetchMock.mock.calls.map((c) => String(c[0]).endsWith("/auth/refresh"))).toEqual([false, true]);
      expect(JSON.parse(String(fetchMock.mock.calls[1]![1]!.body))).toEqual({ refreshToken: "old-refresh" });
      expect(setTokens).toHaveBeenCalledWith(fresh);
    }
  });

  it("a refresh that doesn't get through doesn't make the change look failed", async () => {
    const { client, onLoggedOut } = setup((url) => {
      if (url.endsWith("/auth/refresh")) throw new TypeError("offline");
      return new Response(null, { status: 204 });
    });
    await expect(client.twoFactorEnable({ code: "123456" })).resolves.toEqual({});
    expect(onLoggedOut).not.toHaveBeenCalled();
  });

  it("a refused change refreshes nothing", async () => {
    const { client, fetchMock } = setup(() => json(409, { code: "conflict", message: "no" }));
    await expect(client.twoFactorEnable({ code: "123456" })).rejects.toMatchObject({ code: "conflict" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("refresh superseded by another tab (final review F3)", () => {
  const expired = () => json(401, { code: "unauthorized", message: "expired" });
  const superseded = () => json(409, { code: "refresh_superseded", message: "rotated" });
  const ok = { revision: 1, epoch: "e1", reset: false, folders: [], items: [] };

  it("re-reads the tokens another tab stored and retries with them, without logging out", async () => {
    const { client, setTokens, onLoggedOut, storeElsewhere } = setup((url, init) => {
      if (url.endsWith("/api/auth/refresh")) {
        storeElsewhere({ accessToken: "tab2-access", refreshToken: "tab2-refresh" });
        return superseded();
      }
      return auth(init) === "Bearer tab2-access" ? json(200, ok) : expired();
    });
    await expect(client.sync()).resolves.toEqual(ok);
    expect(onLoggedOut).not.toHaveBeenCalled();
    expect(setTokens).not.toHaveBeenCalled();
  });

  it("waits 500 ms and re-reads once when the other tab has not stored its tokens yet", async () => {
    const { client, onLoggedOut, storeElsewhere } = setup((url, init) => {
      if (url.endsWith("/api/auth/refresh")) {
        setTimeout(() => storeElsewhere({ accessToken: "tab2-access", refreshToken: "tab2-refresh" }), 200);
        return superseded();
      }
      return auth(init) === "Bearer tab2-access" ? json(200, ok) : expired();
    });
    await expect(client.sync()).resolves.toEqual(ok);
    expect(onLoggedOut).not.toHaveBeenCalled();
  });

  it("gives up as network (still signed in) when the tokens never change", async () => {
    const { client, fetchMock, onLoggedOut } = setup((url) =>
      url.endsWith("/api/auth/refresh") ? superseded() : expired(),
    );
    await expect(client.sync()).rejects.toMatchObject({ code: "network" });
    expect(onLoggedOut).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("an HTML 403 from a proxy on refresh is transient: network, not logged out", async () => {
    const { client, onLoggedOut } = setup((url) =>
      url.endsWith("/api/auth/refresh")
        ? new Response("<html>Access denied</html>", { status: 403, headers: { "Content-Type": "text/html" } })
        : expired(),
    );
    await expect(client.sync()).rejects.toMatchObject({ code: "network" });
    expect(onLoggedOut).not.toHaveBeenCalled();
  });

  it("a 401 on refresh whose body code is not unauthorized does not log out", async () => {
    const { client, onLoggedOut } = setup((url) =>
      url.endsWith("/api/auth/refresh") ? json(401, { code: "rate_limited", message: "odd" }) : expired(),
    );
    await expect(client.sync()).rejects.toMatchObject({ code: "network" });
    expect(onLoggedOut).not.toHaveBeenCalled();
  });

  it("a 403 with the server's unauthorized body still logs out", async () => {
    const { client, onLoggedOut } = setup((url) =>
      url.endsWith("/api/auth/refresh") ? json(403, { code: "unauthorized", message: "no" }) : expired(),
    );
    await expect(client.sync()).rejects.toMatchObject({ code: "unauthorized" });
    expect(onLoggedOut).toHaveBeenCalledTimes(1);
  });
});

describe("sync epoch (final review F4)", () => {
  it("sends since and epoch, and requires the epoch in the response", async () => {
    const urls: string[] = [];
    const { client } = setup((url) => {
      urls.push(url);
      return json(200, { revision: 2, epoch: "e2", reset: true, folders: [], items: [] });
    });
    await expect(client.sync(5, "e1")).resolves.toMatchObject({ epoch: "e2", reset: true });
    await client.sync();
    expect(urls).toEqual(["https://vault.test/api/sync?since=5&epoch=e1", "https://vault.test/api/sync"]);
    expect(SyncResponse.safeParse({ revision: 1, reset: false, folders: [], items: [] }).success).toBe(false);
  });
});

describe("WrappedKeyIn (final review minor)", () => {
  it("needs literal dots between the parts", () => {
    const ok = "v1.AAAAAAAAAAAAAAAA.c29tZQ";
    expect(WrappedKeyIn.safeParse(ok).success).toBe(true);
    expect(WrappedKeyIn.safeParse("v1xAAAAAAAAAAAAAAAAxc29tZQ").success).toBe(false);
    expect(WrappedKeyIn.safeParse("v1.AAAAAAAAAAAAAAAA-c29tZQ").success).toBe(false);
  });

  it("exports the server limits", () => {
    expect([MAX_PAYLOAD_CHARS, MAX_NAME_CHARS, MAX_ITEMS_PER_USER, MAX_FOLDERS_PER_USER]).toEqual([
      65_536, 4_096, 10_000, 2_000,
    ]);
  });
});

describe("putUserKeys", () => {
  it("sends PUT /api/account/keys with the keys", async () => {
    const { client, fetchMock } = setup(() => new Response(null, { status: 204 }));
    const keys = { publicKey: "A".repeat(43), privateKeyEnc: ENC };
    await client.putUserKeys(keys);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://vault.test/api/account/keys");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual(keys);
  });
});

describe("SealedIn", () => {
  const ok = `s1.${"A".repeat(43)}.${"B".repeat(16)}.${"C".repeat(64)}`;
  it("accepts the sealed shape and rejects look-alikes", () => {
    expect(SealedIn.safeParse(ok).success).toBe(true);
    expect(SealedIn.safeParse(ok.replace("s1.", "s1x")).success).toBe(false);
    expect(SealedIn.safeParse(ok.replace(".B", "xB")).success).toBe(false);
    expect(SealedIn.safeParse("v1.AAAAAAAAAAAAAAAA.xx").success).toBe(false);
  });
});

describe("team vault calls", () => {
  const TEAM = "0190a0a0-0000-7000-8000-0000000000aa";
  const sync = { revision: 4, epoch: "t1", reset: false, folders: [], items: [] };

  it("teamSync hits the team's sync path with since and epoch", async () => {
    const urls: string[] = [];
    const { client } = setup((url) => {
      urls.push(url);
      return json(200, sync);
    });
    await expect(client.teamSync(TEAM, 3, "t1")).resolves.toEqual(sync);
    await client.teamSync(TEAM);
    expect(urls).toEqual([`https://vault.test/api/teams/${TEAM}/sync?since=3&epoch=t1`, `https://vault.test/api/teams/${TEAM}/sync`]);
  });

  it("the personal sync carries teams and moved", async () => {
    const { client } = setup(() => json(200, { ...sync, teams: [], moved: [ID] }));
    await expect(client.sync(1, "t1")).resolves.toMatchObject({ teams: [], moved: [ID] });
  });

  it("passes teamId and keyVersion through put, delete and restore; a personal delete sends no body", async () => {
    const { client, fetchMock } = setup(() => json(200, item));
    const put = { folderId: null, wrappedItemKey: ENC, payloadEnc: ENC, baseRevision: null, teamId: TEAM, keyVersion: 2 };
    await client.putItem(ID, put);
    await client.deleteItem(ID, { teamId: TEAM });
    await client.restoreItem(ID, { teamId: TEAM });
    await client.deleteItem(ID);
    const bodies = fetchMock.mock.calls.map(([, init]) => (init?.body === undefined ? undefined : JSON.parse(String(init.body))));
    expect(bodies).toEqual([put, { teamId: TEAM }, { teamId: TEAM }, undefined]);
    expect(PutItemRequest.safeParse({ ...put, keyVersion: undefined }).success).toBe(false);
  });

  it("moveItemToTeam posts to move-to-team", async () => {
    const { client, fetchMock } = setup(() => json(200, item));
    const body = { teamId: TEAM, keyVersion: 1, folderId: null, wrappedItemKey: ENC, payloadEnc: ENC, baseRevision: 3 };
    await expect(client.moveItemToTeam(ID, body)).resolves.toEqual(item);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`https://vault.test/api/items/${ID}/move-to-team`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(body);
  });
});

describe("regions", () => {
  it("GETs /api/regions without a token and returns the list", async () => {
    const body = { current: "eu", regions: [{ id: "eu", name: "EU", origin: "https://vault.test" }] };
    const { client, fetchMock } = setup(() => json(200, body));
    expect(await client.regions()).toEqual(body);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://vault.test/api/regions");
    expect(init?.method).toBe("GET");
    expect(auth(init!)).toBeUndefined();
  });
});

describe("signed team rosters", () => {
  const PUB = "A".repeat(43);
  const SIG = "B".repeat(86);
  const TEAM = "0190a0a0-0000-7000-8000-0000000000aa";
  const USER = "0190a0a0-0000-7000-8000-0000000000bb";
  const SEALED = `s1.${"A".repeat(43)}.${"B".repeat(16)}.${"C".repeat(64)}`;
  const teamDto = {
    id: TEAM, nameEnc: ENC, role: "admin", status: "confirmed", keyVersion: 1, wrappedTeamKey: SEALED,
    rotationPending: false, memberCount: 1, notesEnc: null,
  };
  const rotate = {
    baseRevision: 0, keyVersion: 2, nameEnc: ENC, notesEnc: ENC, rosterEnc: ENC, keyLink: ENC,
    members: [], items: [], folders: [],
  };

  it("PutSignKeyRequest needs 32-byte key, enc string and 64-byte sig", () => {
    const ok = { signPublicKey: PUB, signPrivateKeyEnc: ENC, keySig: SIG };
    expect(PutSignKeyRequest.safeParse(ok).success).toBe(true);
    expect(PutSignKeyRequest.safeParse({ ...ok, signPublicKey: "A".repeat(42) }).success).toBe(false);
    expect(PutSignKeyRequest.safeParse({ ...ok, keySig: "B".repeat(85) }).success).toBe(false);
    expect(PutSignKeyRequest.safeParse({ ...ok, keySig: "B".repeat(87) }).success).toBe(false);
    expect(PutSignKeyRequest.safeParse({ ...ok, keySig: "+".repeat(86) }).success).toBe(false);
    expect(PutSignKeyRequest.safeParse({ ...ok, signPrivateKeyEnc: "x" }).success).toBe(false);
    expect(PutSignKeyRequest.safeParse({ signPublicKey: PUB, signPrivateKeyEnc: ENC }).success).toBe(false);
  });

  // Security audit 2026-12-27, twelfth round, finding 1.
  it.each(["removeMember", "unsuspendMember"] as const)("%s, which has no body, is signed over an empty text", async (call) => {
    const { client, fetchMock } = setup(() => new Response(null, { status: 204 }));
    const sign = vi.fn(async () => SIG);
    await client[call](TEAM, USER, sign);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(sign).toHaveBeenCalledWith(expect.objectContaining({ method: "DELETE", path: new URL(String(url)).pathname, body: "" }));
    expect((init?.headers as Record<string, string>)[TEAM_SIGNATURE_HEADER]).toBe(SIG);
    expect(init?.body).toBeUndefined();
  });

  it("putSignKey sends PUT /api/account/sign-key", async () => {
    const { client, fetchMock } = setup(() => new Response(null, { status: 204 }));
    const b = { signPublicKey: PUB, signPrivateKeyEnc: ENC, keySig: SIG };
    await client.putSignKey(b);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://vault.test/api/account/sign-key");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual(b);
  });

  it("optional sign fields on UserKeysDto, TeamMemberDto, MemberPublicKeyResponse", () => {
    const keys = { publicKey: PUB, privateKeyEnc: ENC };
    expect(UserKeysDto.safeParse(keys).success).toBe(true);
    expect(UserKeysDto.safeParse({ ...keys, signPublicKey: PUB, signPrivateKeyEnc: ENC, keySig: SIG }).success).toBe(true);
    expect(UserKeysDto.safeParse({ ...keys, signPublicKey: "A".repeat(44) }).success).toBe(false);
    expect(UserKeysDto.safeParse({ ...keys, keySig: "short" }).success).toBe(false);
    const m = { email: "a@b.c", role: "member" };
    expect(TeamMemberDto.safeParse({ ...m, signPublicKey: PUB, keySig: SIG }).success).toBe(true);
    expect(TeamMemberDto.safeParse({ ...m, signPublicKey: "short" }).success).toBe(false);
    expect(MemberPublicKeyResponse.safeParse({ publicKey: PUB }).success).toBe(true);
    expect(MemberPublicKeyResponse.safeParse({ publicKey: PUB, signPublicKey: PUB, keySig: SIG }).success).toBe(true);
    expect(MemberPublicKeyResponse.safeParse({ publicKey: PUB, keySig: "short" }).success).toBe(false);
  });

  it("TeamDto.rosterSeq is optional and nullable", () => {
    expect(TeamDto.safeParse(teamDto).success).toBe(true);
    expect(TeamDto.safeParse({ ...teamDto, rosterSeq: null }).success).toBe(true);
    expect(TeamDto.safeParse({ ...teamDto, rosterSeq: 3 }).success).toBe(true);
  });

  it("rosterSeq on requests must be a positive safe integer", () => {
    const create = { id: TEAM, nameEnc: ENC, wrappedTeamKey: SEALED, rosterEnc: ENC };
    const confirm = { wrappedTeamKey: SEALED, keyVersion: 1, rosterEnc: ENC, baseRosterEnc: null };
    for (const [schema, base] of [
      [CreateTeamRequest, create],
      [ConfirmMemberRequest, confirm],
      [RotateTeamRequest, rotate],
    ] as const) {
      expect(schema.safeParse(base).success).toBe(true);
      expect(schema.safeParse({ ...base, rosterSeq: 1 }).success).toBe(true);
      expect(schema.safeParse({ ...base, rosterSeq: 0 }).success).toBe(false);
      expect(schema.safeParse({ ...base, rosterSeq: -1 }).success).toBe(false);
      expect(schema.safeParse({ ...base, rosterSeq: 1.5 }).success).toBe(false);
      expect(schema.safeParse({ ...base, rosterSeq: 2 ** 53 }).success).toBe(false);
    }
    expect(SetMemberRoleRequest.safeParse({ role: "admin" }).success).toBe(true);
    expect(SetMemberRoleRequest.safeParse({ role: "admin", rosterSeq: 2, rosterEnc: ENC, keyVersion: 1 }).success).toBe(true);
    expect(SetMemberRoleRequest.safeParse({ role: "admin", rosterSeq: 0, rosterEnc: ENC, keyVersion: 1 }).success).toBe(false);
    expect(SetMemberRoleRequest.safeParse({ role: "admin", rosterEnc: "x" }).success).toBe(false);
  });

  it("a signed list's key version goes with its seq (R27): rosterSeq, rosterEnc and keyVersion all or none", () => {
    expect(SetMemberRoleRequest.safeParse({ role: "admin", rosterSeq: 2, rosterEnc: ENC }).success).toBe(false);
    expect(SetMemberRoleRequest.safeParse({ role: "admin", rosterSeq: 2, keyVersion: 1 }).success).toBe(false);
    expect(SetMemberRoleRequest.safeParse({ role: "admin", rosterEnc: ENC, keyVersion: 1 }).success).toBe(false);
    expect(SetMemberRoleRequest.safeParse({ role: "admin", keyVersion: 1 }).success).toBe(false);
    expect(SetMemberRoleRequest.safeParse({ role: "admin", rosterSeq: 2, rosterEnc: ENC, keyVersion: 0 }).success).toBe(false);
    // A confirm always fixes the key version it seals under, signed or not.
    const confirm = { wrappedTeamKey: SEALED, rosterEnc: ENC, baseRosterEnc: null, rosterSeq: 2 };
    expect(ConfirmMemberRequest.safeParse(confirm).success).toBe(false);
    expect(ConfirmMemberRequest.safeParse({ ...confirm, keyVersion: 1 }).success).toBe(true);
  });

  it("RotateTeamRequest.removeUserIds is a bounded list of uuids", () => {
    expect(RotateTeamRequest.safeParse({ ...rotate, removeUserIds: [USER] }).success).toBe(true);
    expect(RotateTeamRequest.safeParse({ ...rotate, removeUserIds: ["nope"] }).success).toBe(false);
    expect(RotateTeamRequest.safeParse({ ...rotate, removeUserIds: Array(51).fill(USER) }).success).toBe(false);
  });

  it("teamRosters GETs /rosters?since=", async () => {
    const body = { rosters: [{ seq: 2, keyVersion: 1, rosterEnc: ENC }] };
    const { client, fetchMock } = setup(() => json(200, body));
    expect(await client.teamRosters(TEAM, 1)).toEqual(body);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`https://vault.test/api/teams/${TEAM}/rosters?since=1`);
    expect(fetchMock.mock.calls[0]![1]?.method).toBe("GET");
  });

  it("memberPublicKey names the admin's newest list, when there is one", async () => {
    const { client, fetchMock } = setup(() => json(200, { publicKey: PUB, listSeq: 4 }));
    expect(await client.memberPublicKey(TEAM, USER, 4)).toEqual({ publicKey: PUB, listSeq: 4 });
    await client.memberPublicKey(TEAM, USER);
    const url = `https://vault.test/api/teams/${TEAM}/members/${USER}/public-key`;
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([`${url}?listSeq=4`, url]);
  });

  it("confirmingAdmin GETs /confirming-admin", async () => {
    const body = { userId: USER, email: "a@b.c", signPublicKey: PUB, listSeq: 4 };
    const { client, fetchMock } = setup(() => json(200, body));
    expect(await client.confirmingAdmin(TEAM)).toEqual(body);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`https://vault.test/api/teams/${TEAM}/confirming-admin?list=1`);
  });

  it("teamAdmins GETs /admins", async () => {
    const body = { admins: [{ userId: USER, email: "a@b.c" }] };
    const { client, fetchMock } = setup(() => json(200, body));
    expect(await client.teamAdmins(TEAM)).toEqual(body);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`https://vault.test/api/teams/${TEAM}/admins`);
    expect(fetchMock.mock.calls[0]![1]?.method).toBe("GET");
  });

  it("maps HTTP 426 upgrade_required to an ApiError", async () => {
    const { client } = setup(() => json(426, { code: "upgrade_required", message: "Update the app" }));
    const err = await client.listTeams().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("upgrade_required");
    expect((err as ApiError).status).toBe(426);
  });
});

describe("teamKeyLinks (security review 2026-12-24, fifth round)", () => {
  const TEAM = "0190a0a0-0000-7000-8000-0000000000aa";
  const link = (keyVersion: number) => ({ keyVersion, linkEnc: ENC });

  it("asks for every page, from the last version it has", async () => {
    const pages = [{ links: [link(2), link(3)], more: true }, { links: [link(4)], more: false }];
    const { client, fetchMock } = setup(() => json(200, pages.shift()));
    expect(await client.teamKeyLinks(TEAM, 0)).toEqual({ links: [link(2), link(3), link(4)] });
    const url = `https://vault.test/api/teams/${TEAM}/key-links`;
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([`${url}?since=0`, `${url}?since=3`]);
  });

  it("stops at a page that doesn't move forward", async () => {
    const { client, fetchMock } = setup(() => json(200, { links: [link(2)], more: true }));
    await client.teamKeyLinks(TEAM, 0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
