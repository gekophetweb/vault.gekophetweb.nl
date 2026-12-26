import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import * as S from "@vault/api-client";
import { verifyTeamChange } from "@vault/core";
import type { AppDeps } from "../app.js";
import type { AuthEnv } from "../auth/middleware.js";
import { userKeys, users } from "../db/schema.js";
import { fail } from "../http.js";
import { inWriteTurn } from "../security/sync-gate.js";

/**
 * Checks the signature on a request that changes a team for everybody, before anything is written. The server can't tell
 * junk from ciphertext, so someone with only an admin's session (a stolen token, a script in the page for a moment) could
 * replace the team's key and every item with it for good, or leave a member list nobody can open. The account's signing
 * key is what they don't have (security review 2026-12-25, eighth round).
 *
 * The first valid signature marks the account; from then on a request without one is refused. Before that it is taken as
 * it always was, for the apps from before this. `always`: an unsigned one is never taken. Answers whether it was signed.
 * Not for inside a turn for writes: marking the account takes one, as it waits for the user's row (ninth round).
 */
export async function teamSignature(deps: AppDeps, c: Context<AuthEnv>, always = false): Promise<boolean | Response> {
  const userId = c.get("userId");
  const [me] = await deps.db.orm
    .select({ signs: users.signsTeamChanges, key: userKeys.signPublicKey })
    .from(users)
    .leftJoin(userKeys, eq(userKeys.userId, users.id))
    .where(eq(users.id, userId));
  const signature = c.req.header(S.TEAM_SIGNATURE_HEADER);
  if (signature === undefined) {
    if (!always && !me?.signs) return false;
    return fail(c, 426, "upgrade_required", "Update the app to change this team. If it is up to date, lock and unlock it and try again.");
  }
  // Read again by the handler or before it: the text is kept, so this is exactly what is parsed.
  const change = {
    userId,
    method: c.req.method,
    path: new URL(c.req.url).pathname,
    accessToken: (c.req.header("authorization") ?? "").replace(/^Bearer /, ""),
    body: await c.req.text(),
  };
  if (!me?.key || !(await verifyTeamChange(me.key, change, signature))) {
    return fail(c, 403, "signature_invalid", "This change isn't signed with your account's key. Lock and unlock the app, and try again.");
  }
  if (me.signs) return true;
  const marked = await inWriteTurn(deps.syncGate!, c, () =>
    deps.db.orm.update(users).set({ signsTeamChanges: true }).where(and(eq(users.id, userId), eq(users.signsTeamChanges, false))),
  );
  return marked instanceof Response ? marked : true;
}
