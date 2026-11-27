export type TeamMail = { to: string; subject: string; text: string };

/** Never names the team: the team name is encrypted and the server does not know it. */
export function inviteMail(to: string, inviterEmail: string, appOrigin: string): TeamMail {
  return {
    to,
    subject: "You were invited to a shared team",
    text: `${inviterEmail} invited you to join a shared team in the vault.\n\nSign in (or create an account with this email address) and open your teams to accept:\n\n${appOrigin}/teams\n\nThe invitation expires in 7 days. If you do not know ${inviterEmail}, ignore this message.`,
  };
}

export function confirmedMail(to: string): TeamMail {
  return {
    to,
    subject: "You now have access to a shared team",
    text: "An admin confirmed your membership. The team's shared items are now available in your vault.",
  };
}

export function removedMail(to: string): TeamMail {
  return {
    to,
    subject: "You were removed from a shared team",
    text: "An admin removed you from a shared team. You no longer have access to its items.",
  };
}
