// What the feedback screen needs, without a runtime import of @vault/api-client (screen tests run in
// Jest, which does not load the workspace packages). feedback.test.ts checks these against the package.
import type { FeedbackContext, FeedbackType } from "@vault/api-client";

export const FEEDBACK_TITLE_MAX = 200;
export const FEEDBACK_BODY_MAX = 10_000;
export const FEEDBACK_KINDS: { id: FeedbackType; name: string }[] = [
  { id: "bug", name: "Bug" },
  { id: "feature", name: "Feature request" },
];

/** The web app's warning, word for word. */
export const PLAINTEXT_WARNING =
  "Feedback is readable by the people who run Vault. Never paste passwords, 2FA codes or recovery codes.";

/** What a bug report attaches, as on the web: the client, its version and the platform. Nothing else. */
export function feedbackContext(appVersion: string, platform: string): FeedbackContext {
  return { client: "mobile", appVersion: appVersion.slice(0, 50), userAgent: platform.slice(0, 300) };
}
