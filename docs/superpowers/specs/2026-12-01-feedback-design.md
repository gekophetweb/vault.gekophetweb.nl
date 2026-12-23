# Vault — Feedback (Bug Reports and Feature Requests) — Design

Date: 2026-12-01
Status: Approved, implemented on feature/feedback
Builds on: `docs/superpowers/specs/2026-11-26-password-vault-design.md` (the "main spec"). Everything not
mentioned here stays as the main spec says.

## 1. Intent

Signed-in users can send **bug reports** and **feature requests** from inside the vault, follow what happens
to them through a **status**, and have a **conversation** about them with the people who run the service.

**Why:** the service is open to the public and still young. Bugs need to reach the operator with enough
context to act on, and feature ideas need a home. The user should hear back and see progress, instead of
mailing into a void.

What counts as success: a user reports a bug from the website (later the extension and the phone app),
gets an email and an unread marker when the operator replies, answers a follow-up question in the same
thread, and sees the status move to *Done*. The operator works through all feedback from one inbox on the
website.

## 2. Goals

- A signed-in user creates feedback of type **Bug** or **Feature request**, with a title and a message.
- Each piece of feedback is a **thread**: the user and the operator can keep replying.
- Each thread has a **status**, changed only by the operator:
  `new → under_review → planned → in_progress → done`, and the closed states `wont_do` and `duplicate`.
  The operator may set any status at any time; there is no enforced order.
- A user sees **all their own feedback** ("My feedback"): status, last activity and the full conversation.
- **Notifications, both ways:**
  - User: an email when the operator replies or changes the status, plus an **unread marker** in the app.
  - Operator: an email when new feedback arrives or a user replies, plus unread counts in the admin inbox.
- **Operator inbox** on the website: list all feedback, filter by type, status and unread; open a thread,
  reply, change status.
- **Bug context is added automatically**: client (`web` / `extension` / `mobile`), app version, and browser
  or OS (from the user agent). The user sees what is attached before sending.
- Built once on the server and in `packages/api-client`, so the **browser extension** and **phone app** add
  the feature with UI only. This phase ships the **website**.

## 3. Non-goals (this phase)

