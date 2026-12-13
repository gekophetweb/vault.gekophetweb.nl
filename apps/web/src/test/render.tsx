import { render } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { AppRoutes, createQueryClient } from "../App";
import { IdbStorage } from "../idb-storage";
import { Session } from "../session";
import { SessionProvider } from "../session-context";
import type { fakeServer } from "./fake-server";

export type Server = Awaited<ReturnType<typeof fakeServer>>;

export function renderAt(session: Session, path: string) {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <SessionProvider session={session}>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

/** A session signed in as the fake server's account, with its IndexedDB cache. */
export async function signedIn(server: Server) {
  const storage = new IdbStorage(`app-${Math.random()}`);
  // Release A (signed member lists off), as the screens under test were written for it.
  const session = new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "", signedRosters: false });
  await session.ready;
  await session.completeLogin(await session.prepareLogin("a@example.com", server.password));
  return { session, storage };
}
