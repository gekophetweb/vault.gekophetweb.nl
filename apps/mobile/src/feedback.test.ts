import { CreateFeedbackRequest, FEEDBACK_BODY_MAX as BODY, FEEDBACK_TITLE_MAX as TITLE, FEEDBACK_TYPES } from "@vault/api-client";
import { describe, expect, it } from "vitest";
import { FEEDBACK_BODY_MAX, FEEDBACK_KINDS, FEEDBACK_TITLE_MAX, feedbackContext } from "./feedback";

describe("feedback", () => {
  it("uses the server's limits and kinds", () => {
    expect(FEEDBACK_TITLE_MAX).toBe(TITLE);
    expect(FEEDBACK_BODY_MAX).toBe(BODY);
    expect(FEEDBACK_KINDS.map((k) => k.id)).toEqual([...FEEDBACK_TYPES]);
  });

  it("attaches a context the server accepts, cut to its limits", () => {
    const context = feedbackContext("0.1.0", `Android 16 ${"x".repeat(400)}`);
    expect(context.client).toBe("mobile");
    expect(context.userAgent).toHaveLength(300);
    expect(CreateFeedbackRequest.safeParse({ type: "bug", title: "t", body: "b", context }).success).toBe(true);
  });
});
