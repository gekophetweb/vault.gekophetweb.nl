import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@vault/api-client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { BLOCKED_NOTICE, RELOAD_NOTICE, type StorageNotice } from "./idb-storage";
import { useOperator } from "./account";
import { AUTO_LOCK_EVENT, createIdleLock, getAutoLockMinutes, type Phase, type Session } from "./session";
import { SessionProvider, useSession, useSessionState } from "./session-context";
import { AuthShell } from "./components/AuthShell";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AdminFeedbackListPage } from "./routes/admin-feedback-list";
import { AdminFeedbackThreadPage } from "./routes/admin-feedback-thread";
import { FeedbackListPage } from "./routes/feedback-list";
import { FeedbackNewPage } from "./routes/feedback-new";
import { FeedbackThreadPage } from "./routes/feedback-thread";
import { ExportPage } from "./routes/export";
import { ImportPage } from "./routes/import";
import { ItemEditorRoute } from "./routes/item-editor";
import { LoginPage } from "./routes/login";
import { RecoverPage } from "./routes/recover";
import { RegisterPage } from "./routes/register";
import { SettingsPage } from "./routes/settings";
import { TeamSettingsPage } from "./routes/team-settings";
import { TeamsPage } from "./routes/teams";
import { TrashPage } from "./routes/trash";
import { UnlockPage } from "./routes/unlock";
import { VaultLayout } from "./routes/vault";
import { VaultSettingsPage } from "./routes/vault-settings";
import { VerifyPage } from "./routes/verify";

const home: Record<Exclude<Phase, "loading">, string> = { anon: "/login", locked: "/unlock", unlocked: "/vault" };

/** Renders `children` only in the allowed phases; otherwise sends the user where they belong. */
function Gate({ allow, children }: { allow: Phase[]; children: ReactNode }) {
  const { phase } = useSessionState();
  if (phase === "loading") return <div className="splash" aria-busy="true" />;
  if (!allow.includes(phase)) return <Navigate to={home[phase]} replace />;
  return <>{children}</>;
}

/** Operator pages: anyone else goes to the vault (cosmetic, the server answers 404 anyway). */
function OperatorOnly({ children }: { children: ReactNode }) {
  const { isOperator, loading } = useOperator();
  if (loading) return <div className="splash" aria-busy="true" />;
  if (!isOperator) return <Navigate to="/vault" replace />;
  return <>{children}</>;
}

function Home() {
  const { phase } = useSessionState();
  if (phase === "loading") return <div className="splash" aria-busy="true" />;
  return <Navigate to={home[phase]} replace />;
}

/** Never retry the server's own 4xx verdict (a missing thread would sit blank for seconds); keep 2 retries otherwise. */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status < 500) return false;
  return failureCount < 2;
}

export const createQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: shouldRetryQuery } } });

const defaultQueryClient = createQueryClient();

/** What App needs to show storage upgrade notices (IdbStorage). */
export type StorageNotices = { notice(): StorageNotice | null; subscribeNotice(fn: () => void): () => void };

const NO_NOTICES: StorageNotices = { notice: () => null, subscribeNotice: () => () => {} };

/** A banner while the offline storage is held up by another tab, or out of date after an update in one. */
export function StorageNoticeBanner({ storage }: { storage: StorageNotices }) {
  const notice = useSyncExternalStore(
    (fn) => storage.subscribeNotice(fn),
    () => storage.notice(),
  );
  if (!notice) return null;
  return (
    <div className="notice notice-warn storage-notice" role="alert">
      {notice === "blocked" ? (
        BLOCKED_NOTICE
      ) : (
        <>
          {RELOAD_NOTICE}{" "}
          <button type="button" className="btn btn-small" onClick={() => window.location.reload()}>
            Reload
          </button>
        </>
      )}
    </div>
  );
}

/** What the user must know after the vault's encryption key changed (Session.keyNotice), until dismissed. */
export function KeyNoticeBanner() {
  const session = useSession();
  const notice = useSyncExternalStore(session.subscribe, () => session.keyNotice());
  if (!notice) return null;
  return (
    <div className="notice notice-warn storage-notice" role="alert">
      {notice}{" "}
      <button type="button" className="btn btn-small" onClick={() => session.dismissKeyNotice()}>
        OK
      </button>
    </div>
  );
}

export function App({
  session,
  queryClient = defaultQueryClient,
  storage = NO_NOTICES,
}: {
  session: Session;
  queryClient?: QueryClient;
  /** The offline storage, for its upgrade notices (IdbStorage). */
  storage?: StorageNotices;
}) {
  // Unmount ends the vault and releases the single-writer lock (a page unload releases it anyway).
  useEffect(() => () => session.dispose(), [session]);
  return (
    <QueryClientProvider client={queryClient}>
      <SessionProvider session={session}>
        <StorageNoticeBanner storage={storage} />
        <KeyNoticeBanner />
        <BrowserRouter>
          <AppRoutes />
        </BrowserRouter>
      </SessionProvider>
    </QueryClientProvider>
  );
}

