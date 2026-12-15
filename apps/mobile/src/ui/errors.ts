// Copied from apps/web/src/errors.ts (the apps share no code outside packages/*), with the app's own wording
// for a wrong password and an unreachable server.
//
// Errors are told apart by their `code`, not by `instanceof`: ApiError (@vault/api-client) and VaultError
// (@vault/core) both carry one, and the codes do not overlap in meaning. Only plain constants are taken from
// @vault/api-client (MAX_TEAMS_PER_USER), so the limit message follows the server's limit.

import { MAX_TEAMS_PER_USER, plainServerMessage } from "@vault/api-client";

/** "2 minutes", "45 seconds", "1 hour". */
export function formatWait(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.ceil(m / 60);
  return `${h} hour${h === 1 ? "" : "s"}`;
}

function retryAfter(e: Error): number | null {
  const b = (e as { body?: { retryAfter?: unknown } }).body;
  return typeof b?.retryAfter === "number" ? b.retryAfter : null;
}

export const WRONG_PASSWORD = "Wrong master password";
export const WRONG_SIGN_IN = "Wrong email or master password. If you just signed up, confirm your email address first with the link we sent you.";
export const CANT_REACH = "Can't reach the server";

/** A message for the person in front of the screen: what happened and what to do. */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return "Something went wrong.";
  const code = (e as { code?: unknown }).code;
  const wait = retryAfter(e);
  switch (code) {
    case "kdf_params":
      return "The server sent encryption settings weaker than this app allows. Sign-in was stopped so your password stays safe.";
    // wrong_password: the local check (WrongPasswordError). invalid_credentials: the server's answer to a
    // wrong master password on sign-in (ApiError).
    case "wrong_password":
      return WRONG_PASSWORD;
    case "invalid_credentials":
      return WRONG_SIGN_IN;
    case "network":
      return CANT_REACH;
    case "email_unverified":
      return "Confirm your email address first. Use the link in the email we sent you.";
    case "totp_invalid":
      return "That code didn't work. Enter the current code from your authenticator app.";
    case "totp_required":
      return "Enter the 6-digit code from your authenticator app.";
    case "locked":
      return `Too many failed attempts. Try again in ${formatWait(wait ?? 60)}.`;
    case "rate_limited":
      return wait !== null ? `Too many requests. Try again in ${formatWait(wait)}.` : "Too many requests. Wait a moment and try again.";
    case "limit":
      return `You've reached the limit of ${MAX_TEAMS_PER_USER} teams and vaults.`;
    case "internal":
      return "The server had a problem. Try again in a moment.";
    default:
      // The server's own wording: one plain line without links, so a server can't put one to follow on screen.
      return (e as { serverBody?: unknown }).serverBody === true ? plainServerMessage(e.message) : e.message;
  }
}
