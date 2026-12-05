import { useQuery } from "@tanstack/react-query";
import type { RegionsInfo } from "@vault/api-client";
import { useSession } from "./session-context";

export type Region = RegionsInfo["regions"][number];
export type Regions = { current: Region; regions: Region[] };

/**
 * This vault's regions (data residency: one deployment and its own accounts per region), from the
 * server this page came from. `undefined` while loading; `null` when the list cannot be fetched or
 * does not hold the current region.
 */
export function useRegions(): Regions | null | undefined {
  const session = useSession();
  const q = useQuery({ queryKey: ["regions"], queryFn: () => session.api.regions(), staleTime: Infinity, retry: false });
  if (q.isPending) return undefined;
  if (!q.data) return null;
  const current = q.data.regions.find((r) => r.id === q.data.current);
  return current ? { current, regions: q.data.regions } : null;
}

/** Leaves for another region's address (a full page load: nothing is carried along). */
export function goToOrigin(url: string): void {
  window.location.assign(url);
}
