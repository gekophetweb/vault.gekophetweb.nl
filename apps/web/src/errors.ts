import { ApiError, MAX_TEAMS_PER_USER } from "@vault/api-client";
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

/** A message for the person in front of the screen: what happened and what to do. */
export function describeError(e: unknown): string {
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
      case "validation":
        return e.message;
      default:
        return e.message;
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
