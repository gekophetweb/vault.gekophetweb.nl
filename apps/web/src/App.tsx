import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import type { Phase, Session } from "./session";
import { SessionProvider, useSession, useSessionState } from "./session-context";
import { AuthShell } from "./components/AuthShell";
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
import { VerifyPage } from "./routes/verify";

const home: Record<Exclude<Phase, "loading">, string> = { anon: "/login", locked: "/unlock", unlocked: "/vault" };

/** Renders `children` only in the allowed phases; otherwise sends the user where they belong. */
function Gate({ allow, children }: { allow: Phase[]; children: ReactNode }) {
  const { phase } = useSessionState();
  if (phase === "loading") return <div className="splash" aria-busy="true" />;
  if (!allow.includes(phase)) return <Navigate to={home[phase]} replace />;
  return <>{children}</>;
}

function Home() {
  const { phase } = useSessionState();
  if (phase === "loading") return <div className="splash" aria-busy="true" />;
  return <Navigate to={home[phase]} replace />;
}

const defaultQueryClient = new QueryClient();

export function App({ session, queryClient = defaultQueryClient }: { session: Session; queryClient?: QueryClient }) {
  // Unmount ends the vault and releases the single-writer lock (a page unload releases it anyway).
  useEffect(() => () => session.dispose(), [session]);
  return (
    <QueryClientProvider client={queryClient}>
      <SessionProvider session={session}>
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

/** The route table (tests render it inside a MemoryRouter). */
export function AppRoutes() {
  const session = useSession();
  const otherTab = useSyncExternalStore(session.subscribe, () => session.inOtherTab());
  if (otherTab) return <OtherTabNotice />;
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
      <Route path="*" element={<Home />} />
    </Routes>
  );
}
