import { ConvexError, v } from "convex/values";
import { agentAttribution, agentClientOf, currentPairing, getCurrentUser } from "./lib";
import { agentPolicy } from "./mcpApprovals";
import { internal } from "./_generated/api";
import { internalClientId, PAIRED_CLIENT_PREFIX } from "./lib/agents/attribution";
import type { Doc, Id } from "./_generated/dataModel";
import { type ActionCtx, internalQuery, query, type QueryCtx } from "./_generated/server";
import { credentialMember } from "./lib/membership";

/** Actions that can spend or send before a mutation must check the pairing first. */
export async function requireWritableAgent(ctx: ActionCtx): Promise<void> {
  if (process.env.CANON_SERVICE_JWT_ISSUER && (await agentClientOf(ctx))?.startsWith(PAIRED_CLIENT_PREFIX)) {
    await ctx.runQuery(internal.agentIdentityData.requireWrite, {});
  }
}

export const requireWrite = internalQuery({
  args: {},
  handler: async (ctx) => {
    const token = await currentPairing(ctx);
    if (!token || token.access === "readOnly") throw new ConvexError("This agent has read-only access.");
    return null;
  },
});

export const clerkIdentity = internalQuery({
  args: { userId: v.id("users"), orgId: v.id("organizations") },
  handler: async (ctx, args): Promise<{ clerkUserId: string; clerkOrgId: string | null } | null> => {
    const org = await ctx.db.get(args.orgId);
    const user = org ? await credentialMember(ctx, await ctx.db.get(args.userId), org._id) : null;
    if (!user || !org) return null;
    return { clerkUserId: user.clerkUserId, clerkOrgId: org.clerkOrgId ?? null };
  },
});

/** The person an outside app signed in as, even if their home membership has ended. Null for a paired token, which has one workspace. */
async function oauthPerson(ctx: QueryCtx) {
  const identity = await ctx.auth.getUserIdentity();
  const client = await agentClientOf(ctx);
  if (!identity || !client || internalClientId(client)) return null;
  return ctx.db.query("users").withIndex("by_clerkUserId", q => q.eq("clerkUserId", identity.subject)).unique();
}

/** The workspaces a person is an active member of, `current` first. */
async function workspacesOf(ctx: QueryCtx, person: Doc<"users">, current: Id<"organizations">) {
  const memberships = await ctx.db.query("orgMemberships").withIndex("by_userId", q => q.eq("userId", person._id)).collect();
  const ids = new Set([current, person.orgId, ...memberships.flatMap(m => m.isActive ? [m.orgId] : [])]);
  return (await Promise.all([...ids].map(id => workspaceOf(ctx, person, id)))).filter(org => org !== null);
}

async function workspaceOf(ctx: QueryCtx, person: Doc<"users">, id: Id<"organizations">) {
  const org = await credentialMember(ctx, person, id) && await ctx.db.get(id);
  return org ? { id, name: org.name } : null;
}

export const workspace = query({
  args: { workspaceId: v.string() },
  handler: async (ctx, { workspaceId }) => {
    const orgId = ctx.db.normalizeId("organizations", workspaceId);
    const member = orgId && await credentialMember(ctx, await oauthPerson(ctx), orgId);
    const org = member && await ctx.db.get(orgId);
    return org?.clerkOrgId ? { clerkOrgId: org.clerkOrgId } : null;
  },
});

export const whoami = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) {
      const person = await oauthPerson(ctx);
      const workspaces = person ? await workspacesOf(ctx, person, person.orgId) : [];
      return workspaces.length ? { found: false as const, workspaces, note: "You are no longer in your home workspace. Name one of these with /mcp?workspace=<id> or canon --workspace <id>." } : null;
    }
    const [stored, agent, policy, token] = await Promise.all([
      ctx.db.get(user._id), agentAttribution(ctx), agentPolicy(ctx, user), currentPairing(ctx),
    ]);
    if (!stored) return null;
    const paired = token && await workspaceOf(ctx, stored, user.orgId);
    const workspaces = token ? (paired ? [paired] : []) : await workspacesOf(ctx, stored, user.orgId);
    return {
      ...user, workspaces, workspaceName: workspaces.find(org => org.id === user.orgId)?.name ?? null,
      agentName: agent?.via.name ?? null, access: token?.access ?? "readWrite", approvalMode: policy.mode,
      expiresAt: token?.expiresAt ?? null, renews: token?.renews ?? false,
    };
  },
});
