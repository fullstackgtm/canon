/**
 * A suggested ICP for a workspace that has none. Opening the ICPs or Audiences
 * page asks for one (request); it is derived in the background from the
 * workspace's domain (icpActions.deriveSuggestion), or on a press where a
 * person has only a Claude plan (icpActions.suggestWithClaude), and becomes an ICP only
 * when an admin or manager accepts it. Failures stay visible on the row; there
 * is no template fallback (docs: no heuristic ICP).
 */
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, memberInOrg, requireUser } from "./lib";
import { needsChatgpt } from "./chatgptAuth";
import { can, refusal } from "./lib/capabilities";
import { readIcps } from "./lib/icpsInterface";
import { interfaceOwner } from "./lib/modules/interfaceOwnership";
import { companyDomain, resolveWorkspaceDomain } from "./lib/workspaceDomain";
import { reserveDaily, ICP_DERIVATIONS_PER_DAY } from "./lib/spendLimits";
import { insertIcp } from "./icps";
import { icpSpecValidator } from "../modules/kernel/icpSpec";

import { STALE_RUNNING_MS } from "./lib/icpSuggestionLimits";

const mayEdit = (who: { role: string; capabilities?: readonly string[] }) => can(who, "strategy.edit");

async function latest(ctx: QueryCtx, orgId: Id<"organizations">) {
  return ctx.db.query("icpSuggestions").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).order("desc").first();
}

async function domainFor(ctx: QueryCtx, user: Doc<"users">) {
  const org = await ctx.db.get(user.orgId);
  if (!org) return null;
  const session = org.domain ? null : await ctx.db
    .query("researchSessions").withIndex("by_claimedByOrgId", (q) => q.eq("claimedByOrgId", user.orgId)).order("desc").first();
  return resolveWorkspaceDomain({ stored: org, researchDomain: session?.domain, email: user.email });
}

/** The workspace's name and website, for an email drafted in a member's name (emailDraftActions.ts). */
export const sellerOf = internalQuery({
  args: { userId: v.id("users"), orgId: v.id("organizations") },
  handler: async (ctx, { userId, orgId }): Promise<{ name: string; domain: string | null } | null> => {
    const user = await memberInOrg(ctx, userId, orgId);
    const org = user && await ctx.db.get(user.orgId);
    return org ? { name: org.name, domain: (await domainFor(ctx, user))?.domain ?? null } : null;
  },
});

/** What the suggestion card shows: the latest suggestion, the domain it would start from, whether the caller may act, and whether they must connect ChatGPT first. */
export const current = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const [row, domain, icps, moduleOwned, noModel] = await Promise.all([latest(ctx, user.orgId), domainFor(ctx, user), readIcps(ctx, user.orgId), interfaceOwner(ctx, user.orgId), needsChatgpt(ctx, user._id)]);
    const suggestion = row && {
      _id: row._id, domain: row.domain, status: row.status, name: row.name, summary: row.summary, spec: row.spec, error: row.error, icpId: row.icpId, updatedAt: row.updatedAt,
      stale: row.status === "running" && Date.now() - row.updatedAt > STALE_RUNNING_MS,
    };
    return { suggestion, domain, hasIcps: icps.length > 0, canEdit: !moduleOwned && mayEdit(user), canSetWebsite: can(user, "workspace.edit"), needsChatgpt: noModel };
  },
});

/** The company website of a workspace that has none yet. One already saved is changed in Settings. */
const websiteArg = { domain: v.optional(v.string()) };

/**
 * The suggestion for the workspace's domain when it has no ICP: the one it has, or a new running row (`fresh`) for the
 * caller to have derived. Null when there is nothing to suggest, or no model to do it with (`hasModel`).
 */
