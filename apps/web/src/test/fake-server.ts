import { createAccount, deriveRecoveryAuth, setArgon2id, type KdfParams } from "@vault/core";
import { vi } from "vitest";
import type { RegionsInfo } from "@vault/api-client";

/**
 * A fast stand-in for Argon2id (SHA-256 of password and salt) so tests don't spend seconds in
 * WASM. Counts its calls: login must run the KDF exactly once.
 */
export function installFastArgon2() {
  const calls = { n: 0 };
  setArgon2id(async ({ password, salt }) => {
    calls.n++;
    const buf = new Uint8Array(password.length + salt.length);
    buf.set(password);
    buf.set(salt, password.length);
    return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  });
  return calls;
}

export const STRONG_KDF: KdfParams = { alg: "argon2id", memoryKiB: 65536, iterations: 3, parallelism: 1 };
export const USER_ID = "0190a000-0000-7000-8000-000000000001";
const ROTATION_ID = "0190a000-0000-7000-8000-0000000000f1";

type Json = Record<string, unknown>;
const json = (status: number, body: unknown) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const CLOSED = ["done", "wont_do", "duplicate"];
type FeedbackState = { threads: Json[]; unread: number; queries: string[]; closeOnReply: boolean; pageSize: number; adminUnread: number };

const VALIDATION = () => json(400, { code: "validation", message: "Check the duplicate thread id" });

/**
 * The operator endpoints over the same `state.threads` (each may carry `userEmail` and `opUnread`).
 * Paging: `pageSize` threads per page, the cursor is the next offset.
 */
function adminFeedbackRoute(fb: FeedbackState, url: URL, init: RequestInit | undefined, body: Json): Response {
  const method = init?.method ?? "GET";
  if (url.pathname === "/api/admin/feedback/unread-count") return json(200, { count: fb.adminUnread });
  if (url.pathname === "/api/admin/feedback") {
    fb.queries.push(url.search);
    const type = url.searchParams.get("type");
    const statuses = url.searchParams.getAll("status");
    const unreadOnly = url.searchParams.get("unread") === "true";
    const matches = fb.threads.filter(
      (t) => (!type || t.type === type) && (statuses.length === 0 || statuses.includes(String(t.status))) && (!unreadOnly || t.opUnread),
    );
    const start = Number(url.searchParams.get("cursor") ?? 0);
    const page = matches.slice(start, start + fb.pageSize);
    const threads = page.map((t) => ({
      id: t.id,
      type: t.type,
      title: t.title,
      status: t.status,
      lastMessageAt: t.lastMessageAt,
      unread: !!t.opUnread,
      userEmail: t.userEmail ?? "user@example.com",
    }));
    return json(200, { threads, nextCursor: start + fb.pageSize < matches.length ? String(start + fb.pageSize) : null });
  }
  const m = /^\/api\/admin\/feedback\/([^/]+)(\/messages)?$/.exec(url.pathname);
  const thread = fb.threads.find((t) => t.id === m?.[1]);
  if (!m || !thread) return json(404, { code: "not_found", message: "Not found" });
  const entries = thread.entries as Json[];
  const nextId = () => `0190a000-0000-7000-8000-${String(7000 + entries.length).padStart(12, "0")}`;
  const message = (text: unknown): Json => ({ kind: "message", id: nextId(), author: "operator", body: text, createdAt: new Date().toISOString() });
  const view = () => ({ userEmail: "user@example.com", ...thread, unread: !!thread.opUnread });
  if (m[2]) {
    const entry = message(body.body);
    entries.push(entry);
    return json(201, entry);
  }
  if (method === "PATCH") {
    const status = String(body.status);
    if (status === "duplicate" ? !fb.threads.some((t) => t.id === body.duplicateOf && t !== thread) : body.duplicateOf !== undefined) {
      return VALIDATION();
    }
    entries.push({ kind: "status", id: nextId(), from: thread.status, to: status, createdAt: new Date().toISOString() });
    thread.status = status;
    thread.duplicateOf = body.duplicateOf ?? null;
    if (body.body) entries.push(message(body.body));
    return json(200, view());
  }
  const out = view();
  thread.opUnread = false;
  return json(200, out);
}

