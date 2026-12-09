import type { FeedbackContext } from "@vault/api-client";
import { APP_VERSION } from "./version";

/** What a bug report attaches: the client, its version and the browser. Nothing else. */
export function feedbackContext(): FeedbackContext {
  return { client: "web", appVersion: APP_VERSION, userAgent: navigator.userAgent.slice(0, 300) };
}