async function claim(ctx: MutationCtx, { retry, domain: given }: { retry?: boolean; domain?: string }, hasModel: (user: Doc<"users">) => Promise<boolean>) {
  const user = await requireUser(ctx);
  if (!mayEdit(user) || await interfaceOwner(ctx, user.orgId)) return null;
  if ((await readIcps(ctx, user.orgId)).length > 0) return null;
  // The signup research already found one: the card offers to save that instead, with no model call.
  const session = await ctx.db.query("researchSessions").withIndex("by_claimedByOrgId", (q) => q.eq("claimedByOrgId", user.orgId)).order("desc").first();
  if (session?.icp && session.icpSource !== "heuristic") return null;
  if (given !== undefined && !await domainFor(ctx, user)) {
    // The same workspace setting organizations.update guards.
    if (!can(user, "workspace.edit")) throw new ConvexError(refusal("workspace.edit"));
    const typed = companyDomain(given);
    if (!typed) throw new ConvexError(`"${given.trim()}" is not a company website. Enter one like acme.com.`);
    await ctx.db.patch(user.orgId, { domain: typed, domainSource: "manual" });
  }
  const resolved = await domainFor(ctx, user);
  // Without a model it could only fail: the card has them connect a plan first.
  if (!resolved || !await hasModel(user)) return null;
  const domain = resolved.domain;
  // Store the domain this suggestion starts from, so every admin's page open asks about the same one.
  if (!resolved.stored) await ctx.db.patch(user.orgId, { domain, domainSource: resolved.source });
  const row = await latest(ctx, user.orgId);
  if (row && row.domain === domain) {
    const stale = row.status === "running" && Date.now() - row.updatedAt > STALE_RUNNING_MS;
    // An accepted row with no ICPs left means its ICP was deleted: start afresh, as for no row at all.
    if (row.status !== "accepted") {
      const again = row.status === "failed" || stale || row.status === "dismissed";
      if (!again || (!retry && !stale)) return { suggestionId: row._id, fresh: false };
    }
  }
  if (!await reserveDaily(ctx, `icp:derive:${user.orgId}`, ICP_DERIVATIONS_PER_DAY)) {
    throw new ConvexError("Daily ICP derivation limit reached. Try again tomorrow.");
  }
  const now = Date.now();
  const suggestionId = await ctx.db.insert("icpSuggestions", { orgId: user.orgId, domain, status: "running", requestedBy: user._id, createdAt: now, updatedAt: now });
  return { suggestionId, fresh: true };
}

/**
 * Start a suggestion when the workspace has no ICP and a domain is known. Safe to call on every page open: it
 * returns the existing suggestion for that domain unless it failed, went stale, or `retry` asks for a new one.
 */
export const request = mutation({
  args: { retry: v.optional(v.boolean()), ...websiteArg },
  handler: async (ctx, args) => {
    const claimed = await claim(ctx, args, async (user) => !await needsChatgpt(ctx, user._id));
    if (claimed?.fresh) await ctx.scheduler.runAfter(0, internal.icpActions.deriveSuggestion, { suggestionId: claimed.suggestionId });
    return claimed?.suggestionId ?? null;
  },
});

/** A press on "Suggest with Claude": icpActions.suggestWithClaude derives it there and then, as nothing may run on a Claude plan in the background. */
export const claimForClaude = internalMutation({
  args: websiteArg,
  handler: (ctx, args) => claim(ctx, { ...args, retry: true }, async () => true),
});

async function ownRow(ctx: MutationCtx, suggestionId: Id<"icpSuggestions">) {
  const user = await requireUser(ctx);
  if (!mayEdit(user)) throw new ConvexError("Only admins and managers can edit ICPs.");
  const row = await ctx.db.get(suggestionId);
  if (!row || row.orgId !== user.orgId) throw new ConvexError("Suggestion not found.");
  return { user, row };
}

/** Save the suggestion as the workspace's ICP. Being its first, it is on and the default. */
export const accept = mutation({
  args: { suggestionId: v.id("icpSuggestions"), name: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { user, row } = await ownRow(ctx, args.suggestionId);
    if (row.status !== "ready" || !row.spec) throw new ConvexError("This suggestion is not ready to save.");
    if ((await readIcps(ctx, user.orgId)).length > 0) throw new ConvexError("This workspace has an ICP now. Open ICPs to see it.");
    const icpId = await insertIcp(ctx, { orgId: user.orgId, name: args.name?.trim() || row.name || row.domain, spec: row.spec, source: "website", sourceDomain: row.domain, createdBy: user._id, ...(row.summary ? { description: row.summary } : {}) });
    await ctx.db.patch(row._id, { status: "accepted", icpId, updatedAt: Date.now() });
    return icpId;
  },
});

export const dismiss = mutation({
  args: { suggestionId: v.id("icpSuggestions") },
  handler: async (ctx, args) => {
    const { row } = await ownRow(ctx, args.suggestionId);
    if (row.status === "accepted") return;
    await ctx.db.patch(row._id, { status: "dismissed", updatedAt: Date.now() });
  },
});

export const get = internalQuery({
  args: { suggestionId: v.id("icpSuggestions") },
  handler: (ctx, { suggestionId }) => ctx.db.get(suggestionId),
});

/** The derivation's outcome: a spec to review, or the reason it failed. Ignored once the row left "running". */
export const settle = internalMutation({
  args: { suggestionId: v.id("icpSuggestions"), name: v.optional(v.string()), summary: v.optional(v.string()), spec: v.optional(icpSpecValidator), error: v.optional(v.string()) },
  handler: async (ctx, { suggestionId, ...result }) => {
    const row = await ctx.db.get(suggestionId);
    if (!row || row.status !== "running") return;
    await ctx.db.patch(suggestionId, result.spec
      ? { status: "ready", name: result.name, summary: result.summary, spec: result.spec, updatedAt: Date.now() }
      : { status: "failed", error: result.error ?? "The ICP could not be derived.", updatedAt: Date.now() });
  },
});
