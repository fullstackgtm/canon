import { read as readAutomationVersion } from "./lib/configLedger/automations";
/**
 * Change sets (docs/object-contract.md D5): one review of several changes a person made or asked for, as an envelope
 * over the primitives that already hold them. A personal page version (pageLayers) applies by promotion
 * (workspaceRecipes.runPromotion), a proposed automation version (automationVersions) by the automations approval
 * (automations.approve), and a held MCP call (pendingActions) by its owner's own decision (mcpApprovals.decide). This
 * table never holds a change itself, so rejecting a change set leaves every personal page as it was.
 *
 * Any member makes, edits, sends and discards their own change sets. Approving and rejecting are a person's decision,
 * never an agent's: an admin or manager (recipes.decide or automations.manage) decides, and each item still needs the
 * capability its own path checks. A "view as" preview changes nothing (requireUser).
 */
import { ConvexError, v } from "convex/values";
import { action, internalMutation, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { agentClientOf, getCurrentUser, requireUser, storedAgentName } from "./lib";
import { can } from "./lib/capabilities";
import { CLAIMED, heldFailure } from "./lib/mcpApproval";
import { objectForTarget } from "./lib/pageLayers";
import { methodOf } from "./lib/objects/methods";
import { parseModuleMethod, parseModuleObject } from "../modules/kernel/objects.ts";
import { runPromotion } from "./workspaceRecipes";
import { versionBrief } from "./automations";
import {
  MAX_PROPOSAL_ITEMS, proposalPromoteTarget, proposalSourceContext, settledStatus, type ProposalItem,
} from "./lib/workspaceProposalItems";

const TITLE_MAX = 120;
const SUMMARY_MAX = 1000;
const ITEM_SUMMARY_MAX = 300;
const NOTE_MAX = 500;
const DETAIL_MAX = 500;
const LISTED = 50;
const ARGS_SHOWN = 2000;
const AGENT_REFUSED = "An agent can make a change set, but only a person approves or rejects one, on the Customization page.";
const OPEN = new Set(["draft", "submitted"]);

type Db = Pick<QueryCtx, "db">;
type Proposal = Doc<"workspaceProposals">;

/** An admin or manager who decides change sets: they hold recipes.decide (pages) or automations.manage (rules). */
const isDecider = (user: Doc<"users">) => can(user, "recipes.decide") || can(user, "automations.manage");
const clip = (text: string, max: number) => text.trim().slice(0, max);
const nameOf = async (ctx: Db, id: Id<"users">) => (await ctx.db.get(id))?.name ?? "Someone";
const errorText = (error: unknown) => (error instanceof ConvexError ? String(error.data) : error instanceof Error ? error.message : String(error)).slice(0, DETAIL_MAX);

async function proposalIn(ctx: Db, user: Doc<"users">, id: Id<"workspaceProposals">): Promise<Proposal> {
  const row = await ctx.db.get(id);
  if (!row || row.orgId !== user.orgId) throw new ConvexError("Change set not found");
  return row;
}

/** Who may read a change set: its creator, or a decider of the workspace. */
const mayRead = (user: Doc<"users">, row: Proposal) => row.createdBy === user._id || isDecider(user);

/** A reviewer can see the calls shared with them. An agent stays bound to its own member and client. */
async function heldCallFor(ctx: Db, user: Doc<"users">, agent: string | null, id: Id<"pendingActions">) {
  const call = await ctx.db.get(id);
  if (!call || call.orgId !== user.orgId) return null;
  if (agent && (call.userId !== user._id || call.clientId !== agent)) return null;
  return call;
}

async function editableProposal(ctx: MutationCtx, user: Doc<"users">, id: Id<"workspaceProposals">) {
  const row = await proposalIn(ctx, user, id);
  const agent = await agentClientOf(ctx);
  if (agent) {
    for (const item of row.items) {
      if (item.kind === "mcp_approval" && !await heldCallFor(ctx, user, agent, item.approvalId)) throw new ConvexError("Change set not found");
    }
  }
  return row;
}

/** The risk and cost /mcp names for a held canon_call, from its method's declaration. */
function heldMethod(row: Pick<Doc<"pendingActions">, "tool" | "args">) {
  if (row.tool !== "canon_call") return null;
  const args = (row.args ?? {}) as { object?: unknown; method?: unknown };
  // A module's method names itself: its label is in the module's manifest, which may have changed since.
  if (typeof args.object === "string" && typeof args.method === "string" && parseModuleObject(args.object) && parseModuleMethod(args.method)) return { label: `${args.method} on ${args.object}`, risk: "dangerous" as const };
  const method = typeof args.object === "string" && typeof args.method === "string" ? methodOf(args.object, args.method) : null;
  return method ? { label: method.decl.label, risk: method.decl.risk, ...(method.decl.cost ? { cost: method.decl.cost } : {}) } : null;
}

const itemInput = v.union(
  v.object({ kind: v.literal("page_layer"), layerId: v.id("pageLayers"), promoteTarget: v.optional(proposalPromoteTarget), summary: v.optional(v.string()) }),
  v.object({ kind: v.literal("automation_version"), versionId: v.union(v.id("automationVersions"), v.id("configEntries")), summary: v.optional(v.string()) }),
  v.object({ kind: v.literal("mcp_approval"), approvalId: v.id("pendingActions"), summary: v.optional(v.string()) }),
);

/**
 * Make a change set of changes that already exist in this workspace. A member names only their own: their personal
 * page versions, their automation proposals and their held calls. A decider may also wrap a teammate's page version or
 * proposal. A person can share any of their held calls for review. An agent can share only the calls it made.
 */
export const create = mutation({
  args: {
    title: v.string(), summary: v.optional(v.string()), sourceContext: v.optional(proposalSourceContext),
    status: v.optional(v.union(v.literal("draft"), v.literal("submitted"))), items: v.array(itemInput),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (!args.items.length || args.items.length > MAX_PROPOSAL_ITEMS) throw new ConvexError(`A change set has 1–${MAX_PROPOSAL_ITEMS} items.`);
    const title = clip(args.title, TITLE_MAX);
    if (!title) throw new ConvexError("Give the change set a title.");
    const decider = isDecider(user);
    const agent = await agentClientOf(ctx);
    const seen = new Set<string>();
    const items: ProposalItem[] = [];
    for (const [i, input] of args.items.entries()) {
      const id = String(i + 1);
      const base = { id, selected: true, status: "pending" as const };
      const summaryOr = (fallback: string) => clip(input.summary ?? "", ITEM_SUMMARY_MAX) || fallback;
      if (input.kind === "page_layer") {
        const layer = await ctx.db.get(input.layerId);
        if (!layer || layer.orgId !== user.orgId || (!decider && layer.userId !== user._id)) throw new ConvexError("That personal page isn't yours in this workspace.");
        if (input.promoteTarget?.kind === "role" && !/^[a-z0-9_-]{1,64}$/i.test(input.promoteTarget.roleKey)) throw new ConvexError("Name a role by its key.");
        if (input.promoteTarget?.kind === "team" && (await ctx.db.get(input.promoteTarget.teamId))?.orgId !== user.orgId) throw new ConvexError("That team isn't in this workspace.");
        if (seen.has(input.layerId)) throw new ConvexError("A change set names each change once.");
        seen.add(input.layerId);
        const target = objectForTarget(layer.target);
        items.push({ ...base, kind: "page_layer", layerId: layer._id, target, ...(input.promoteTarget ? { promoteTarget: input.promoteTarget } : {}),
          summary: summaryOr(`${layer.userId === user._id ? "Your" : `${await nameOf(ctx, layer.userId)}'s`} version of ${target}`), risk: "write" });
      } else if (input.kind === "automation_version") {
        const row = await readAutomationVersion(ctx, input.versionId);
        if (!row || row.orgId !== user.orgId || (!decider && row.author.userId !== user._id)) throw new ConvexError("That automation proposal isn't yours in this workspace.");
        if (row.status !== "proposed") throw new ConvexError(`That automation proposal was already ${row.status}.`);
        if (seen.has(input.versionId)) throw new ConvexError("A change set names each change once.");
        seen.add(input.versionId);
        items.push({ ...base, kind: "automation_version", versionId: row._id, summary: summaryOr(`Automation rule: ${row.spec.name}`), risk: "write" });
      } else {
        const row = await heldCallFor(ctx, user, agent, input.approvalId);
        if (!row || row.userId !== user._id) {
          throw new ConvexError("That held call isn't yours in this workspace.");
        }
        if (seen.has(input.approvalId)) throw new ConvexError("A change set names each change once.");
        seen.add(input.approvalId);
        const method = heldMethod(row);
        items.push({ ...base, kind: "mcp_approval", approvalId: row._id, tool: row.tool, ...(row.action ? { action: row.action } : {}),
          summary: summaryOr(method?.label ?? `${row.tool}${row.action ? ` ${row.action}` : ""}`), risk: method?.risk === "write" ? "write" : "dangerous",
          ...(method?.cost ? { cost: method.cost } : {}) });
      }
    }
    const now = Date.now();
    return await ctx.db.insert("workspaceProposals", {
      orgId: user.orgId, createdBy: user._id, title, summary: clip(args.summary ?? "", SUMMARY_MAX),
      ...(args.sourceContext ? { sourceContext: args.sourceContext } : {}), status: args.status ?? "submitted", items, createdAt: now, updatedAt: now,
    });
  },
});

/**
 * Choose whether one item applies. Its creator edits a draft or a sent change set; a decider may narrow a sent one
 * before approving it. Only an item nothing has happened to yet changes.
 */
export const toggleItem = mutation({
  args: { id: v.id("workspaceProposals"), itemId: v.string(), selected: v.boolean() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const row = await editableProposal(ctx, user, args.id);
    const creator = row.createdBy === user._id;
    const decider = isDecider(user) && !(await agentClientOf(ctx)) && row.status === "submitted";
    if (!OPEN.has(row.status) || (!creator && !decider)) throw new ConvexError("This change set can't be edited now.");
    const item = row.items.find((i) => i.id === args.itemId);
    if (!item || item.status !== "pending") throw new ConvexError("That item can't change now.");
    await ctx.db.patch(row._id, { items: row.items.map((i) => (i.id === args.itemId ? { ...i, selected: args.selected } : i)), updatedAt: Date.now() });
    return null;
  },
});

/** Send a draft to the workspace's admins and managers. */
export const submit = mutation({
  args: { id: v.id("workspaceProposals") },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const row = await editableProposal(ctx, user, args.id);
    if (row.createdBy !== user._id || row.status !== "draft") throw new ConvexError("Only its creator sends a draft change set.");
    if (!row.items.some((i) => i.selected)) throw new ConvexError("Select at least one change to send.");
    await ctx.db.patch(row._id, { status: "submitted", updatedAt: Date.now() });
    return null;
  },
});

/** Drop a change set its creator no longer wants reviewed. The changes it names stay as they are. */
export const discard = mutation({
  args: { id: v.id("workspaceProposals") },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const row = await editableProposal(ctx, user, args.id);
    if (row.createdBy !== user._id || !OPEN.has(row.status)) throw new ConvexError("Only its creator discards an open change set.");
    await ctx.db.patch(row._id, { status: "discarded", updatedAt: Date.now() });
    return null;
  },
});

/** The caller's own change sets, and for a decider every change set in the workspace; discarded ones are left out. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const rows = new Map<Id<"workspaceProposals">, Proposal>();
    for (const row of await ctx.db.query("workspaceProposals").withIndex("by_orgId_and_createdBy", (q) => q.eq("orgId", user.orgId).eq("createdBy", user._id)).order("desc").take(LISTED)) {
      if (row.status !== "discarded") rows.set(row._id, row);
    }
    if (isDecider(user)) {
      for (const status of ["submitted", "partially_applied", "approved", "rejected", "draft"] as const) {
        for (const row of await ctx.db.query("workspaceProposals").withIndex("by_orgId_and_status", (q) => q.eq("orgId", user.orgId).eq("status", status)).order("desc").take(LISTED)) rows.set(row._id, row);
      }
    }
    const sorted = [...rows.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, LISTED);
    return await Promise.all(sorted.map(async (row) => ({
      _id: row._id, title: row.title, summary: row.summary,
      status: row.status !== "approved" ? row.status : shownStatus(row.status, await Promise.all(row.items.map(async (item) =>
        item.kind === "mcp_approval" ? { ...item, ...callOutcome(item, await ctx.db.get(item.approvalId), user) } : item))), createdBy: row.createdBy, creatorName: await nameOf(ctx, row.createdBy),
      isOwn: row.createdBy === user._id, itemCount: row.items.length, selectedCount: row.items.filter((i) => i.selected).length,
      kinds: [...new Set(row.items.map((i) => i.kind))], createdAt: row.createdAt, updatedAt: row.updatedAt,
    })));
  },
});

/**
 * What became of a held call this change set approved: approving it is not yet running it, and it can fail when it runs
 * (src/app/api/approvals/run). Why it failed is for the member whose call it is.
 */
function callOutcome(item: ProposalItem, row: Doc<"pendingActions"> | null, viewer: Doc<"users">): Pick<ProposalItem, "status" | "detail"> {
  if (item.kind !== "mcp_approval" || item.status !== "applied" || !row) return { status: item.status, detail: item.detail };
  const own = row.userId === viewer._id;
  if (row.status === "executed") {
    if (row.result === CLAIMED) return { status: "pending", detail: "It started, and Canon has no result yet. If that stays so, ask the agent what came of it before anyone sends it again." };
    const failure = heldFailure(row.result);
    return failure === null ? { status: "applied", detail: undefined } : { status: "failed", detail: own ? `It did not work. ${failure}`.slice(0, DETAIL_MAX) : "It did not work." };
  }
  if (row.status === "denied") return { status: "failed", detail: "The approval was taken back. Nothing ran." };
  if (row.status === "expired" || row.expiresAt <= Date.now()) return { status: "failed", detail: "It expired before it ran." };
  return { status: "pending", detail: "Approved, not run yet. Run it under Settings, Approvals." };
}
/** A settled change set whose approved calls did not all run is only partly applied. */
const shownStatus = (status: Proposal["status"], items: readonly Pick<ProposalItem, "selected" | "status">[]) =>
  status === "approved" && items.some((i) => i.selected && i.status !== "applied") ? "partially_applied" as const : status;

/** Each item as it stands now, read from the change it wraps. */
async function hydrate(ctx: QueryCtx, viewer: Doc<"users">, agent: string | null, item: ProposalItem) {
  if (item.kind === "page_layer") {
    const layer = await ctx.db.get(item.layerId);
    const team = item.promoteTarget?.kind === "team" ? await ctx.db.get(item.promoteTarget.teamId) : null;
    const teamName = team?.orgId === viewer.orgId ? team.name : null;
    const live = layer && layer.orgId === viewer.orgId
      ? { exists: true as const, target: objectForTarget(layer.target), ownerName: await nameOf(ctx, layer.userId), revision: layer.revision, updatedAt: layer.updatedAt }
      : { exists: false as const };
    return { ...item, teamName, live };
  }
  if (item.kind === "automation_version") {
    const row = await readAutomationVersion(ctx, item.versionId);
    return { ...item, live: row && row.orgId === viewer.orgId ? { exists: true as const, ...(await versionBrief(ctx, row)) } : { exists: false as const } };
  }
  const row = await heldCallFor(ctx, viewer, agent, item.approvalId);
  if (!row && agent) return null;
  if (!row) return { ...item, live: { exists: false as const } };
  const expired = row.expiresAt <= Date.now() && (row.status === "pending" || row.status === "approved");
  const args = JSON.stringify(row.args ?? {}, null, 2);
  return {
    ...item, ...callOutcome(item, row, viewer),
    live: {
      exists: true as const, status: expired ? "expired" : row.status, tool: row.tool, action: row.action ?? null, ownerName: await nameOf(ctx, row.userId),
      agentName: await storedAgentName(ctx, row.orgId, row.userId, row.clientId),
      mayDecide: row.userId === viewer._id, method: heldMethod(row), args: args.length > ARGS_SHOWN ? `${args.slice(0, ARGS_SHOWN)}\n…` : args,
    },
  };
}

/** One change set with its items read live, for its creator or a decider. Null when it isn't theirs to read. */
export const get = query({
  args: { id: v.id("workspaceProposals") },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const row = await ctx.db.get(args.id);
    if (!row || row.orgId !== user.orgId || !mayRead(user, row)) return null;
    const agent = await agentClientOf(ctx);
    const creator = row.createdBy === user._id;
    const decider = isDecider(user) && !agent;
    const items = await Promise.all(row.items.map((item) => hydrate(ctx, user, agent, item)));
    return {
      ...row, status: shownStatus(row.status, items.filter(item => item !== null)), creatorName: await nameOf(ctx, row.createdBy), decidedByName: row.decidedBy ? await nameOf(ctx, row.decidedBy) : null,
      items: items.filter(item => item !== null),
      viewer: {
        isCreator: creator, mayDecide: decider && OPEN.has(row.status),
        mayEdit: !items.includes(null) && OPEN.has(row.status) && (creator || (decider && row.status === "submitted")),
        mayApproveOwn: !agent && creator && OPEN.has(row.status) && row.items.every((i) => !i.selected || i.status !== "pending" || i.kind === "mcp_approval"),
      },
    };
  },
});

/**
 * The start of an approval, in one transaction: a person (never an agent, never in a preview) who may decide this
 * change set, and the items it will apply. A decider approves anything; a member approves only their own change set
 * of their own held calls, which is what mcpApprovals.decide would let them do one at a time.
 */
export const beginApproval = internalMutation({
  args: { id: v.id("workspaceProposals") },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError(AGENT_REFUSED);
    const row = await proposalIn(ctx, user, args.id);
    if (!OPEN.has(row.status)) throw new ConvexError(`This change set was already ${row.status.replace("_", " ")}.`);
    const chosen = row.items.filter((i) => i.selected && i.status === "pending");
    if (!chosen.length) throw new ConvexError("Select at least one change to apply.");
    const ownCalls = row.createdBy === user._id && chosen.every((i) => i.kind === "mcp_approval");
    if (!isDecider(user) && !ownCalls) throw new ConvexError("Only an admin or manager approves a change set.");
    return { items: chosen, mayPromote: can(user, "recipes.decide"), mayAutomate: can(user, "automations.manage") };
  },
});

