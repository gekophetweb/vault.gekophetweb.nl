/** The logout confirmation shown when changes haven't reached the server yet. */
export function confirmLogout(pending: number): boolean {
  const what = pending === 1 ? "1 unsynced change" : `${pending} unsynced changes`;
  return window.confirm(`${what} will be lost if you sign out now. Sign out anyway?`);
}
