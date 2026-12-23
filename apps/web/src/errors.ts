import { ApiError, MAX_TEAMS_PER_USER, plainServerMessage } from "@vault/api-client";
import { KdfParamsError, VaultError } from "@vault/core";

/** "2 minutes", "45 seconds", "1 hour". */
export function formatWait(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.ceil(m / 60);
  return `${h} hour${h === 1 ? "" : "s"}`;
}

function retryAfter(e: ApiError): number | null {
  const b = e.body as { retryAfter?: unknown } | undefined;
  return typeof b?.retryAfter === "number" ? b.retryAfter : null;
}

/**
 * The server's own words as one plain line: without links or addresses, or it could tell the user where to type their
 * recovery key (security review 2026-12-23). What the user typed (`typed`), say a host name, stays readable.
 */
function serverWords(e: ApiError, typed: readonly string[]): string {
  if (!e.serverBody) return e.message;
  const own = [...typed].filter((t) => t !== "").sort((a, b) => b.length - a.length);
  // Private-use characters stand in for them, so nothing the server sends can pass for one.
  let text = e.message.replace(/[\ue000\ue001]/g, "");
  own.forEach((t, i) => (text = text.replaceAll(t, `\ue000${i}\ue001`)));
  return plainServerMessage(text).replace(/\ue000(\d+)\ue001/g, (_, i: string) => own[Number(i)] ?? "");
}

/** A message for the person in front of the screen: what happened and what to do. `typed`: see serverWords. */
export function describeError(e: unknown, typed: readonly string[] = []): string {
  if (e instanceof KdfParamsError) {
    return "The server sent encryption settings weaker than this app allows. Sign-in was stopped so your password stays safe.";
  }
  if (e instanceof ApiError) {
    const wait = retryAfter(e);
    switch (e.code) {
      case "invalid_credentials":
        return "That email and master password don't match an account. If you just signed up, confirm your email address first with the link we sent you.";
      case "email_unverified":
        return "Confirm your email address first. Use the link in the email we sent you.";
      case "totp_invalid":
        return "That code didn't work. Enter the current code from your authenticator app.";
      case "totp_required":
        return "Enter the 6-digit code from your authenticator app.";
      case "locked":
        return `Too many failed attempts. Try again in ${formatWait(wait ?? 60)}.`;
      case "rate_limited":
        return wait !== null
          ? `Too many requests. Try again in ${formatWait(wait)}.`
          : "Too many requests. Wait a moment and try again.";
      case "network":
        return "Can't reach the server. Check your connection and try again.";
      case "internal":
        return "The server had a problem. Try again in a moment.";
      default:
        return serverWords(e, typed);
    }
  }
  if (e instanceof VaultError) {
    switch (e.code) {
      case "wrong_password":
        return "Wrong master password.";
      case "wrong_recovery_key":
        return "That recovery key does not match this account.";
      case "encoding":
        return "That doesn't look like a recovery key. Check it and try again.";
      default:
        return e.message;
    }
  }
  return e instanceof Error ? e.message : "Something went wrong.";
}

/** `describeError` for creating a team or vault: both count against the same per-user limit. */
export function describeSpaceError(e: unknown): string {
  if (e instanceof ApiError && e.code === "limit") return `You've reached the limit of ${MAX_TEAMS_PER_USER} teams and vaults.`;
  return describeError(e);
}
