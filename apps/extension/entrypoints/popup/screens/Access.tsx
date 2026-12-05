import { useServerAccess } from "../useServerAccess";

/** "Allow access to <host>" when the browser has not granted the server's host yet. */
export function Access({ server }: { server: string }) {
  const { missing, host, request } = useServerAccess(server);
  if (!missing) return null;
  return (
    <button type="button" className="btn btn-wide" onClick={request}>
      Allow access to {host}
    </button>
  );
}
