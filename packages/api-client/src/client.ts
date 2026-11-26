import { z } from "zod";
import * as S from "./schemas.js";

export class ApiError extends Error {
  readonly code: S.ApiErrorCode;
  readonly status: number;
  /** Parsed JSON body of the response, when there was one (e.g. the server copy on a 409). */
  readonly body: unknown;
  constructor(code: S.ApiErrorCode, message: string, status = 0, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.body = body;
  }
}

export type Tokens = S.TokenPair;

export type ApiClientOptions = {
  baseUrl: string;
  getTokens: () => Tokens | null | Promise<Tokens | null>;
  setTokens: (tokens: Tokens) => void | Promise<void>;
  onLoggedOut: () => void;
  fetch?: typeof fetch;
};

type Method = "GET" | "POST" | "PUT" | "DELETE";

export function createApiClient(opts: ApiClientOptions) {
  const doFetch: typeof fetch = opts.fetch ?? ((...a) => globalThis.fetch(...a));
  const base = opts.baseUrl.replace(/\/+$/, "");
  let refreshing: Promise<boolean> | null = null;

  async function send(
    method: Method,
    path: string,
    body: unknown,
    access: string | null,
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (access) headers.Authorization = `Bearer ${access}`;
    return doFetch(base + path, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  async function toError(res: Response): Promise<ApiError> {
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      json = undefined;
    }
    const parsed = S.ApiErrorBody.safeParse(json);
    if (parsed.success)
      return new ApiError(parsed.data.code, parsed.data.message, res.status, json);
    return new ApiError("validation", res.statusText || `HTTP ${res.status}`, res.status, json);
  }

  /** One refresh at a time: concurrent 401s share the same in-flight request. */
  function refreshOnce(staleAccess: string | null): Promise<boolean> {
    if (refreshing) return refreshing;
    const run = (async () => {
      const current = await opts.getTokens();
      if (!current) return false;
      // Another call already rotated the tokens since this request was signed.
      if (staleAccess !== null && current.accessToken !== staleAccess) return true;
      let res: Response;
      try {
        res = await send("POST", "/api/auth/refresh", { refreshToken: current.refreshToken }, null);
      } catch {
        return false;
      }
      if (!res.ok) return false;
      const parsed = S.RefreshResponse.safeParse(await res.json().catch(() => undefined));
      if (!parsed.success) return false;
      await opts.setTokens(parsed.data);
      return true;
    })().finally(() => {
      refreshing = null;
    });
    refreshing = run;
    return run;
  }

  async function call<Res extends z.ZodTypeAny>(
    method: Method,
    path: string,
    body: unknown,
    res: Res,
    authed: boolean,
  ): Promise<z.infer<Res>> {
    const tokens = authed ? await opts.getTokens() : null;
    if (authed && !tokens) {
      opts.onLoggedOut();
      throw new ApiError("unauthorized", "Not signed in", 401);
    }
    let access = tokens?.accessToken ?? null;
    let response = await send(method, path, body, access);

    if (authed && response.status === 401) {
      if (!(await refreshOnce(access))) {
        opts.onLoggedOut();
        throw new ApiError("unauthorized", "Session expired", 401);
      }
      access = (await opts.getTokens())?.accessToken ?? null;
      response = await send(method, path, body, access);
    }

    if (!response.ok) throw await toError(response);
    const text = await response.text();
    let json: unknown = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        throw new ApiError("validation", "Invalid response body", response.status);
      }
    }
    const parsed = res.safeParse(json);
    if (!parsed.success)
      throw new ApiError("validation", "Unexpected response shape", response.status, json);
    return parsed.data;
  }

  const enc = encodeURIComponent;
  type In<T extends z.ZodTypeAny> = z.input<T>;
  type Out<T extends z.ZodTypeAny> = z.infer<T>;

  return {
    prelogin: (b: In<typeof S.PreloginRequest>): Promise<Out<typeof S.PreloginResponse>> =>
      call("POST", "/api/auth/prelogin", b, S.PreloginResponse, false),
    register: (b: In<typeof S.RegisterRequest>): Promise<Out<typeof S.RegisterResponse>> =>
      call("POST", "/api/auth/register", b, S.RegisterResponse, false),
    verifyEmail: (b: In<typeof S.VerifyEmailRequest>): Promise<Out<typeof S.VerifyEmailResponse>> =>
      call("POST", "/api/auth/verify-email", b, S.VerifyEmailResponse, false),
    login: (b: In<typeof S.LoginRequest>): Promise<Out<typeof S.LoginResponse>> =>
      call("POST", "/api/auth/login", b, S.LoginResponse, false),
    refresh: (b: In<typeof S.RefreshRequest>): Promise<Out<typeof S.RefreshResponse>> =>
      call("POST", "/api/auth/refresh", b, S.RefreshResponse, false),
    logout: (): Promise<Out<typeof S.LogoutResponse>> =>
      call("POST", "/api/auth/logout", {}, S.LogoutResponse, true),
    recover: (b: In<typeof S.RecoverRequest>): Promise<Out<typeof S.RecoverResponse>> =>
      call("POST", "/api/auth/recover", b, S.RecoverResponse, false),

    changePassword: (
      b: In<typeof S.ChangePasswordRequest>,
    ): Promise<Out<typeof S.ChangePasswordResponse>> =>
      call("POST", "/api/account/password", b, S.ChangePasswordResponse, true),
    twoFactor: (b: In<typeof S.TwoFactorRequest>): Promise<Out<typeof S.TwoFactorResponse>> =>
      call("POST", "/api/account/2fa", b, S.TwoFactorResponse, true),
    deleteAccount: (
      b: In<typeof S.DeleteAccountRequest>,
    ): Promise<Out<typeof S.DeleteAccountResponse>> =>
      call("DELETE", "/api/account", b, S.DeleteAccountResponse, true),
    listSessions: (): Promise<Out<typeof S.ListSessionsResponse>> =>
      call("GET", "/api/account/sessions", undefined, S.ListSessionsResponse, true),
    revokeSession: (id: string): Promise<Out<typeof S.RevokeSessionResponse>> =>
      call("DELETE", `/api/account/sessions/${enc(id)}`, undefined, S.RevokeSessionResponse, true),

    sync: (since?: number): Promise<Out<typeof S.SyncResponse>> =>
      call(
        "GET",
        since === undefined ? "/api/sync" : `/api/sync?since=${since}`,
        undefined,
        S.SyncResponse,
        true,
      ),
    putFolder: (
      id: string,
      b: In<typeof S.PutFolderRequest>,
    ): Promise<Out<typeof S.PutFolderResponse>> =>
      call("PUT", `/api/folders/${enc(id)}`, b, S.PutFolderResponse, true),
    deleteFolder: (id: string): Promise<Out<typeof S.DeleteFolderResponse>> =>
      call("DELETE", `/api/folders/${enc(id)}`, undefined, S.DeleteFolderResponse, true),
    putItem: (id: string, b: In<typeof S.PutItemRequest>): Promise<Out<typeof S.PutItemResponse>> =>
      call("PUT", `/api/items/${enc(id)}`, b, S.PutItemResponse, true),
    deleteItem: (id: string): Promise<Out<typeof S.DeleteItemResponse>> =>
      call("DELETE", `/api/items/${enc(id)}`, undefined, S.DeleteItemResponse, true),
    restoreItem: (id: string): Promise<Out<typeof S.RestoreItemResponse>> =>
      call("POST", `/api/items/${enc(id)}/restore`, {}, S.RestoreItemResponse, true),

    exportAudit: (): Promise<Out<typeof S.ExportAuditResponse>> =>
      call("GET", "/api/audit/export", undefined, S.ExportAuditResponse, true),
    health: (): Promise<Out<typeof S.HealthResponse>> =>
      call("GET", "/api/health", undefined, S.HealthResponse, false),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
