import type { RegionsInfo } from "@vault/api-client";
import { useEffect, useState } from "react";
import type { MobileSession } from "../session";

export type Region = RegionsInfo["regions"][number];

/** The region list of `server` (kept per server by the session). Null until known or on failure. */
export function useRegions(session: MobileSession, server: string): RegionsInfo | null {
  const [info, setInfo] = useState<RegionsInfo | null>(null);
  useEffect(() => {
    let live = true;
    setInfo(null);
    session.regions().then(
      (v) => live && setInfo(v),
      () => live && setInfo(null),
    );
    return () => {
      live = false;
    };
  }, [session, server]);
  return info;
}

/**
 * The region `server` is, when the list has two or more regions and holds it; else null (a single
 * region, or a self-hosted server that is not in its own list, shows no region at all).
 */
export function currentRegion(info: RegionsInfo | null, server: string): Region | null {
  if (!info || info.regions.length < 2) return null;
  return info.regions.find((r) => r.origin === server) ?? null;
}
