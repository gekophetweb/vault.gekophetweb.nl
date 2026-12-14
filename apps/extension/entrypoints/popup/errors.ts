import { PopupError } from "../../src/messages";

/** The web app's wording (apps/web/src/errors.ts) for the codes the background passes on. */
export function describeError(e: unknown): string {
  if (e instanceof PopupError) {
    switch (e.code) {
      case "wrong_password":
        return "Wrong master password.";
      case "invalid_credentials":
        return "That email and master password don't match an account. If you just signed up, confirm your email address first with the link we sent you.";
      case "email_unverified":
        return "Confirm your email address first. Use the link in the email we sent you.";
      case "totp_invalid":
        return "That code didn't work. Enter the current code from your authenticator app.";
      case "totp_required":
        return "Enter the 6-digit code from your authenticator app.";
      case "network":
        return "Can't reach the server. Check your connection and try again.";
      case "internal":
        return "The server had a problem. Try again in a moment.";
      case "no_response":
        return "The extension did not answer. Close the popup and open it again.";
      default:
        return e.message;
    }
  }
  return e instanceof Error ? e.message : "Something went wrong.";
}
