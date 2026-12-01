import type { TeamMail } from "./team-mails.js";

/** Titles are user input: no control characters (header injection) and a bounded length in a subject. */
export function subjectSafe(s: string): string {
  const flat = s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  const points = Array.from(flat); // by code point, so a surrogate pair is never cut in half
  return points.length > 120 ? `${points.slice(0, 119).join("")}…` : flat;
}

// No mail here ever carries the message text: only titles, labels and links.

export function feedbackReplyMail(to: string, title: string, link: string): TeamMail {
  return {
    to,
    subject: `Reply to your feedback: ${subjectSafe(title)}`,
    text: `There is a reply to your feedback "${subjectSafe(title)}".\n\nRead it here:\n\n${link}`,
  };
}

export function feedbackStatusMail(to: string, title: string, statusLabel: string, link: string): TeamMail {
  return {
    to,
    subject: `Your feedback is now: ${subjectSafe(statusLabel)}`,
    text: `The status of your feedback "${subjectSafe(title)}" is now: ${statusLabel}.\n\nSee it here:\n\n${link}`,
  };
}

export function feedbackReplyAndStatusMail(to: string, title: string, statusLabel: string, link: string): TeamMail {
  return {
    to,
    subject: `Reply to your feedback: ${subjectSafe(title)}`,
    text: `There is a reply to your feedback "${subjectSafe(title)}", and its status is now: ${statusLabel}.\n\nRead it here:\n\n${link}`,
  };
}

export function operatorNewFeedbackMail(to: string, type: string, title: string, userEmail: string, link: string): TeamMail {
  return {
    to,
    subject: `New ${subjectSafe(type)} feedback: ${subjectSafe(title)}`,
    text: `${userEmail} sent new ${type} feedback: "${subjectSafe(title)}".\n\nOpen it here:\n\n${link}`,
  };
}

export function operatorUserReplyMail(to: string, title: string, userEmail: string, link: string): TeamMail {
  return {
    to,
    subject: `New reply on feedback: ${subjectSafe(title)}`,
    text: `${userEmail} replied to their feedback "${subjectSafe(title)}".\n\nOpen it here:\n\n${link}`,
  };
}
