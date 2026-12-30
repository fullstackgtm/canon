import { ConvexError, v } from "convex/values";
import { internalMutation, query, mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { agentClientOf, currentPairing, requireCap, requireUser, storedAgentName } from "./lib";
import { makeFunctionReference } from "convex/server";
import { PAIRED_CLIENT_PREFIX, pairingIsLive } from "./lib/agents/attribution";
import { rehearsalOf, rehearsed, REHEARSED_MUTATIONS } from "./lib/rehearsal";
import { type ApprovalMode, approvalMode, CLAIMED, retireOverrides, workspaceMode } from "./lib/mcpApproval";

const mode = v.union(v.literal("automatic"), v.literal("agent"), v.literal("elicitation"), v.literal("browser"));
const idArgs = { id: v.id("pendingActions") };
export async function policyFor(ctx: QueryCtx, orgId: Id<"organizations">) {
  return ctx.db.query("mcpApprovalPolicy").withIndex("by_orgId", q => q.eq("orgId", orgId)).unique();
}
async function own(ctx: QueryCtx | MutationCtx, id: Id<"pendingActions">) {
  const user = await requireUser(ctx);
  const row = await ctx.db.get(id);
  if (!row || row.orgId !== user.orgId || row.userId !== user._id) throw new ConvexError("Approval not found for this user and workspace.");
  return row;
}
export const policy = query({ args: {}, handler: async ctx => {
  const user = await requireUser(ctx);
  const saved = await policyFor(ctx, user.orgId);
  return {
    mode: saved?.mode ?? "browser" as const,
    overrides: saved?.overrides ?? {},
    archive: workspaceMode(saved, "canon_delete_record"),
    merge: workspaceMode(saved, "canon_call", "account_merge"),
  };
} });
export const savePolicy = mutation({ args: { mode, overrides: v.record(v.string(), mode) }, handler: async (ctx, args) => {
  const user = await requireCap(ctx, "permissions.manage");
  if (user.role !== "admin" || await agentClientOf(ctx)) throw new ConvexError("Only a signed-in admin changes MCP approval policy.");
  if (Object.keys(args.overrides).length > 200 || Object.keys(args.overrides).some(k => !/^canon_[a-z_]+(?:\.[a-z_]+)?$/.test(k))) throw new ConvexError("Use up to 200 tool or tool.action overrides.");
  // A setting named after a retired tool is saved under the methods that replaced it, as retireApprovalKeys moves it.
  const saved = { mode: args.mode, overrides: retireOverrides(args).overrides };
  const before = await policyFor(ctx, user.orgId);
  if (before) await ctx.db.patch(before._id, saved);
  else await ctx.db.insert("mcpApprovalPolicy", { orgId: user.orgId, ...saved });
} });
const retireTotals = v.object({ policies: v.number(), changed: v.number(), keysMoved: v.number(), keysWritten: v.number() });
/**
 * M6: move every workspace's approval settings named after a retired MCP tool to the keys of the methods that replaced
 * it (lib/mcpApproval.ts retireOverrides), so no call is held less or more than before. Idempotent: a policy with no
 * retired key is left as it is, so a run cut short resumes from its cursor or starts over. Reschedules itself and logs
 * `retireApprovalKeys done {…}` with its counts. Run once after the deploy that carries it; until it runs, workspaceMode
 * still reads the old keys, so holds are the same either way.
 */
export const retireApprovalKeys = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())), batchSize: v.optional(v.number()), totals: v.optional(retireTotals) },
  returns: v.object({ policies: v.number(), changed: v.number(), keysMoved: v.number(), keysWritten: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const totals = { ...(args.totals ?? { policies: 0, changed: 0, keysMoved: 0, keysWritten: 0 }) };
    const batchSize = Math.max(1, Math.min(args.batchSize ?? 100, 500));
    const page = await ctx.db.query("mcpApprovalPolicy").paginate({ cursor: args.cursor ?? null, numItems: batchSize });
    for (const policy of page.page) {
      totals.policies++;
      const { overrides, moved, written } = retireOverrides(policy);
      if (!moved) continue;
      await ctx.db.patch(policy._id, { overrides });
      totals.changed++;
      totals.keysMoved += moved;
      totals.keysWritten += written;
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.mcpApprovals.retireApprovalKeys, { cursor: page.continueCursor, batchSize, totals });
    else console.log(`retireApprovalKeys done ${JSON.stringify(totals)}`);
    return { ...totals, done: page.isDone };
  },
});
export async function agentPolicy(ctx: QueryCtx, user: Doc<"users">) {
  const [policy, token] = await Promise.all([policyFor(ctx, user.orgId), currentPairing(ctx)]);
  const mode: ApprovalMode = token?.approvals === undefined ? policy?.mode ?? "browser"
    : token.approvals === "automatic" && user.isActive && user.role === "admin" ? "automatic" : "browser";
  return { mode, overrides: policy?.overrides ?? {} };
}

