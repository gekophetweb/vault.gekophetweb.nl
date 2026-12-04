import { useQuery } from "@tanstack/react-query";
import { useSession } from "./session-context";

/**
 * The account info (`GET /api/account`), cached under ["account"]. `isOperator` is false until it
 * is known (and when the request fails, e.g. offline): the operator UI is cosmetic, the server
 * answers 404 to anyone else.
 */
export function useOperator(): { isOperator: boolean; loading: boolean } {
  const session = useSession();
  const q = useQuery({
    queryKey: ["account"],
    queryFn: () => session.api.getAccount(),
    staleTime: 5 * 60_000,
    retry: false,
  });
  return { isOperator: q.data?.isOperator === true, loading: q.isPending };
}