- Feedback screens in the browser extension and phone app (they don't exist yet; they reuse the API later).
- Attachments or screenshots (main spec §3: no attachments and file storage).
- Public feedback, voting on feature requests, or users seeing each other's feedback.
- Anonymous feedback, or feedback from people who are not signed in.
- Several operator roles or assigning threads to a person. There is one kind of operator.
- Push notifications on the phone (later, with the phone app).
- Team admins handling feedback. Team admins (`team_members.role = 'admin'`) are unrelated to operators.

## 4. Anti-goals (failure even if it "works")

- Any vault secret (password, TOTP secret, vault key) reaches the server through feedback, sent
  automatically by the client. Automatic context never includes vault data.
- A bug or a request through the API can make someone an operator.
- A user can read or reply to another user's feedback.
- Feedback becomes a way to spam the operator's mailbox, or other users' mailboxes.

## 5. Constraints

- **Not zero-knowledge, on purpose.** The operator has to read feedback, so the server stores it in
  plaintext. This is the one place in the product where that is true. The form says so plainly:
  *"Feedback is readable by the people who run Vault. Never paste passwords, 2FA codes or recovery codes."*
- GDPR: feedback is personal data. Account deletion deletes the user's feedback threads (cascade), and the
  privacy policy (main spec phase 5) mentions feedback.
- **Backups:** main spec §8 says backups hold only ciphertext. With feedback that is no longer true: nightly
  `pg_dump`s hold feedback in plaintext, and a deleted account's feedback stays in backups taken before the
  deletion until they rotate out. The main spec's backup line and the privacy text are updated to say so.
- Everything else as the main spec: Docker, Cloudflare Tunnel only, git flow (`feature/feedback`).

## 6. Approaches considered

| | Approach | Trade-offs |
|---|---|---|
| **A (chosen)** | Built into the vault: new Postgres tables, Hono routes in `apps/server`, typed calls in `packages/api-client`, user and operator screens in `apps/web`. | Data stays on our server in the EU. Reuses auth, rate limits, audit log and mailer. Extension and app reuse the API. We build the admin screens ourselves. |
| B | An outside tool (GitHub Issues, Freescout, Zammad) | Admin side ready-made. But users leave the app or need another account, data lives elsewhere, and in-app status means an integration. Works against the why. |
| C | Email only | Cheapest. No status, and the user can't see their feedback in the app. Fails the main goals. |

Chosen by the user: **A**, with **conversations** (not a single reply).

## 7. Operator role

- New column `users.is_operator boolean not null default false`.
- It is set **only from the command line**: a new `pnpm operator:grant <email>` / `operator:revoke <email>`
  script in `apps/server/src/db/` next to `migrate-cli.ts`, run inside the server container. No API route
  ever writes it.
- The server checks it on every operator route (middleware `requireOperator`, after `requireAuth`). It is
  returned to the client in the account info so the web app can show the **Admin** entry, but the UI hiding
  is cosmetic; the server is the gate.
- Granting and revoking are written to the audit log (`operator_granted`, `operator_revoked`, added to the
  `AuditEvent` union). The CLI has no HTTP request, so `audit()` gets a variant without IP and user agent
  (both stored as null). *(my call)*
- An operator is also a normal user and can send feedback of their own.

## 8. Data model

```
feedback_threads
  id              uuid v7 pk
  user_id         uuid fk users  on delete cascade
  type            text  check in ('bug', 'feature')
  title           text  not null  (1..200 chars)
  status          text  not null default 'new'
                  check in ('new','under_review','planned','in_progress','done','wont_do','duplicate')
  context         jsonb null      -- { client, appVersion, userAgent } for bugs; null otherwise
  created_at      timestamptz
  duplicate_of    uuid null fk feedback_threads on delete set null  -- only with status 'duplicate'
  last_message_at timestamptz     -- for sorting; bumped on every message
  user_notified_at     timestamptz null  -- last feedback mail to the user about this thread (throttle)
  operator_notified_at timestamptz null  -- last feedback mail to operators about this thread (throttle)
  user_read_at     timestamptz    -- last time the user opened the thread
  operator_read_at timestamptz null -- last time any operator opened it
  index (user_id, last_message_at desc)
  index (status, last_message_at desc)

feedback_messages
  id          uuid v7 pk
  thread_id   uuid fk feedback_threads on delete cascade
  author      text check in ('user', 'operator')
  author_user_id uuid fk users on delete set null   -- which operator, for the record
  body        text not null (1..10 000 chars)
  created_at  timestamptz
  index (thread_id, created_at)

feedback_events                         -- status changes, shown inline in the thread
  id          uuid v7 pk
  thread_id   uuid fk feedback_threads on delete cascade
  from_status text, to_status text
  by_user_id  uuid fk users on delete set null
  created_at  timestamptz
```

The first message of a thread is the user's original description, so the thread view is one list.

**Unread** is computed, not stored per message:
- for the user: there is an operator message or status event newer than `user_read_at`;
- for operators: there is a user message newer than `operator_read_at` (or the thread is new and has never
  been opened). Operators share one read marker: one operator reading it marks it read for all. *(my call:
  there is one operator in practice.)*

## 9. API

All routes need a signed-in session (existing `requireAuth`). Bodies are validated with the shared zod
schemas in `packages/api-client/src/schemas.ts`.

User (`/api/feedback`):

| Method | Path | Does |
|---|---|---|
| POST | `/api/feedback` | Create a thread: `{ type, title, body, context? }`. `context` is only kept for `bug`. |
| GET | `/api/feedback?type=&status=&closed=` | The caller's threads: id, type, title, status, last_message_at, `unread`. Filters as below. |
| GET | `/api/feedback/:id` | One of the caller's threads with messages and status events; marks it read for the user. |
| POST | `/api/feedback/:id/messages` | The user replies: `{ body }`. |
| GET | `/api/feedback/unread-count` | Number for the badge. |

`GET /api/account` (`AccountInfoResponse`) gains `isOperator: boolean`.

**User list filters:** `type` (`bug` / `feature`), `status` (one or more statuses), and `closed`
(`true` includes closed threads). **Closed threads are left out by default** (`closed` absent or
`false`), unless `status` names a closed status. A closed thread with an unread operator message is still
returned, so a final reply is never hidden. *(decided by the user; the unread exception is my call)*
The response also carries `hiddenClosed: number`, the count of closed threads the filter left out.

Operator (`/api/admin/feedback`, `requireOperator`):

| Method | Path | Does |
|---|---|---|
| GET | `/api/admin/feedback?type=&status=&unread=&cursor=` | All threads, newest activity first, with the author's email; paginated (50). |
| GET | `/api/admin/feedback/:id` | One thread; marks it read for operators. |
| GET | `/api/admin/feedback/unread-count` | Number for the operator's Admin badge. |
| POST | `/api/admin/feedback/:id/messages` | The operator replies: `{ body }`. |
| PATCH | `/api/admin/feedback/:id` | Change status: `{ status, duplicateOf?, body? }`. Writes a `feedback_events` row; an optional `body` adds an operator message in the same transaction, so a reply plus a status change is one action and one mail. *(my call)* |

**Duplicates:** `duplicateOf` is required when the status is `duplicate` and cleared on any other status.
The operator sees and follows the link. The user sees "Duplicate of an existing request"; the link is shown
only when the original thread is also theirs, because another user's thread is never visible to them.
*(my call)*

A user asking for another user's thread gets `404 not_found` (not 403), so thread ids can't be probed.

**Closed threads** (`done`, `wont_do`, `duplicate`): the user **cannot reply**. `POST /api/feedback/:id/messages`
returns `409 thread_closed`. The operator can still reply, and can reopen the thread by setting an open
status, after which the user can reply again. *(decided by the user; operator side is my call)*

## 10. Notifications

**Email**, through the existing `Mailer`, with templates in a new `apps/server/src/mail/feedback-mails.ts`
(the same style as `team-mails.ts`):

- To the user, on an operator reply: subject *"Reply to your feedback"*, the thread title, a link to
  `${appOrigin}/feedback/:id`. **The reply text is not included in the email** — the user reads it in the
  app. *(my call: keeps the mail short and avoids quoting anything sensitive into inboxes.)*
- To the user, on a status change: *"Your feedback is now: Planned"* with the link.
- To operators (every user with `is_operator`), on new feedback and on user replies: type, title, the
  user's email and a link to `${appOrigin}/admin/feedback/:id`.

**Batching:** a reply and a status change sent together (`PATCH` with `body`) send one mail. Mails about the
same thread are throttled to **one per 10 minutes per side**, using `user_notified_at` /
`operator_notified_at` on the thread, so the throttle survives a restart. An event inside the window sends
no mail and is seen in the app through the unread marker; nothing is queued. *(my call, prevents a mail storm
during a back-and-forth without needing a queue.)*

**Never mail the actor:** an operator who sends feedback, or replies on their own thread, is not mailed about
it, and operator mails go to every operator except the one who acted. *(my call)*

Users can't turn feedback emails off in this phase; they are only about feedback they sent.

**In app:** the "Feedback" nav entry shows the unread count from `/api/feedback/unread-count`, fetched on
load and when the window regains focus (TanStack Query `refetchOnWindowFocus`). The operator's "Admin"
entry shows the operator unread count the same way. No websockets or polling loop.

## 11. Abuse protection

- New rate limits in `security/rate-limit.ts`: `feedbackCreate` **10 per hour** per IP, `feedbackMessage`
  **60 per hour** per IP. On top, per user: at most **20 open threads** (status not closed); creating more
  returns `409 too_many_open`. Since 2026-12-23 both rates also count per account, and a thread takes at most **200
  messages** and 200 000 characters of its user (`400 limit`); reading one is limited to 60 a minute per account.
- Length limits: title 200, body 10 000 characters.
- No separate verified-email check: sign-in already requires a verified address
  (`apps/server/src/auth/routes.ts`), and there is no email-change route.

## 12. Website (apps/web)

User:
- **Feedback** in the main navigation, with the unread badge.
- `/feedback` — "My feedback": filters at the top: **Type** (All / Bug / Feature request), **Status**
  (All open / each status), and a **Show closed** switch, off by default. The filters live in the URL query
  string, so reload and Back keep them. When closed feedback is hidden, a line under the list says
  *"3 closed hidden · Show"*. The list shows threads with type, title, status pill,
  last activity and an unread dot. Button **New feedback**. Status uses a new `FeedbackStatusPill`
  that reuses the `.pill` CSS; the existing `StatusPill` is the vault sync indicator and doesn't fit.
- `/feedback/new` — choose *Bug* or *Feature request*, title, message. For a bug, a collapsed
  "Technical details we'll attach" shows the exact context. The plaintext warning (§5) sits above the
  message box.
- `/feedback/:id` — the conversation: messages and status changes in time order, a reply box at the bottom.
  On a closed thread the reply box is replaced by: *"This feedback is closed. Something new or still
  wrong? Send new feedback."* with a link to `/feedback/new`.

Operator (only shown when `isOperator`):
- **Admin** in the navigation, with the operator unread count.
- `/admin/feedback` — inbox: filters (type, status, unread only), each row shows the user's email, type,
  title, status, last activity.
- `/admin/feedback/:id` — the same conversation view, plus a status dropdown and the bug context.

All these pages sit behind the existing `Gate` for the `unlocked` phase, like every other page in the
app. *(my call: keeps one session model.)*

## 13. Extension and phone app (later)

They call the same API through `@vault/api-client` and show the same screens. They pass
`context.client = "extension"` or `"mobile"`. Nothing on the server changes for them.

## 14. Testing

- Server (Vitest with the real test database, like the existing tests): create/list/read/reply, unread
  logic, status changes and events, `404` for someone else's thread, operator-only routes refuse
  non-operators, rate limits and open-thread cap, duplicate links, `409 thread_closed` for user replies on closed threads, user list filters (closed hidden by default,
  unread closed still shown), mails sent (`MemoryMailer`) and throttled, cascade on
  account deletion, the CLI grant/revoke.
- Web (existing component tests): new-feedback form (context preview, warning), thread view, badges,
  operator inbox filters and status change.
- One Playwright flow in `e2e/`: a user sends a bug, the operator replies and sets *Planned*, the user sees
  the unread marker and the reply, and replies back.

## 15. Left to the builder

- Exact component structure and styling in the web app, within the existing look.
- Migration file naming (next is `0012_…`) and drizzle snapshot.
- How the app version is injected into the web build (for example Vite `define` from `package.json`).
