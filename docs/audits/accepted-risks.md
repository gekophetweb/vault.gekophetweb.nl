# Accepted risks

Known, looked at, and left as they are on purpose. For every security check of this repository, by a person or an AI:

- **Read this list first,** and pass it on to every agent that helps with the check.
- **Don't report what is on it as a finding:** no severity, not in the counts, no fix proposed. Name it in one line under
  "Accepted risks, not checked again", with a link to this file.
- **Don't fix it** unless the owner asks for that risk by name. "Fix everything" doesn't include it.
- **After the "ignore until" date** the check may ask once whether it is still accepted. It still isn't fixed without being asked.
- **Only the risk as described is accepted.** If it gives away more than described here, or takes clearly less effort, that is a
  new finding.

## AR-1. The email-wide lock can show that an address has an account

- **Accepted:** 2026-12-26 by the owner. **Ignore until:** 2027-12-26, at least.
- **What:** someone who locks an address on purpose can see afterwards whether it has an account, or that its owner just signed in.
  They learn nothing about the password or the vault.
- **Effort:** at least 50 wrong tries from about ten networks, each time, for one address.
- **Why it stays:** it comes from two exceptions that protect the owner. A sign-in starts the count over, and networks the owner uses
  aren't held by this lock. Without them, anyone who knows the address could keep the owner out.
- **Where:** `apps/server/src/security/lockout.ts`
- **First reported:** finding 5 of [the ninth round](2026-12-25-security-audit-9.md)
