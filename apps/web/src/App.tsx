import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import type { Phase, Session } from "./session";
import { SessionProvider, useSessionState } from "./session-context";
import { ExportPage } from "./routes/export";
import { ImportPage } from "./routes/import";
import { ItemEditorRoute } from "./routes/item-editor";
import { LoginPage } from "./routes/login";
import { RecoverPage } from "./routes/recover";
import { RegisterPage } from "./routes/register";
import { SettingsPage } from "./routes/settings";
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

/** The route table (tests render it inside a MemoryRouter). */
export function AppRoutes() {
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
      <Route path="*" element={<Home />} />
    </Routes>
  );
}