/** The user-side feedback endpoints over `state.threads`. */
function feedbackRoute(fb: FeedbackState, url: URL, init: RequestInit | undefined, body: Json): Response {
  const method = init?.method ?? "GET";
  if (url.pathname === "/api/feedback/unread-count") return json(200, { count: fb.unread });
  if (url.pathname === "/api/feedback") {
    if (method === "POST") {
      const now = new Date().toISOString();
      const id = `0190a000-0000-7000-8000-${String(900 + fb.threads.length).padStart(12, "0")}`;
      const thread = {
        id,
        type: body.type,
        title: body.title,
        status: "new",
        lastMessageAt: now,
        unread: false,
        context: body.context ?? null,
        duplicateOf: null,
        duplicateOfVisible: false,
        createdAt: now,
        entries: [{ kind: "message", id: `${id.slice(0, -1)}f`, author: "user", body: body.body, createdAt: now }],
      };
      fb.threads.unshift(thread);
      return json(201, thread);
    }
    fb.queries.push(url.search);
    const type = url.searchParams.get("type");
    const statuses = url.searchParams.getAll("status");
    const closed = url.searchParams.get("closed") === "true";
    const matches = fb.threads.filter((t) => (!type || t.type === type) && (statuses.length === 0 || statuses.includes(String(t.status))));
    const isClosed = (t: Json) => CLOSED.includes(String(t.status));
    const defaultView = statuses.length === 0 && !closed;
    const shown = matches.filter((t) => !defaultView || !isClosed(t) || t.unread);
    const hiddenClosed = defaultView ? matches.length - shown.length : 0;
    const threads = shown.map(({ id, type: ty, title, status, lastMessageAt, unread }) => ({ id, type: ty, title, status, lastMessageAt, unread }));
    return json(200, { threads, hiddenClosed });
  }
  const m = /^\/api\/feedback\/([^/]+)(\/messages)?$/.exec(url.pathname);
  const thread = fb.threads.find((t) => t.id === m?.[1]);
  if (!m || !thread) return json(404, { code: "not_found", message: "Not found" });
  if (!m[2]) {
    const out = { ...thread };
    thread.unread = false;
    return json(200, out);
  }
  if (fb.closeOnReply) {
    fb.closeOnReply = false;
    thread.status = "done";
  }
  if (CLOSED.includes(String(thread.status))) return json(409, { code: "thread_closed", message: "This thread is closed" });
  const entry = { kind: "message", id: `0190a000-0000-7000-8000-${String(5000 + (thread.entries as Json[]).length).padStart(12, "0")}`, author: "user", body: body.body, createdAt: new Date().toISOString() };
  (thread.entries as Json[]).push(entry);
  return json(201, entry);
}

/** An in-memory server with one account, enough for the auth flows. */
/** Two regions, this one first ("EU" at https://vault.example.test). */
export const TWO_REGIONS: RegionsInfo = {
  current: "eu",
  regions: [
    { id: "eu", name: "EU", origin: "https://vault.example.test" },
    { id: "usa", name: "USA", origin: "https://usa.vault.example.test" },
  ],
};
const ONE_REGION: RegionsInfo = { current: "default", regions: [{ id: "default", name: "localhost", origin: "http://localhost" }] };