export const OTHER_TAB_NOTICE = "Your vault is open in another tab. Use that tab, or close it and reload here.";

/** Full-screen notice while another tab holds this user's vault (this tab opens and writes nothing). */
function OtherTabNotice() {
  return (
    <AuthShell title="Open in another tab">
      <p role="alert">{OTHER_TAB_NOTICE}</p>
    </AuthShell>
  );
}

/**
 * Empties the query cache when the session leaves `unlocked` (sign-out, lock, session loss), so
 * nothing cached for one user (account info, feedback, vault data) is shown to the next, or after a lock.
 */
function useClearCacheOnLeavingUnlocked() {
  const { phase } = useSessionState();
  const queryClient = useQueryClient();
  const previous = useRef(phase);
  useEffect(() => {
    if (previous.current === "unlocked" && phase !== "unlocked") queryClient.clear();
    previous.current = phase;
  }, [phase, queryClient]);
}

/**
 * Locks after the idle timeout (setting in localStorage; 0 = never) whenever the vault is open, whatever page shows:
 * pages outside the vault (a confirmation link, recovery) don't keep it open for good.
 */
function useIdleLock() {
  const session = useSession();
  const { phase } = useSessionState();
  const [lockMinutes, setLockMinutes] = useState(() => getAutoLockMinutes(localStorage));
  useEffect(() => {
    const changed = () => setLockMinutes(getAutoLockMinutes(localStorage));
    window.addEventListener(AUTO_LOCK_EVENT, changed);
    return () => window.removeEventListener(AUTO_LOCK_EVENT, changed);
  }, []);
  useEffect(() => {
    if (phase !== "unlocked") return;
    return createIdleLock({ timeoutMs: lockMinutes * 60_000, onIdle: () => session.lock(), target: document });
  }, [session, lockMinutes, phase]);
}

/** The route table (tests render it inside a MemoryRouter). */
export function AppRoutes() {
  const session = useSession();
  const otherTab = useSyncExternalStore(session.subscribe, () => session.inOtherTab());
  useClearCacheOnLeavingUnlocked();
  useIdleLock();
  if (otherTab) return <OtherTabNotice />;
  // Inside the idle lock, which keeps running while the error screen shows.
  return (
    <ErrorBoundary>
      <PageRoutes />
    </ErrorBoundary>
  );
}

function PageRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/verify" element={<VerifyPage />} />
      <Route path="/recover" element={<RecoverPage />} />
      <Route
        path="/login"
        element={
          <Gate allow={["anon"]}>
            <LoginPage />
          </Gate>
        }
      />
      <Route
        path="/unlock"
        element={
          <Gate allow={["locked"]}>
            <UnlockPage />
          </Gate>
        }
      />
      <Route
        path="/vault"
        element={
          <Gate allow={["unlocked"]}>
            <VaultLayout />
          </Gate>
        }
        >
        <Route index element={null} />
        <Route path="item/:id" element={<ItemEditorRoute />} />
        <Route path="new" element={<ItemEditorRoute />} />
        <Route path="trash" element={<TrashPage />} />
        <Route path="import" element={<ImportPage />} />
        <Route path="export" element={<ExportPage />} />
        <Route path="settings" element={<SettingsPage />} />
      </Route>
      <Route
        path="/teams"
        element={
          <Gate allow={["unlocked"]}>
            <VaultLayout />
          </Gate>
        }
      >
        <Route index element={<TeamsPage />} />
        <Route path=":id/settings" element={<TeamSettingsPage />} />
      </Route>
      <Route
        path="/vaults"
        element={
          <Gate allow={["unlocked"]}>
            <VaultLayout />
          </Gate>
        }
      >
        <Route path=":id/settings" element={<VaultSettingsPage />} />
      </Route>
      <Route
        path="/feedback"
        element={
          <Gate allow={["unlocked"]}>
            <VaultLayout />
          </Gate>
        }
      >
        <Route index element={<FeedbackListPage />} />
        <Route path="new" element={<FeedbackNewPage />} />
        <Route path=":id" element={<FeedbackThreadPage />} />
      </Route>
      <Route
        path="/admin/feedback"
        element={
          <Gate allow={["unlocked"]}>
            <VaultLayout />
          </Gate>
        }
      >
        <Route
          index
          element={
            <OperatorOnly>
              <AdminFeedbackListPage />
            </OperatorOnly>
          }
        />
        <Route
          path=":id"
          element={
            <OperatorOnly>
              <AdminFeedbackThreadPage />
            </OperatorOnly>
          }
        />
      </Route>
      <Route path="*" element={<Home />} />
    </Routes>
  );
}