/** One item's outcome. An item something already settled (a second approval racing this one) keeps what it has. */
export const recordItem = internalMutation({
  args: { id: v.id("workspaceProposals"), itemId: v.string(), status: v.union(v.literal("applied"), v.literal("failed")), detail: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const row = await proposalIn(ctx, user, args.id);
    const items = row.items.map((i) => (i.id === args.itemId && i.status === "pending"
      ? { ...i, status: args.status, ...(args.detail ? { detail: args.detail.slice(0, DETAIL_MAX) } : {}) } : i));
    await ctx.db.patch(row._id, { items, updatedAt: Date.now() });
    return null;
  },
});

/** Settle the change set once its items ran, and record who decided it. */
export const finishApproval = internalMutation({
  args: { id: v.id("workspaceProposals") },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const row = await proposalIn(ctx, user, args.id);
    const status = settledStatus(row.items);
    const now = Date.now();
    const items = status === "submitted" ? row.items : row.items.map((i) => (!i.selected && i.status === "pending" ? { ...i, status: "skipped" as const } : i));
    await ctx.db.patch(row._id, { items, status: OPEN.has(row.status) ? status : row.status, decidedBy: user._id, decidedAt: now, updatedAt: now });
    const count = (s: string) => items.filter((i) => i.status === s).length;
    await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: "workspace_proposal.approve",
      status: status === "submitted" ? "failed" : "applied", details: { proposalId: row._id, title: row.title, applied: count("applied"), failed: count("failed"), skipped: count("skipped") }, createdAt: now });
    return { status, items };
  },
});

