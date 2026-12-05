import { useEffect, useState } from "react";
import type { RegionsInfo } from "@vault/api-client";
import { send } from "../../src/messages";

export type Region = RegionsInfo["regions"][number];

/** The region list of `server`, from the background (kept per server). Null until known or on failure. */
export function useRegions(server: string): RegionsInfo | null {
  const [info, setInfo] = useState<RegionsInfo | null>(null);
  useEffect(() => {
    let live = true;
    setInfo(null);
    send<RegionsInfo | null>({ type: "regions" }).then(
      (v) => live && setInfo(isRegionsInfo(v) ? v : null),
      () => live && setInfo(null),
    );
    return () => {
      live = false;
    };
  }, [server]);
  return info;
}

/** Only a well-formed list counts; anything else from the background means "no list". */
function isRegionsInfo(v: unknown): v is RegionsInfo {
  return typeof v === "object" && v !== null && typeof (v as RegionsInfo).current === "string" && Array.isArray((v as RegionsInfo).regions);
}

/**
 * The region `server` is, when the list has two or more regions and holds it; else null (a single
 * region, or a self-hosted server that is not in its own list, shows no region at all).
 */
export function currentRegion(info: RegionsInfo | null, server: string): Region | null {
  if (!info || info.regions.length < 2) return null;
  return info.regions.find((r) => r.origin === server) ?? null;
}
