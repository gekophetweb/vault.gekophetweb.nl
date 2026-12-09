export type WebPage = "register" | "recover" | "settings" | "import" | "export" | "feedback" | "teams";

// The web app's routes (apps/web/src/App.tsx). The vault's own pages sit under /vault.
const PATHS: Record<WebPage, string> = {
  register: "/register",
  recover: "/recover",
  settings: "/vault/settings",
  import: "/vault/import",
  export: "/vault/export",
  feedback: "/feedback",
  teams: "/teams",
};

/** The web app's page on the configured server, to open in the browser. */
export function webAppUrl(server: string, page: WebPage): string {
  return `${server.replace(/\/+$/, "")}${PATHS[page]}`;
}