/** Apply one item through the path that owns its change, as the approving person. */
async function applyItem(ctx: ActionCtx, item: ProposalItem, may: { mayPromote: boolean; mayAutomate: boolean }): Promise<{ status: "applied" | "failed"; detail: string }> {
  if (item.kind === "page_layer") {
    if (!may.mayPromote) return { status: "failed", detail: "Only an admin or manager promotes a page." };
    const result = await runPromotion(ctx, { layerId: item.layerId, ...(item.promoteTarget ? { target: item.promoteTarget } : {}) });
    if (result.conflict) return { status: "failed", detail: "The workspace page changed since this version was saved. Open it from Teammates' changes to merge it." };
    if (result.blocked) return { status: "failed", detail: "The page's checks fail. Open it from Teammates' changes to review them." };
    return { status: "applied", detail: item.promoteTarget?.kind === "role" ? `Promoted for the ${item.promoteTarget.roleKey} role.` : item.promoteTarget?.kind === "team" ? "Promoted for the team." : "Promoted for everyone." };
  }
  if (item.kind === "automation_version") {
    if (!may.mayAutomate) return { status: "failed", detail: "Only an admin approves an automation rule." };
    await ctx.runMutation(api.automations.approve, { versionId: item.versionId });
    return { status: "applied", detail: "Rule approved; it acts as you from now on." };
  }
  await ctx.runMutation(api.mcpApprovals.decide, { id: item.approvalId, approve: true });
  return { status: "applied", detail: "Approved." };
}

