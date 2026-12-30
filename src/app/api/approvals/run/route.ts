import { ConvexHttpClient } from "convex/browser";
import { z } from "zod";
import { api } from "../../../../../convex/_generated/api.js";
import { CLAIMED, heldFailure } from "../../../../../convex/lib/mcpApproval.ts";
import type { Id } from "../../../../../convex/_generated/dataModel.js";
import type { ApprovalRun } from "../../../../lib/run-approval.ts";
import { serviceJwtConfig, signServiceJwt } from "../../../../lib/canonServiceJwt.ts";
import { explainConvexError } from "../../../../lib/convexErrorText.ts";
import { isAllowedOrigin, isJsonContentType } from "../../../../lib/httpOrigin.ts";
import { readBoundedJson } from "../../../../lib/readBoundedJson.ts";
import { serverSession } from "../../../../lib/serverSession.ts";
import { approvals, executeCall } from "../../../mcp/_execute.ts";
import { apiLimiter, limitsFrom } from "../../v1/_rateLimit.ts";

export const dynamic = "force-dynamic";

const body = z.object({ id: z.string().regex(/^[a-z0-9]{16,64}$/i) }).strict();

/**
 * Approve one of the person's held calls and run it, so nobody has to go back and tell the agent (docs/remote-mcp.md,
 * "Dangerous-call approvals"). The decision is theirs, in their own session. The call then runs as the agent's own
 * confirm would: signed as the connection that asked, claimed once, with the stored arguments and that connection's
 * access, which Convex checks again. An agent's token can't reach this: Convex refuses `decide` and `connectionOf` to one.
 */
export async function POST(request: Request): Promise<Response> {
  if (!isJsonContentType(request) || !isAllowedOrigin(request)) return Response.json({ error: "Approve from Canon." }, { status: 403 });
  const session = await serverSession();
  if (!session) return Response.json({ error: "Sign in first." }, { status: 401 });
  const raw = await readBoundedJson(request, 1024);
  if (raw instanceof Response) return raw;
  const parsed = body.safeParse(raw);
  if (!parsed.success) return Response.json({ error: "Reload the page and try again." }, { status: 400 });
  const id = parsed.data.id as Id<"pendingActions">;
  const reply = (run: ApprovalRun) => Response.json(run);

  const person = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!, { logger: false });
  if (session.token) person.setAuth(session.token);
  try {
    const { status, ...connection } = await person.query(api.mcpApprovals.connectionOf, { id });
    const jwt = serviceJwtConfig();
    if (!jwt) throw new Error("This Canon has no agent key, so it can't run agents' calls.");
    // Before anything is decided: the person's own budget, which their agents' calls spend too, and one for runs of this connection's calls.
    const { token, workspace } = limitsFrom(process.env);
    const budget = apiLimiter.admit([
      { key: `approve:${connection.clerkUserId}:${connection.clientId}:write`, limit: token.write },
      { key: `user:${connection.clerkUserId}:write`, limit: workspace.write },
    ], Date.now());
    if (!budget.allowed) return reply({ status: "waiting", message: `Too many changes at once. Try again in ${budget.resetSeconds} s.` });
    if (status === "pending") await person.mutation(api.mcpApprovals.decide, { id, approve: true }).catch(async (error: unknown) => {
      // Approved in another tab a moment ago: go on, and answer with what that run saved.
      const now = await person.query(api.mcpApprovals.get, { id });
      if (now?.status !== "approved" && now?.status !== "executed") throw error;
    });
    const agent = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!, { logger: false });
    agent.setAuth(signServiceJwt(jwt, connection));
    const done = await executeCall(agent, approvals, { action: "confirm", args: { id } }, { request });
    return reply("refused" in done && done.refused !== null ? { status: "failed", message: done.refused } : { status: "ran" });
  } catch (error) {
    const why = explainConvexError(error), message = why.message.slice(0, 500);
    // The stored call says whether it was spent. The session's token may have run out while a long call ran.
    const now = await serverSession().catch(() => null);
    if (now?.token) person.setAuth(now.token);
    const row = await person.query(api.mcpApprovals.get, { id }).catch(() => null);
    if (!row) return reply({ status: "unknown", message });
    if (row.status === "pending" || row.status === "approved") return reply({ status: "waiting", message });
    if (row.result === CLAIMED) return reply({ status: "unknown", message: "It started, and its result is not in yet." });
    // It never ran, or an earlier run of it failed: what was saved then says why.
    if (row.result?.startsWith("Not run: ") || /^This approval was already used/.test(message)) return reply({ status: "failed", message: heldFailure(row.result)?.slice(0, 500) ?? message });
    // Canon's own refusal says what happened. Anything else broke part way, maybe after it changed something.
    return reply(why.kind === "internal" ? { status: "unknown", message: "It started, then stopped with an error, so it may have changed something." } : { status: "failed", message });
  }
}
