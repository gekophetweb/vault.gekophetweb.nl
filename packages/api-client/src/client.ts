import { wrongInList } from "@vault/core/first-wrong";
import { z } from "zod";
import * as S from "./schemas.js";
import type { FeedbackStatus, FeedbackType } from "./feedback.js";

/** `a=1&b=2` from pairs (repeats allowed); empty values are left out. Hand-built: no URLSearchParams in core. */
function queryString(pairs: readonly (readonly [string, string | undefined])[]): string {
  return pairs
    .filter((p): p is [string, string] => !!p[1])
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

export class ApiError extends Error {
  readonly code: S.ApiErrorCode;
  readonly status: number;
  /** Parsed JSON body of the response, when there was one (e.g. the server copy on a 409). */
  readonly body: unknown;
  /**
   * True when the server itself answered with a well-formed error body. False for network failures,
   * proxy error pages and other unparseable responses: those are not the server's verdict.
   */
  readonly serverBody: boolean;
  /** The request field a `validation` error is about, when the server named one. */
  readonly field: S.ApiErrorBody["field"];
  constructor(code: S.ApiErrorCode, message: string, status = 0, body?: unknown, serverBody = false) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.body = body;
    this.serverBody = serverBody;
    const parsed = serverBody ? S.ApiErrorBody.safeParse(body) : null;
    this.field = parsed?.success ? parsed.data.field : undefined;
  }
}

export type Tokens = S.TokenPair;

export type ApiClientOptions = {
  baseUrl: string;
  getTokens: () => Tokens | null | Promise<Tokens | null>;
  setTokens: (tokens: Tokens) => void | Promise<void>;
  /**
   * The server ended the session. `presentedRefreshToken` is the refresh token it refused (absent
   * when there were no tokens at all): remove it only if it is still the stored one, since another
   * tab sharing the store may have replaced it.
   */
  onLoggedOut: (presentedRefreshToken?: string) => void;
  fetch?: typeof fetch;
};

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Signs one request as it goes out (TEAM_SIGNATURE_HEADER). Null: this device can't sign now, and it is sent without.
 */
export type TeamChangeSigner = (r: { method: string; path: string; accessToken: string; body: string }) => Promise<string | null>;

