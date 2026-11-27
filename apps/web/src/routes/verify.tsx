import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { AuthShell } from "../components/AuthShell";
import { describeError } from "../errors";
import { useSession } from "../session-context";

/** /verify?token=…: the token is single-use, so the query runs once (no retry, no refetch). */
export function VerifyPage() {
  const session = useSession();
  const [params] = useSearchParams();
  const token = params.get("token") ?? "";
  const q = useQuery({
    queryKey: ["verify-email", token],
    queryFn: () => session.api.verifyEmail({ token }),
    enabled: token !== "",
    retry: false,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  if (!token || q.isError) {
    return (
      <AuthShell title="This link didn't work">
        <p>{token ? describeError(q.error) : "The link is missing its token."}</p>
        <p>
          Links expire after 24 hours and work once. To get a new one, sign up again with the same email address.
        </p>
        <Link className="btn btn-primary btn-wide" to="/login">
          Go to sign in
        </Link>
      </AuthShell>
    );
  }
  if (q.isPending) {
    return (
      <AuthShell title="Confirming your email">
        <p aria-live="polite">One moment…</p>
      </AuthShell>
    );
  }
  return (
    <AuthShell title="Email confirmed" lead="Your account is active.">
      <Link className="btn btn-primary btn-wide" to="/login">
        Sign in
      </Link>
    </AuthShell>
  );
}