/**
 * Approve a change set: apply each selected item in order through its own path, record what became of each, and settle
 * it. Unselected items are skipped once something applied. Each item's own path checks again who may apply it, so an
 * item the approver may not apply fails with the reason and the rest still run.
 */
export const approve = action({
  args: { id: v.id("workspaceProposals") },
  handler: async (ctx, args): Promise<{ status: "approved" | "partially_applied" | "submitted"; items: ProposalItem[] }> => {
    const plan: { items: ProposalItem[]; mayPromote: boolean; mayAutomate: boolean } = await ctx.runMutation(internal.workspaceProposals.beginApproval, args);
    for (const item of plan.items) {
      let outcome: { status: "applied" | "failed"; detail: string };
      try {
        outcome = await applyItem(ctx, item, plan);
      } catch (error) {
        outcome = { status: "failed", detail: errorText(error) };
      }
      await ctx.runMutation(internal.workspaceProposals.recordItem, { id: args.id, itemId: item.id, ...outcome });
    }
    return await ctx.runMutation(internal.workspaceProposals.finishApproval, args);
  },
});

/** Reject a change set, with an optional note to its creator. The changes it names stay as they are: a personal page stays its owner's. */
export const reject = mutation({
  args: { id: v.id("workspaceProposals"), note: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError(AGENT_REFUSED);
    if (!isDecider(user)) throw new ConvexError("Only an admin or manager rejects a change set.");
    const row = await proposalIn(ctx, user, args.id);
    if (!OPEN.has(row.status)) throw new ConvexError(`This change set was already ${row.status.replace("_", " ")}.`);
    const now = Date.now();
    const note = clip(args.note ?? "", NOTE_MAX);
    await ctx.db.patch(row._id, { status: "rejected", decidedBy: user._id, decidedAt: now, updatedAt: now, ...(note ? { decisionNote: note } : {}) });
    await ctx.db.insert("operationAuditLog", { orgId: user.orgId, userId: user._id, verb: "do", operation: "workspace_proposal.reject",
      status: "rejected", details: { proposalId: row._id, title: row.title, ...(note ? { note } : {}) }, createdAt: now });
    return null;
  },
});