/** After a `refresh_superseded`, how long to wait for the other tab to store its new tokens. */
const SUPERSEDED_WAIT_MS = 500;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createApiClient(opts: ApiClientOptions) {
  const doFetch: typeof fetch = opts.fetch ?? ((...a) => globalThis.fetch(...a));
  const base = opts.baseUrl.replace(/\/+$/, "");
  let refreshing: Promise<void> | null = null;

  async function send(
    method: Method,
    path: string,
    body: unknown,
    access: string | null,
    sign?: TeamChangeSigner,
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (access) headers.Authorization = `Bearer ${access}`;
    const text = body !== undefined ? JSON.stringify(body) : undefined;
    // Signed for each try: the signature is for the access token it goes with. Without a body it is over an empty text, as
    // the server reads it: unsigned, nobody could leave a team (security audit 2026-12-27, twelfth round).
    const signature = sign && access ? await sign({ method, path, accessToken: access, body: text ?? "" }) : null;
    if (signature) headers[S.TEAM_SIGNATURE_HEADER] = signature;
    try {
      return await doFetch(base + path, {
        method,
        headers,
        ...(text !== undefined ? { body: text } : {}),
      });
    } catch {
      throw new ApiError("network", "Network error");
    }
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
      return new ApiError(parsed.data.code, parsed.data.message, res.status, json, true);
    // Not the server's own error body (a proxy page, an empty 502 ...): a 5xx is a server fault.
    const code = res.status >= 500 ? "internal" : "validation";
    // Not its status text: that is whatever the server likes (security audit 2026-12-28, thirteenth round).
    return new ApiError(code, `HTTP ${res.status}`, res.status, json);
  }

  /** The server's own error code in a response body, if it has one. */
  async function bodyCode(res: Response): Promise<string | null> {
    const parsed = S.ApiErrorBody.safeParse(await res.json().catch(() => undefined));
    return parsed.success ? parsed.data.code : null;
  }

  /**
   * One refresh at a time: concurrent 401s share the same in-flight request.
   * Resolves when fresh tokens are stored (or found stored by another tab). Only a 401/403 whose
   * body is the server's own `unauthorized` logs the user out (once, here); anything else (a
   * proxy's HTML 403, network errors, 5xx, 429) throws "network" and keeps the tokens.
   *
   * `409 refresh_superseded`: another tab sharing the token store rotated this refresh token a
   * moment ago. Its new tokens are re-read from `getTokens()` (once more after 500 ms if they are
   * not there yet); if they never show up it is a "network" failure, not a logout.
   */
  function refreshOnce(staleAccess: string | null): Promise<void> {
    if (refreshing) return refreshing;
    const run = (async () => {
      const current = await opts.getTokens();
      if (!current) {
        opts.onLoggedOut();
        throw new ApiError("unauthorized", "Not signed in", 401);
      }
      // Another call already rotated the tokens since this request was signed.
      if (staleAccess !== null && current.accessToken !== staleAccess) return;
      const res = await send(
        "POST",
        "/api/auth/refresh",
        { refreshToken: current.refreshToken },
        null,
      );
      if (res.status === 409 || res.status === 401 || res.status === 403) {
        const code = await bodyCode(res);
        if (res.status === 409 && code === "refresh_superseded") {
          const changed = async () => {
            const t = await opts.getTokens();
            return !!t && t.refreshToken !== current.refreshToken;
          };
          if (await changed()) return;
          await sleep(SUPERSEDED_WAIT_MS);
          if (await changed()) return;
          throw new ApiError("network", "Refresh superseded by another tab", res.status);
        }
        if (res.status !== 409 && code === "unauthorized") {
          opts.onLoggedOut(current.refreshToken);
          throw new ApiError("unauthorized", "Session expired", res.status);
        }
        throw new ApiError("network", `Refresh failed (HTTP ${res.status})`, res.status);
      }
      if (!res.ok) throw new ApiError("network", `Refresh failed (HTTP ${res.status})`, res.status);
      const parsed = S.RefreshResponse.safeParse(await res.json().catch(() => undefined));
      if (!parsed.success) throw new ApiError("network", "Invalid refresh response", res.status);
      await opts.setTokens(parsed.data);
    })().finally(() => {
      refreshing = null;
    });
    refreshing = run;
    return run;
  }

  async function isUnauthorized(response: Response): Promise<boolean> {
    if (response.status !== 401) return false;
    const body = S.ApiErrorBody.safeParse(
      await response
        .clone()
        .json()
        .catch(() => undefined),
    );
    return body.success && body.data.code === "unauthorized";
  }

  async function call<Res extends z.ZodTypeAny>(
    method: Method,
    path: string,
    body: unknown,
    res: Res,
    authed: boolean,
    sign?: TeamChangeSigner,
  ): Promise<z.infer<Res>> {
    const tokens = authed ? await opts.getTokens() : null;
    if (authed && !tokens) {
      opts.onLoggedOut();
      throw new ApiError("unauthorized", "Not signed in", 401);
    }
    let access = tokens?.accessToken ?? null;
    let response = await send(method, path, body, access, sign);

    if (authed && (await isUnauthorized(response))) {
      await refreshOnce(access);
      access = (await opts.getTokens())?.accessToken ?? null;
      response = await send(method, path, body, access, sign);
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
    // First the lists, up to the first entry that is wrong: the schema would describe every one (wrongInList).
    const parsed = wrongInList(res, json) ? null : res.safeParse(json);
    if (!parsed?.success)
      throw new ApiError("validation", "Unexpected response shape", response.status, json);
    return parsed.data;
  }

  /**
   * A change of the account's credentials, after which the server refuses this device's access token. Refreshed right
   * away, not at the next request: that makes the refresh token used until now a replaced one, so a copy someone took
   * from this device is worth nothing (security review 2026-12-23). The change went through whatever comes of it: a
   * refresh that failed is done by the next request, and an ended session is told by onLoggedOut.
   */
  async function credentialChange<Res extends z.ZodTypeAny>(method: Method, path: string, body: unknown, res: Res): Promise<z.infer<Res>> {
    const out = await call(method, path, body, res, true);
    await refreshOnce(null).catch(() => undefined);
    return out;
  }

  const enc = encodeURIComponent;
  const syncPath = (path: string, since?: number, epoch?: string): string => {
    const q = [...(since === undefined ? [] : [`since=${since}`]), ...(epoch === undefined ? [] : [`epoch=${enc(epoch)}`])];
    return q.length ? `${path}?${q.join("&")}` : path;
  };
  type In<T extends z.ZodTypeAny> = z.input<T>;
  type Out<T extends z.ZodTypeAny> = z.infer<T>;

  return {
    regions: (): Promise<Out<typeof S.RegionsResponse>> => call("GET", "/api/regions", undefined, S.RegionsResponse, false),
    prelogin: (b: In<typeof S.PreloginRequest>): Promise<Out<typeof S.PreloginResponse>> =>
      call("POST", "/api/auth/prelogin", b, S.PreloginResponse, false),
    register: (b: In<typeof S.RegisterRequest>): Promise<Out<typeof S.RegisterResponse>> =>
      call("POST", "/api/auth/register", b, S.RegisterResponse, false),
    verifyEmail: (b: In<typeof S.VerifyEmailRequest>): Promise<Out<typeof S.VerifyEmailResponse>> =>
      call("POST", "/api/auth/verify-email", b, S.VerifyEmailResponse, false),
    verifyEmailParams: (b: In<typeof S.VerifyEmailParamsRequest>): Promise<Out<typeof S.VerifyEmailParamsResponse>> =>
      call("POST", "/api/auth/verify-email/params", b, S.VerifyEmailParamsResponse, false),
    login: (b: In<typeof S.LoginRequest>): Promise<Out<typeof S.LoginResponse>> =>
      call("POST", "/api/auth/login", b, S.LoginResponse, false),
    refresh: (b: In<typeof S.RefreshRequest>): Promise<Out<typeof S.RefreshResponse>> =>
      call("POST", "/api/auth/refresh", b, S.RefreshResponse, false),
    /** Ends the session `signOutToken` came with, without a sign-in. */
    endSession: (b: In<typeof S.EndSessionRequest>): Promise<Out<typeof S.EndSessionResponse>> =>
      call("POST", "/api/auth/end-session", b, S.EndSessionResponse, false),
    logout: (): Promise<Out<typeof S.LogoutResponse>> =>
      call("POST", "/api/auth/logout", {}, S.LogoutResponse, true),
    recoverChallenge: (
      b: In<typeof S.RecoverChallengeRequest>,
    ): Promise<Out<typeof S.RecoverChallengeResponse>> =>
      call("POST", "/api/auth/recover/challenge", b, S.RecoverChallengeResponse, false),
    recover: (b: In<typeof S.RecoverRequest>): Promise<Out<typeof S.RecoverResponse>> =>
      call("POST", "/api/auth/recover", b, S.RecoverResponse, false),

    getAccount: (): Promise<Out<typeof S.AccountInfoResponse>> =>
      call("GET", "/api/account", undefined, S.AccountInfoResponse, true),
    changePassword: (
      b: In<typeof S.ChangePasswordRequest>,
    ): Promise<Out<typeof S.ChangePasswordResponse>> =>
      credentialChange("POST", "/api/account/password", b, S.ChangePasswordResponse),
    changeRecoveryKey: (
      b: In<typeof S.ChangeRecoveryKeyRequest>,
    ): Promise<Out<typeof S.ChangeRecoveryKeyResponse>> =>
      call("POST", "/api/account/recovery-key", b, S.ChangeRecoveryKeyResponse, true),
    startKeyRotation: (): Promise<Out<typeof S.StartKeyRotationResponse>> =>
      call("POST", "/api/account/key-rotation", {}, S.StartKeyRotationResponse, true),
    putKeyRotationRows: (
      rotationId: string,
      b: In<typeof S.KeyRotationRowsRequest>,
    ): Promise<Out<typeof S.KeyRotationRowsResponse>> =>
      call("PUT", `/api/account/key-rotation/${enc(rotationId)}/rows`, b, S.KeyRotationRowsResponse, true),
    /** 409 (ApiError `conflict`) when the vault changed since the rows were made: start again. */
    commitKeyRotation: (
      rotationId: string,
      b: In<typeof S.CommitKeyRotationRequest>,
    ): Promise<Out<typeof S.CommitKeyRotationResponse>> =>
      credentialChange("POST", `/api/account/key-rotation/${enc(rotationId)}/commit`, b, S.CommitKeyRotationResponse),
    twoFactorSetup: (
      b: In<typeof S.TwoFactorSetupRequest>,
    ): Promise<Out<typeof S.TwoFactorSetupResponse>> =>
      call("POST", "/api/account/2fa/setup", b, S.TwoFactorSetupResponse, true),
    twoFactorEnable: (
      b: In<typeof S.TwoFactorEnableRequest>,
    ): Promise<Out<typeof S.TwoFactorEnableResponse>> =>
      credentialChange("POST", "/api/account/2fa/enable", b, S.TwoFactorEnableResponse),
    twoFactorDisable: (
      b: In<typeof S.TwoFactorDisableRequest>,
    ): Promise<Out<typeof S.TwoFactorDisableResponse>> =>
      credentialChange("POST", "/api/account/2fa/disable", b, S.TwoFactorDisableResponse),
    deleteAccount: (
      b: In<typeof S.DeleteAccountRequest>,
    ): Promise<Out<typeof S.DeleteAccountResponse>> =>
      call("DELETE", "/api/account", b, S.DeleteAccountResponse, true),
    putUserKeys: (b: In<typeof S.PutUserKeysRequest>): Promise<Out<typeof S.PutUserKeysResponse>> =>
      call("PUT", "/api/account/keys", b, S.PutUserKeysResponse, true),
    putSignKey: (b: In<typeof S.PutSignKeyRequest>): Promise<Out<typeof S.PutSignKeyResponse>> =>
      call("PUT", "/api/account/sign-key", b, S.PutSignKeyResponse, true),
    /** Signs every other session out, like the other changes of credentials. */
    replaceSignKey: (b: In<typeof S.ReplaceSignKeyRequest>): Promise<Out<typeof S.ReplaceSignKeyResponse>> =>
      credentialChange("POST", "/api/account/sign-key", b, S.ReplaceSignKeyResponse),
    /** 409 (ApiError) on a stale baseRevision; its body carries `current`. */
    putSpaceList: (b: In<typeof S.PutSpaceListRequest>): Promise<Out<typeof S.PutSpaceListResponse>> =>
      call("PUT", "/api/account/space-list", b, S.PutSpaceListResponse, true),
    /** Earlier space lists, newest first; from below revision `before`. */
    spaceLists: (before?: number): Promise<Out<typeof S.SpaceListsResponse>> =>
      call("GET", `/api/account/space-lists${before === undefined ? "" : `?before=${before}`}`, undefined, S.SpaceListsResponse, true),
    /** Tells the server this account signs its team changes from now on. */
    signsTeamChanges: (sign: TeamChangeSigner): Promise<Out<typeof S.SignsTeamChangesResponse>> =>
      call("POST", "/api/account/signs-team-changes", {}, S.SignsTeamChangesResponse, true, sign),
    /** A page of the signed-in devices; the next one starts after session `before`. */
    listSessions: (before?: string): Promise<Out<typeof S.ListSessionsResponse>> =>
      call("GET", `/api/account/sessions${before === undefined ? "" : `?before=${enc(before)}`}`, undefined, S.ListSessionsResponse, true),
    revokeSession: (id: string): Promise<Out<typeof S.RevokeSessionResponse>> =>
      call("DELETE", `/api/account/sessions/${enc(id)}`, undefined, S.RevokeSessionResponse, true),
    /** Ends a session that started after this one, which `revokeSession` refuses with `password_required`. */
    revokeNewerSession: (id: string, b: In<typeof S.RevokeNewerSessionRequest>): Promise<Out<typeof S.RevokeSessionResponse>> =>
      call("POST", `/api/account/sessions/${enc(id)}/revoke`, b, S.RevokeSessionResponse, true),
    emptyTrash: (b: In<typeof S.EmptyTrashRequest>): Promise<Out<typeof S.EmptyTrashResponse>> =>
      call("POST", "/api/account/empty-trash", b, S.EmptyTrashResponse, true),

    /** Full sync without `since`; a delta from `since` otherwise, under `epoch` (see SyncRequest). */
    sync: (since?: number, epoch?: string): Promise<Out<typeof S.PersonalSyncResponse>> =>
      call("GET", syncPath("/api/sync", since, epoch), undefined, S.PersonalSyncResponse, true),
    /** One team's space, same cursor rules as `sync`; 404 when I am not a confirmed member. */
    teamSync: (teamId: string, since?: number, epoch?: string): Promise<Out<typeof S.TeamSyncResponse>> =>
      call("GET", syncPath(`/api/teams/${enc(teamId)}/sync`, since, epoch), undefined, S.TeamSyncResponse, true),
    /**
     * 404 on an existing local id means the server purged it (or it is not yours): recreate it with
     * baseRevision null; never drop the edit. 409 carries the server's `current` copy.
     */
    putFolder: (
      id: string,
      b: In<typeof S.PutFolderRequest>,
    ): Promise<Out<typeof S.PutFolderResponse>> =>
      call("PUT", `/api/folders/${enc(id)}`, b, S.PutFolderResponse, true),
    deleteFolder: (id: string, b?: In<typeof S.DeleteFolderRequest>): Promise<Out<typeof S.DeleteFolderResponse>> =>
      call("DELETE", `/api/folders/${enc(id)}`, b?.teamId ? b : undefined, S.DeleteFolderResponse, true),
    restoreFolder: (id: string, b: In<typeof S.RestoreFolderRequest> = {}): Promise<Out<typeof S.RestoreFolderResponse>> =>
      call("POST", `/api/folders/${enc(id)}/restore`, b, S.RestoreFolderResponse, true),
    /**
     * 404 on an existing local id means the server purged it (or it is not yours): recreate it with
     * baseRevision null; never drop the edit. 409 carries the server's `current` copy.
     */
    putItem: (id: string, b: In<typeof S.PutItemRequest>): Promise<Out<typeof S.PutItemResponse>> =>
      call("PUT", `/api/items/${enc(id)}`, b, S.PutItemResponse, true),
    deleteItem: (id: string, b?: In<typeof S.DeleteItemRequest>): Promise<Out<typeof S.DeleteItemResponse>> =>
      call("DELETE", `/api/items/${enc(id)}`, b?.teamId ? b : undefined, S.DeleteItemResponse, true),
    restoreItem: (id: string, b: In<typeof S.RestoreItemRequest> = {}): Promise<Out<typeof S.RestoreItemResponse>> =>
      call("POST", `/api/items/${enc(id)}/restore`, b, S.RestoreItemResponse, true),
    /** 409 with the personal `current` on a stale baseRevision; 409 without it on a stale keyVersion or an item already moved. */
    moveItemToTeam: (id: string, b: In<typeof S.MoveItemToTeamRequest>, sign?: TeamChangeSigner): Promise<Out<typeof S.MoveItemToTeamResponse>> =>
      call("POST", `/api/items/${enc(id)}/move-to-team`, b, S.MoveItemToTeamResponse, true, sign),

    createTeam: (b: In<typeof S.CreateTeamRequest>): Promise<Out<typeof S.CreateTeamResponse>> =>
      call("POST", "/api/teams", b, S.CreateTeamResponse, true),
    listTeams: (): Promise<Out<typeof S.ListTeamsResponse>> =>
      call("GET", "/api/teams", undefined, S.ListTeamsResponse, true),
    renameTeam: (id: string, b: In<typeof S.RenameTeamRequest>, sign?: TeamChangeSigner): Promise<Out<typeof S.RenameTeamResponse>> =>
      call("PATCH", `/api/teams/${enc(id)}`, b, S.RenameTeamResponse, true, sign),
    /** The team's IP allowlist (admin). */
    teamIpAllowlist: (id: string): Promise<Out<typeof S.TeamIpAllowlistResponse>> =>
      call("GET", `/api/teams/${enc(id)}/ip-allowlist`, undefined, S.TeamIpAllowlistResponse, true),
    /** Replaces the team's IP allowlist (admin); `400 would_lock_out` when it leaves out the caller's address. */
    setTeamIpAllowlist: (id: string, b: In<typeof S.SetTeamIpAllowlistRequest>, sign?: TeamChangeSigner): Promise<Out<typeof S.TeamIpAllowlistResponse>> =>
      call("PUT", `/api/teams/${enc(id)}/ip-allowlist`, b, S.TeamIpAllowlistResponse, true, sign),
    deleteTeam: (id: string, b: In<typeof S.DeleteTeamRequest>): Promise<Out<typeof S.DeleteTeamResponse>> =>
      call("DELETE", `/api/teams/${enc(id)}`, b, S.DeleteTeamResponse, true),
    /** Re-keys the team in one request; `409 conflict` when the team changed since `baseRevision`. */
    rotateTeam: (id: string, b: In<typeof S.RotateTeamRequest>, sign?: TeamChangeSigner): Promise<Out<typeof S.RotateTeamResponse>> =>
      call("POST", `/api/teams/${enc(id)}/rotate`, b, S.RotateTeamResponse, true, sign),
    /** Only this account can change the team for a short while, so that its key change can land (admin). */
    holdTeamWrites: (id: string, sign: TeamChangeSigner): Promise<Out<typeof S.HoldTeamWritesResponse>> =>
      call("POST", `/api/teams/${enc(id)}/hold-writes`, {}, S.HoldTeamWritesResponse, true, sign),
    putTeamNotes: (id: string, b: In<typeof S.PutTeamNotesRequest>, sign?: TeamChangeSigner): Promise<Out<typeof S.PutTeamNotesResponse>> =>
      call("PUT", `/api/teams/${enc(id)}/notes`, b, S.PutTeamNotesResponse, true, sign),

    inviteMember: (id: string, b: In<typeof S.InviteMemberRequest>): Promise<Out<typeof S.InviteMemberResponse>> =>
      call("POST", `/api/teams/${enc(id)}/invites`, b, S.InviteMemberResponse, true),
    listMembers: (id: string): Promise<Out<typeof S.ListMembersResponse>> =>
      call("GET", `/api/teams/${enc(id)}/members`, undefined, S.ListMembersResponse, true),
    revokeInvite: (id: string, inviteId: string): Promise<Out<typeof S.RevokeInviteResponse>> =>
      call("DELETE", `/api/teams/${enc(id)}/invites/${enc(inviteId)}`, undefined, S.RevokeInviteResponse, true),
    acceptInvite: (inviteId: string): Promise<Out<typeof S.AcceptInviteResponse>> =>
      call("POST", `/api/team-invites/${enc(inviteId)}/accept`, {}, S.AcceptInviteResponse, true),
    declineInvite: (inviteId: string): Promise<Out<typeof S.DeclineInviteResponse>> =>
      call("DELETE", `/api/team-invites/${enc(inviteId)}`, undefined, S.DeclineInviteResponse, true),
    memberPublicKey: (id: string, userId: string, listSeq?: number): Promise<Out<typeof S.MemberPublicKeyResponse>> =>
      call("GET", `/api/teams/${enc(id)}/members/${enc(userId)}/public-key${listSeq === undefined ? "" : `?listSeq=${listSeq}`}`, undefined, S.MemberPublicKeyResponse, true),
    /** Every signed member list above `since`: the server sends them in pages. */
    teamRosters: async (id: string, since: number): Promise<Out<typeof S.TeamRostersResponse>> => {
      const rosters: Out<typeof S.TeamRostersResponse>["rosters"] = [];
      for (let from = since; ; ) {
        const page = await call("GET", `/api/teams/${enc(id)}/rosters?since=${from}`, undefined, S.TeamRostersResponse, true);
        rosters.push(...page.rosters);
        const last = page.rosters.at(-1)?.seq;
        // A page that doesn't move forward ends it, whatever the server claims.
        if (!page.more || last === undefined || last <= from) return { rosters };
        from = last;
      }
    },
    confirmingAdmin: (id: string): Promise<Out<typeof S.ConfirmingAdminResponse>> =>
      call("GET", `/api/teams/${enc(id)}/confirming-admin?list=1`, undefined, S.ConfirmingAdminResponse, true),
    teamAdmins: (id: string): Promise<Out<typeof S.TeamAdminsResponse>> =>
      call("GET", `/api/teams/${enc(id)}/admins`, undefined, S.TeamAdminsResponse, true),
    confirmMember: (
      id: string,
      userId: string,
      b: In<typeof S.ConfirmMemberRequest>,
      sign?: TeamChangeSigner,
    ): Promise<Out<typeof S.ConfirmMemberResponse>> =>
      call("POST", `/api/teams/${enc(id)}/members/${enc(userId)}/confirm`, b, S.ConfirmMemberResponse, true, sign),
    reconfirmMember: (
      id: string,
      userId: string,
      b: In<typeof S.ReconfirmMemberRequest>,
      sign?: TeamChangeSigner,
    ): Promise<Out<typeof S.ReconfirmMemberResponse>> =>
      call("POST", `/api/teams/${enc(id)}/members/${enc(userId)}/reconfirm`, b, S.ReconfirmMemberResponse, true, sign),
    setMemberRole: (
      id: string,
      userId: string,
      b: In<typeof S.SetMemberRoleRequest>,
      sign?: TeamChangeSigner,
    ): Promise<Out<typeof S.SetMemberRoleResponse>> =>
      call("PATCH", `/api/teams/${enc(id)}/members/${enc(userId)}`, b, S.SetMemberRoleResponse, true, sign),
    /** Removes a member (admin) or, with your own id, leaves the team. */
    removeMember: (id: string, userId: string, sign?: TeamChangeSigner): Promise<Out<typeof S.RemoveMemberResponse>> =>
      call("DELETE", `/api/teams/${enc(id)}/members/${enc(userId)}`, undefined, S.RemoveMemberResponse, true, sign),
    /** Stops a confirmed member's access (admin), ahead of the rotation that removes them. */
    suspendMember: (id: string, userId: string, sign?: TeamChangeSigner): Promise<Out<typeof S.SuspendMemberResponse>> =>
      call("POST", `/api/teams/${enc(id)}/members/${enc(userId)}/suspend`, {}, S.SuspendMemberResponse, true, sign),
    unsuspendMember: (id: string, userId: string, sign?: TeamChangeSigner): Promise<Out<typeof S.SuspendMemberResponse>> =>
      call("DELETE", `/api/teams/${enc(id)}/members/${enc(userId)}/suspend`, undefined, S.SuspendMemberResponse, true, sign),
    /** Deletes the team's trash for good (admin), and the rows `b` names. */
    emptyTeamTrash: (id: string, b: In<typeof S.EmptyTeamTrashRequest> = {}, sign?: TeamChangeSigner): Promise<Out<typeof S.EmptyTeamTrashResponse>> =>
      call("POST", `/api/teams/${enc(id)}/empty-trash`, b, S.EmptyTeamTrashResponse, true, sign),
    /** Every key chain link above `since` (oldest first), to check a newly sealed team key: the server sends them in pages. */
    teamKeyLinks: async (id: string, since: number): Promise<Out<typeof S.TeamKeyLinksResponse>> => {
      const links: Out<typeof S.TeamKeyLinksResponse>["links"] = [];
      for (let from = since; ; ) {
        const page = await call("GET", `/api/teams/${enc(id)}/key-links?since=${from}`, undefined, S.TeamKeyLinksResponse, true);
        links.push(...page.links);
        const last = page.links.at(-1)?.keyVersion;
        // A page that doesn't move forward ends it, whatever the server claims.
        if (!page.more || last === undefined || last <= from) return { links };
        from = last;
      }
    },
    /** The team's events, newest first; `before` is the id of the last event of the page before. */
    teamAudit: (id: string, before?: string): Promise<Out<typeof S.TeamAuditResponse>> =>
      call("GET", `/api/teams/${enc(id)}/audit${before ? `?before=${enc(before)}` : ""}`, undefined, S.TeamAuditResponse, true),

    createFeedback: (b: In<typeof S.CreateFeedbackRequest>): Promise<Out<typeof S.FeedbackThread>> =>
      call("POST", "/api/feedback", b, S.FeedbackThread, true),
    listFeedback: (q?: {
      type?: FeedbackType;
      status?: FeedbackStatus[];
      closed?: boolean;
    }): Promise<Out<typeof S.ListFeedbackResponse>> => {
      const qs = queryString([
        ["type", q?.type],
        ...(q?.status ?? []).map((s): [string, string] => ["status", s]),
        ["closed", q?.closed === undefined ? undefined : String(q.closed)],
      ]);
      return call("GET", `/api/feedback${qs ? `?${qs}` : ""}`, undefined, S.ListFeedbackResponse, true);
    },
    /** One thread; also marks it read for the caller. */
    getFeedback: (id: string): Promise<Out<typeof S.FeedbackThread>> =>
      call("GET", `/api/feedback/${enc(id)}`, undefined, S.FeedbackThread, true),
    replyFeedback: (id: string, b: In<typeof S.FeedbackReplyRequest>): Promise<Out<typeof S.FeedbackEntry>> =>
      call("POST", `/api/feedback/${enc(id)}/messages`, b, S.FeedbackEntry, true),
    feedbackUnreadCount: (): Promise<Out<typeof S.UnreadCountResponse>> =>
      call("GET", "/api/feedback/unread-count", undefined, S.UnreadCountResponse, true),

    // ---- operator inbox (404 unless the account is an operator) ----
    adminListFeedback: (q?: {
      type?: FeedbackType;
      status?: FeedbackStatus[];
      unread?: boolean;
      cursor?: string;
    }): Promise<Out<typeof S.AdminListFeedbackResponse>> => {
      const qs = queryString([
        ["type", q?.type],
        ...(q?.status ?? []).map((s): [string, string] => ["status", s]),
        ["unread", q?.unread === undefined ? undefined : String(q.unread)],
        ["cursor", q?.cursor],
      ]);
      return call("GET", `/api/admin/feedback${qs ? `?${qs}` : ""}`, undefined, S.AdminListFeedbackResponse, true);
    },
    /** One thread; also marks it read for the operator side. */
    adminGetFeedback: (id: string): Promise<Out<typeof S.AdminFeedbackThread>> =>
      call("GET", `/api/admin/feedback/${enc(id)}`, undefined, S.AdminFeedbackThread, true),
    adminReplyFeedback: (id: string, b: In<typeof S.FeedbackReplyRequest>): Promise<Out<typeof S.FeedbackEntry>> =>
      call("POST", `/api/admin/feedback/${enc(id)}/messages`, b, S.FeedbackEntry, true),
    adminSetFeedbackStatus: (id: string, b: In<typeof S.SetFeedbackStatusRequest>): Promise<Out<typeof S.AdminFeedbackThread>> =>
      call("PATCH", `/api/admin/feedback/${enc(id)}`, b, S.AdminFeedbackThread, true),
    adminFeedbackUnreadCount: (): Promise<Out<typeof S.UnreadCountResponse>> =>
      call("GET", "/api/admin/feedback/unread-count", undefined, S.UnreadCountResponse, true),

    /** Tells the server an export happened (audit only; the file never leaves the browser). */
    recordExport: (b: In<typeof S.RecordExportRequest>): Promise<Out<typeof S.RecordExportResponse>> =>
      call("POST", "/api/audit/export", b, S.RecordExportResponse, true),
    health: (): Promise<Out<typeof S.HealthResponse>> =>
      call("GET", "/api/health", undefined, S.HealthResponse, false),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