export async function fakeServer(opts: { password?: string; totp?: string; kdf?: KdfParams; regions?: RegionsInfo | "fail" } = {}) {
  const password = opts.password ?? "correct horse battery staple";
  const acct = await createAccount(password, STRONG_KDF);
  const state = {
    acct,
    recoveryAuth: await deriveRecoveryAuth(acct.secrets.recoveryKey),
    preloginKdf: opts.kdf ?? STRONG_KDF,
    totp: opts.totp,
    requests: [] as { path: string; body: Json }[],
    offline: false,
    /** GET /api/regions answers this, or 500 for "fail". */
    regions: opts.regions ?? ONE_REGION,
    /** Paths whose next request fails with a network error. */
    failOnce: new Set<string>(),
    /** While set, /api/sync waits for it before answering (a slow sync). */
    syncGate: null as Promise<void> | null,
    items: new Map<string, Json>(),
    folders: new Map<string, Json>(),
    revision: 0,
    purgedRevision: 0,
    /** Account state for the settings screens. */
    twoFactorEnabled: !!opts.totp,
    sessionsPerPage: 100,
    sessions: [
      { id: "0190a000-0000-7000-8000-0000000000a1", deviceName: "This browser", deviceType: "web", createdAt: "2026-11-01T10:00:00.000Z", lastSeenAt: "2026-11-26T10:00:00.000Z", current: true },
      { id: "0190a000-0000-7000-8000-0000000000a2", deviceName: "Old phone", deviceType: "android", createdAt: "2026-10-01T10:00:00.000Z", lastSeenAt: "2026-10-05T10:00:00.000Z", current: false },
    ] as Json[],
    /** The code the fake server accepts for 2FA enable/disable. */
    setupCode: "123456",
    /** Salt the server holds after a password change (prelogin answers with it). */
    newSalt: null as string | null,
    /** Process the next password change, then fail the response (a lost answer). */
    loseResponse: false,
    /** Refuse item writes (quota). */
    rejectItems: false,
    /** The account's keypair upload (public key, encrypted private key), as login returns it; null when it has none. */
    keys: (acct.registration.keys ?? null) as Json | null,
    /** The keypair each email registered with (or null without one), as the real server stores it. */
    registeredKeys: new Map<string, Json | null>(),
    /** When true, a keypair upload answers 409 (another device uploaded one first). */
    keysConflict: false,
    /** When true, an account delete answers 409 last_admin (the user is a team's only admin). */
    lastAdmin: false,
    /** What GET /api/account reports as isOperator. */
    isOperator: false,
    /** The rows of the open account-key rotation, and the last committed rotation body. */
    rotationRows: null as { items: Map<string, Json>; folders: Map<string, Json> } | null,
    rotated: null as Json | null,
    /** One higher with every rotation; personal writes must name the current one. */
    accountKeyVersion: 1,
    /** Awaited by the next commit before it is applied, and then after it was (before its answer). */
    beforeCommit: null as (() => unknown) | null,
    afterCommit: null as (() => unknown) | null,
    /** What GET /api/teams/:id/audit answers (newest first), in pages of `teamAuditPage`. */
    teamAudit: [] as Json[],
    teamAuditPage: 100,
    /** GET/PUT /api/teams/:id/ip-allowlist: the saved entries, the address the server sees, and whether a PUT locks out. */
    ipAllowlist: [] as string[],
    yourIp: "203.0.113.9" as string | null,
    ipLockOut: false,
    /** The feedback endpoints: threads (full FeedbackThread shape, newest first), the unread count, and the next reply's fate. */
    feedback: {
      threads: [] as Json[],
      unread: 0,
      /** Query strings of GET /api/feedback, in order. */
      queries: [] as string[],
      /** The next reply closes the thread first and answers 409 thread_closed. */
      closeOnReply: false,
      /** Operator inbox: threads per page, and the operator's unread count. */
      pageSize: 50,
      adminUnread: 0,
    },
  };
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (state.offline) throw new TypeError("Failed to fetch");
    const url = new URL(String(input), "http://x");
    if (state.failOnce.delete(url.pathname)) throw new TypeError("Failed to fetch");
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Json;
    state.requests.push({ path: url.pathname, body });
    // After a rotation the server has the new material.
    const r = { ...state.acct.registration, ...(state.rotated as Partial<typeof state.acct.registration> | null) };
    const underKey = () => (Number(body.accountKeyVersion ?? 1) === state.accountKeyVersion ? null : json(409, { code: "account_key_changed", message: "The account key changed" }));
    switch (url.pathname) {
      case "/api/regions":
        return state.regions === "fail" ? json(500, { code: "internal", message: "down" }) : json(200, state.regions);
      case "/api/auth/prelogin":
        return json(200, { kdf: state.preloginKdf, salt: state.newSalt ?? r.salt });
      case "/api/auth/login":
        if (body.authKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
        if (state.totp) {
          if (body.totpCode === undefined) return json(401, { code: "totp_required", message: "code" });
          if (body.totpCode !== state.totp) return json(401, { code: "totp_invalid", message: "bad code" });
        }
        return json(200, {
          accessToken: "access-1",
          refreshToken: "refresh-1",
          kdf: r.kdf,
          salt: r.salt,
          wrappedAccountKey: r.wrappedAccountKey,
          accountKeyVersion: state.accountKeyVersion,
          userId: USER_ID,
          keys: state.keys,
        });
      case "/api/auth/verify-email/params":
        if (body.token !== "good-token") return json(400, { code: "validation", message: "Invalid or expired verification link" });
        return json(200, { kdf: r.kdf, salt: r.salt });
      case "/api/auth/verify-email":
        if (body.token !== "good-token") return json(400, { code: "validation", message: "Invalid or expired verification link" });
        if (body.authKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
        return json(204, null);
      case "/api/auth/register":
        state.registeredKeys.set(String(body.email), (body.keys as Json | undefined) ?? null);
        return json(201, {});
      case "/api/account/keys":
        if (state.keysConflict) return json(409, { code: "conflict", message: "Keys exist" });
        state.keys = { publicKey: body.publicKey, privateKeyEnc: body.privateKeyEnc };
        return json(200, {});
      case "/api/account/sign-key":
        if (init?.method === "POST") {
          if (body.currentAuthKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
          if (body.replaces !== state.keys?.signPublicKey) return json(409, { code: "conflict", message: "Changed" });
          state.keys = { ...state.keys!, signPublicKey: body.signPublicKey, signPrivateKeyEnc: body.signPrivateKeyEnc, keySig: body.keySig };
          return json(204, null);
        }
        if (state.keys?.signPublicKey) return json(409, { code: "conflict", message: "Signing key exists" });
        state.keys = { ...state.keys!, signPublicKey: body.signPublicKey, signPrivateKeyEnc: body.signPrivateKeyEnc, keySig: body.keySig };
        return json(204, null);
      case "/api/auth/logout":
        return json(204, null);
      case "/api/auth/refresh":
        return json(200, { accessToken: "access-2", refreshToken: "refresh-2" });
      case "/api/sync": {
        if (state.syncGate) await state.syncGate;
        // After a purge every device starts over, like the real server.
        const reset = Number(url.searchParams.get("since") ?? state.purgedRevision) < state.purgedRevision;
        return json(200, { revision: state.revision, epoch: "epoch-0", reset, folders: [...state.folders.values()], items: [...state.items.values()] });
      }
      case "/api/audit/export":
        return json(204, null);
      case "/api/account":
        if (init?.method === "DELETE") {
          if (body.authKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
          if (state.twoFactorEnabled) {
            if (body.totpCode === undefined) return json(401, { code: "totp_required", message: "code" });
            if (body.totpCode !== state.setupCode) return json(401, { code: "totp_invalid", message: "bad code" });
          }
          if (state.lastAdmin) return json(409, { code: "last_admin", message: "Hand over the admin role of your teams first" });
          return json(204, null);
        }
        return json(200, { email: "a@example.com", twoFactorEnabled: state.twoFactorEnabled, isOperator: state.isOperator, createdAt: "2026-01-01T00:00:00.000Z" });
      case "/api/account/password":
        if (body.currentAuthKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
        state.newSalt = String(body.salt);
        if (state.loseResponse) {
          state.loseResponse = false;
          throw new TypeError("Failed to fetch");
        }
        return json(204, null);
      case "/api/account/recovery-key":
        if (body.currentAuthKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
        if (state.twoFactorEnabled && body.totpCode === undefined) return json(401, { code: "totp_required", message: "code" });
        return json(204, null);
      case "/api/account/2fa/setup":
        if (body.authKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
        return json(200, {
          secret: "JBSWY3DPEHPK3PXP",
          otpauthUri: "otpauth://totp/Vault:a%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Vault",
        });
      case "/api/account/2fa/enable":
        if (body.code !== state.setupCode) return json(401, { code: "totp_invalid", message: "bad code" });
        state.twoFactorEnabled = true;
        return json(204, null);
      case "/api/account/2fa/disable":
        if (body.authKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
        if (body.code !== state.setupCode) return json(401, { code: "totp_invalid", message: "bad code" });
        state.twoFactorEnabled = false;
        return json(204, null);
      case "/api/account/sessions": {
        const from = state.sessions.findIndex((x) => x.id === url.searchParams.get("before")) + 1;
        const to = from + state.sessionsPerPage;
        return json(200, { sessions: state.sessions.slice(from, to), more: state.sessions.length > to });
      }
      case "/api/account/empty-trash": {
        if (body.authKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
        if (state.twoFactorEnabled && body.totpCode === undefined) return json(401, { code: "totp_required", message: "code" });
        let removed = 0;
        for (const [rows, ids] of [[state.items, body.itemIds], [state.folders, body.folderIds]] as [Map<string, Json>, string[] | undefined][]) {
          for (const [id, row] of [...rows]) {
            if (!row.deletedAt && !ids?.includes(id)) continue;
            if (body.revision === undefined || Number(row.revision) <= Number(body.revision)) removed += rows.delete(id) ? 1 : 0;
          }
        }
        if (removed > 0) state.purgedRevision = ++state.revision;
        return json(200, { removed });
      }
      case "/api/auth/recover/challenge":
        if (body.recoveryAuth !== state.recoveryAuth) return json(401, { code: "invalid_credentials", message: "bad" });
        return json(200, { wrappedAccountKeyRecovery: r.wrappedAccountKeyRecovery });
      case "/api/auth/recover":
        if (state.totp && body.totpCode === undefined) return json(401, { code: "totp_required", message: "code" });
        if (body.recoveryAuth !== state.recoveryAuth) return json(401, { code: "invalid_credentials", message: "bad" });
        state.newSalt = String(body.salt);
        state.recoveryAuth = String((body.newRecovery as Json).recoveryAuth);
        if (state.loseResponse) {
          state.loseResponse = false;
          throw new TypeError("Failed to fetch");
        }
        return json(204, null);
      default: {
        if (url.pathname.startsWith("/api/admin/feedback")) {
          return state.isOperator ? adminFeedbackRoute(state.feedback, url, init, body) : json(404, { code: "not_found", message: "Not found" });
        }
        if (url.pathname.startsWith("/api/feedback")) return feedbackRoute(state.feedback, url, init, body);
        if (/^\/api\/teams\/[^/]+\/ip-allowlist$/.test(url.pathname)) {
          if (init?.method === "PUT") {
            if (state.ipLockOut) return json(400, { code: "would_lock_out", message: `The list must include the network you are on now (${state.yourIp})` });
            const previous = body.previous as string[] | undefined;
            if (previous && previous.join(",") !== state.ipAllowlist.join(",")) {
              return json(409, { code: "conflict", message: "Another admin changed the allowed networks meanwhile. Check the list as it is now and save again." });
            }
            state.ipAllowlist = (body.entries as string[]).map((e) => e.replace(/^(\d+\.\d+\.\d+\.\d+)(?!\/|[\d.])/, "$1/32"));
          }
          return json(200, { entries: state.ipAllowlist, yourIp: state.yourIp });
        }
        if (/^\/api\/teams\/[^/]+\/audit$/.test(url.pathname)) {
          const before = url.searchParams.get("before");
          const rest = before ? state.teamAudit.slice(state.teamAudit.findIndex((e) => e.id === before) + 1) : state.teamAudit;
          return json(200, { events: rest.slice(0, state.teamAuditPage), more: rest.length > state.teamAuditPage });
        }
        const sm = /^\/api\/account\/sessions\/([^/]+)$/.exec(url.pathname);
        if (sm && init?.method === "DELETE") {
          const target = state.sessions.find((x) => x.id === sm[1]);
          const own = state.sessions.find((x) => x.current);
          if (target && own && String(target.createdAt) > String(own.createdAt)) return json(403, { code: "password_required", message: "password" });
          state.sessions = state.sessions.filter((x) => x.id !== sm[1]);
          return json(204, null);
        }
        const rm = /^\/api\/account\/sessions\/([^/]+)\/revoke$/.exec(url.pathname);
        if (rm && init?.method === "POST") {
          if (body.authKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
          if (state.twoFactorEnabled && body.totpCode === undefined) return json(401, { code: "totp_required", message: "code" });
          state.sessions = state.sessions.filter((x) => x.id !== rm[1]);
          return json(204, null);
        }
        if (url.pathname === "/api/account/key-rotation" && init?.method === "POST") {
          state.rotationRows = { items: new Map(), folders: new Map() };
          return json(200, { rotationId: ROTATION_ID });
        }
        if (url.pathname === `/api/account/key-rotation/${ROTATION_ID}/rows`) {
          for (const x of body.items as Json[]) state.rotationRows!.items.set(String(x.id), x);
          for (const x of body.folders as Json[]) state.rotationRows!.folders.set(String(x.id), x);
          return json(204, null);
        }
        if (url.pathname === `/api/account/key-rotation/${ROTATION_ID}/commit`) {
          if (body.currentAuthKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
          if (state.twoFactorEnabled && body.totpCode === undefined) return json(401, { code: "totp_required", message: "code" });
          await state.beforeCommit?.();
          const rows = state.rotationRows!;
          if (body.accountKeyVersion !== state.accountKeyVersion) return json(409, { code: "conflict", message: "key version" });
          if (body.revision !== state.revision || [...state.items.keys()].some((id) => !rows.items.has(id))) {
            return json(409, { code: "conflict", message: "The vault changed meanwhile; start again" });
          }
          const rev = ++state.revision;
          for (const [id, row] of state.items) state.items.set(id, { ...row, ...rows.items.get(id)!, revision: rev });
          for (const [id, row] of state.folders) state.folders.set(id, { ...row, nameEnc: rows.folders.get(id)!.nameEnc, revision: rev });
          state.keys = {
            ...state.keys!,
            privateKeyEnc: body.privateKeyEnc,
            ...(body.signPrivateKeyEnc ? { signPrivateKeyEnc: body.signPrivateKeyEnc } : {}),
            ...(body.publicKey ? { publicKey: body.publicKey, keySig: body.keySig } : {}),
            ...(body.signPublicKey ? { signPublicKey: body.signPublicKey } : {}),
          };
          state.newSalt = String(body.salt);
          state.rotated = body;
          state.accountKeyVersion++;
          await state.afterCommit?.();
          return json(204, null);
        }
        const fm = /^\/api\/folders\/([^/]+)$/.exec(url.pathname);
        if (fm && init?.method === "PUT") {
          const refused = underKey();
          if (refused) return refused;
          const row = {
            id: fm[1]!,
            parentId: body.parentId ?? null,
            nameEnc: body.nameEnc,
            revision: ++state.revision,
            updatedAt: new Date().toISOString(),
            deletedAt: null,
          };
          state.folders.set(row.id, row);
          return json(200, row);
        }
        const m = /^\/api\/items\/([^/]+)$/.exec(url.pathname);
        if (m && init?.method === "PUT") {
          const refused = underKey();
          if (refused) return refused;
          if (state.rejectItems) return json(400, { code: "validation", message: "Over the storage quota" });
          const row = {
            id: m[1]!,
            folderId: body.folderId ?? null,
            wrappedItemKey: body.wrappedItemKey,
            payloadEnc: body.payloadEnc,
            revision: ++state.revision,
            updatedAt: new Date().toISOString(),
            deletedAt: null,
          };
          state.items.set(row.id, row);
          return json(200, row);
        }
        return json(404, { code: "not_found", message: "nope" });
      }
    }
  });
  return { state, fetch, password, paths: () => state.requests.map((q) => q.path) };
}