async function modeFor(ctx: QueryCtx, user: Doc<"users">, tool: string, action?: string, requested?: ApprovalMode) {
  return approvalMode(workspaceMode(await agentPolicy(ctx, user), tool, action), requested);
}

export const hold = mutation({ args: { tool: v.string(), action: v.optional(v.string()), args: v.any(), argsHash: v.string(), requested: v.optional(mode), continuationHash: v.optional(v.string()), canElicit: v.optional(v.boolean()) }, handler: async (ctx, args) => {
  const user = await requireUser(ctx);
  const clientId = await agentClientOf(ctx);
  if (!clientId) return null;
  let effective = await modeFor(ctx, user, args.tool, args.action, args.requested);
  if (effective === "elicitation" && (!args.canElicit || !args.continuationHash)) effective = "browser";
  if (effective === "automatic") return null;
  if (JSON.stringify(args.args).length > 100000) throw new ConvexError("Approval arguments exceed 100 KB.");
  const now = Date.now();
  const id = await ctx.db.insert("pendingActions", { orgId: user.orgId, userId: user._id, clientId,
    tool: args.tool, ...(args.action ? { action: args.action } : {}), args: args.args, argsHash: args.argsHash,
    ...(effective === "elicitation" ? { continuationHash: args.continuationHash } : {}),
    mode: effective, status: "pending", createdAt: now, expiresAt: now + (effective === "agent" ? 600000 : 86400000) });
  if (effective === "browser") await ctx.scheduler.runAfter(0, internal.approvalNotices.refresh, { id, held: true });
  return id;
} });
const rehearsalArgs = { fn: v.string(), args: v.any() };
/** Run a mutation and always throw after it, so nothing it wrote or scheduled is kept; its answer is in the error (lib/rehearsal.ts). */
export const rollBack = internalMutation({ args: rehearsalArgs, returns: v.any(), handler: async (ctx, { fn, args }): Promise<unknown> => {
  throw rehearsed(await ctx.runMutation(makeFunctionReference<"mutation", Record<string, unknown>, unknown>(fn), args));
} });
/** What a dangerous tool's mutation would answer this agent, or its refusal. Nothing is kept. */
export const rehearse = mutation({ args: rehearsalArgs, returns: v.any(), handler: async (ctx, call): Promise<unknown> => {
  await requireUser(ctx);
  if (!await agentClientOf(ctx) || !REHEARSED_MUTATIONS.has(call.fn)) throw new ConvexError("This call can't be rehearsed.");
  try {
    return await ctx.runMutation(internal.mcpApprovals.rollBack, call);
  } catch (error) {
    const done = rehearsalOf(error);
    if (done) return done.answer;
    // Production hides what a nested call says about its arguments, unless it is a ConvexError.
    if (!(error instanceof ConvexError) && error instanceof Error && /Validat(or|ion)/.test(error.message)) throw new ConvexError({ badArguments: error.message });
    throw error;
  }
} });
/** The workspace's approval mode for a dangerous change an agent makes; a person's own session is never held. */
export const restMode = query({ args: { tool: v.string(), action: v.optional(v.string()) }, handler: async (ctx, { tool, action }) => {
  if (!await ctx.auth.getUserIdentity() || !await agentClientOf(ctx)) return "automatic" as const;
  const user = await requireUser(ctx);
  return modeFor(ctx, user, tool, action);
} });
async function visibleApproval(ctx: QueryCtx, { continuationHash: _proof, ...row }: Doc<"pendingActions">) {
  return { ...row, agentName: await storedAgentName(ctx, row.orgId, row.userId, row.clientId) };
}
export const get = query({ args: idArgs, handler: async (ctx, { id }) => {
  const row = await own(ctx, id);
  const clientId = await agentClientOf(ctx);
  if (clientId && row.clientId !== clientId) throw new ConvexError("Approval not found for this user and workspace.");
  return { ...await visibleApproval(ctx, row), status: row.expiresAt <= Date.now() && ["pending", "approved"].includes(row.status) ? "expired" : row.status };
} });
export const list = query({ args: { browserOnly: v.optional(v.boolean()) }, handler: async (ctx, { browserOnly }) => {
  const user = await requireUser(ctx);
  const modes = browserOnly ? ["browser"] as const : ["agent", "elicitation", "browser"] as const;
  const clientId = await agentClientOf(ctx);
  const now = Date.now();
  const rows = await Promise.all(modes.flatMap(mode => (["pending", "approved"] as const).map(status => {
    const calls = ctx.db.query("pendingActions");
    const visible = clientId
      ? calls.withIndex("by_member_client_mode_status_expiry", q => q.eq("userId", user._id).eq("orgId", user.orgId).eq("clientId", clientId).eq("mode", mode).eq("status", status).gt("expiresAt", now))
      : calls.withIndex("by_userId_and_orgId_and_mode_and_status_and_expiresAt", q => q.eq("userId", user._id).eq("orgId", user.orgId).eq("mode", mode).eq("status", status).gt("expiresAt", now));
    return visible.take(100);
  })));
  const visible = rows.flat().sort((a, b) => b.createdAt - a.createdAt);
  return Promise.all(visible.map(row => visibleApproval(ctx, row)));
} });
export const decide = mutation({ args: { ...idArgs, approve: v.boolean() }, handler: async (ctx, { id, approve }) => {
  const row = await own(ctx, id);
  if (await agentClientOf(ctx)) throw new ConvexError("Approve or deny from a human dashboard session.");
  if (row.mode !== "browser" || (row.status !== "pending" && (approve || row.status !== "approved")) || row.expiresAt <= Date.now()) throw new ConvexError("This action is no longer awaiting approval.");
  await ctx.db.patch(id, { status: approve ? "approved" : "denied", decidedBy: row.userId, decidedAt: Date.now(), decisionSource: "browser" });
  await ctx.scheduler.runAfter(0, internal.approvalNotices.refresh, { id, held: false });
} });
/** The connection that asked for the person's own call, for Canon to run it as once they approve (src/app/api/approvals/run). */
export const connectionOf = query({ args: idArgs, handler: async (ctx, { id }) => {
  const row = await own(ctx, id);
  if (await agentClientOf(ctx)) throw new ConvexError("Approve or deny from a human dashboard session.");
  const [user, org] = await Promise.all([ctx.db.get(row.userId), ctx.db.get(row.orgId)]);
  if (!user || !org) throw new ConvexError("Approval not found for this user and workspace.");
  const paired = row.clientId.startsWith(PAIRED_CLIENT_PREFIX) ? row.clientId.slice(PAIRED_CLIENT_PREFIX.length) : null;
  if (paired !== null) {
    // Said here in words: the call itself would only answer that nobody is signed in.
    const tokenId = ctx.db.normalizeId("cliTokens", paired), token = tokenId && await ctx.db.get(tokenId);
    if (!token || !pairingIsLive(token)) throw new ConvexError("This agent is no longer connected to Canon, so its request can't run. Deny it, connect the agent again and ask it for a new one.");
    if (token.access === "readOnly") throw new ConvexError("This agent may only read now, so its request can't run. Deny it, or let the agent make changes again.");
  }
  return { status: row.status, clerkUserId: user.clerkUserId, clerkOrgId: org.clerkOrgId ?? null, clientId: row.clientId,
    ...(paired !== null ? { cliTokenId: paired } : {}) };
} });
export const claim = mutation({ args: { ...idArgs, requested: v.optional(mode), continuationHash: v.optional(v.string()), approve: v.optional(v.boolean()) }, handler: async (ctx, { id, requested, continuationHash, approve }) => {
  const row = await own(ctx, id);
  if (await agentClientOf(ctx) !== row.clientId) throw new ConvexError("Confirm through the original MCP client.");
  // First: every answer below tells the caller to submit a new call, which would repeat one that ran.
  if (row.status === "denied") throw new ConvexError("A person denied this call. Nothing ran.");
  if (row.status === "executed") throw new ConvexError("This approval was already used, so nothing more will run. Check the record before you ask again.");
  if (row.status === "expired" || row.expiresAt <= Date.now()) throw new ConvexError("Approval expired; submit a new call.");
  const effective = await modeFor(ctx, await requireUser(ctx), row.tool, row.action, approvalMode(row.mode, requested));
  if (row.mode === "elicitation") {
    if (!continuationHash || continuationHash !== row.continuationHash || typeof approve !== "boolean" || row.status !== "pending") throw new ConvexError("Invalid approval continuation.");
    if (effective === "browser") throw new ConvexError("Browser approval is now required; submit a new call.");
    await ctx.db.patch(id, { status: approve ? "approved" : "denied", decidedBy: row.userId, decidedAt: Date.now(), decisionSource: "elicitation" });
    if (!approve) return null;
  } else if (effective === "elicitation") throw new ConvexError("Human confirmation is now required; submit a new call.");
  if (effective === "browser" && row.status !== "approved") {
    throw new ConvexError(row.mode === "browser" ? "This call is still waiting for a person to approve it in Canon. Nothing has run." : "A person must now approve this in Canon. Nothing has run. Submit a new call.");
  }
  // Consume before the external side effect. A crash may leave an unknown result, but cannot replay a destructive call.
  await ctx.db.patch(id, { status: "executed", result: CLAIMED });
  return row;
} });
export const finish = mutation({ args: { ...idArgs, result: v.string() }, handler: async (ctx, { id, result }) => {
  const row = await own(ctx, id);
  if (await agentClientOf(ctx) !== row.clientId || row.status !== "executed") throw new ConvexError("Action is not executing.");
  await ctx.db.patch(id, { result: result.slice(0, 16000) });
} });
