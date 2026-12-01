import type { FeedbackContext } from "@vault/api-client";

/** Set by Vite `define` from this package's version (vite.config.ts). */
declare const __APP_VERSION__: string;

/** What a bug report attaches: the client, its version and the browser. Nothing else. */
export function feedbackContext(): FeedbackContext {
  return { client: "web", appVersion: __APP_VERSION__, userAgent: navigator.userAgent.slice(0, 300) };
}
