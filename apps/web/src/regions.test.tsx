import { beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "./App";
import { IdbStorage } from "./idb-storage";
import { useRegions } from "./regions";
import { Session } from "./session";
import { SessionProvider } from "./session-context";
import { TWO_REGIONS, fakeServer, installFastArgon2 } from "./test/fake-server";

beforeEach(() => {
  installFastArgon2();
});

function Probe() {
  const r = useRegions();
  return <p>{r === undefined ? "loading" : (r?.current.name ?? "none")}</p>;
}

async function show(regions: NonNullable<Parameters<typeof fakeServer>[0]>["regions"]) {
  const server = await fakeServer({ regions });
  const session = new Session({ storage: new IdbStorage(`r-${Math.random()}`), local: localStorage, fetch: server.fetch, baseUrl: "" });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <SessionProvider session={session}>
        <Probe />
      </SessionProvider>
    </QueryClientProvider>,
  );
}

describe("useRegions", () => {
  it("gives the current region from the server's list", async () => {
    await show(TWO_REGIONS);
    expect(await screen.findByText("EU")).toBeTruthy();
  });

  it("gives null when the list cannot be fetched", async () => {
    await show("fail");
    expect(await screen.findByText("none")).toBeTruthy();
  });

  it("gives null when the current region is not in the list", async () => {
    await show({ ...TWO_REGIONS, current: "xx" });
    expect(await screen.findByText("none")).toBeTruthy();
  });
});
