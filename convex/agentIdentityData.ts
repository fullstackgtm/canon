import { ConvexError, v } from "convex/values";
import { agentAttribution, agentClientOf, currentPairing, getCurrentUser } from "./lib";
import { agentPolicy } from "./mcpApprovals";
import { internal } from "./_generated/api";
import { internalClientId, PAIRED_CLIENT_PREFIX } from "./lib/agents/attribution";
import { type ActionCtx, internalQuery, query } from "./_generated/server";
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

export const workspace = query({
  args: { workspaceId: v.string() },
  handler: async (ctx, { workspaceId }) => {
    const identity = await ctx.auth.getUserIdentity();
    const client = await agentClientOf(ctx);
    const orgId = ctx.db.normalizeId("organizations", workspaceId);
    if (!identity || !client || internalClientId(client) || !orgId) return null;
    // The signed OAuth subject identifies the person even if their home membership has ended.
    const user = await ctx.db.query("users").withIndex("by_clerkUserId", q => q.eq("clerkUserId", identity.subject)).unique();
    const member = await credentialMember(ctx, user, orgId);
    const org = member && await ctx.db.get(orgId);
    return org?.clerkOrgId ? { clerkOrgId: org.clerkOrgId } : null;
  },
});

export const whoami = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const [stored, agent, policy, token] = await Promise.all([
      ctx.db.get(user._id), agentAttribution(ctx), agentPolicy(ctx, user), currentPairing(ctx),
    ]);
    if (!stored) return null;
    const ids = new Set([user.orgId]);
    if (!token) {
      ids.add(stored.orgId);
      const memberships = await ctx.db.query("orgMemberships").withIndex("by_userId", q => q.eq("userId", user._id)).collect();
      for (const m of memberships) if (m.isActive) ids.add(m.orgId);
    }
    const workspaces = (await Promise.all([...ids].map(async id => {
      const org = await credentialMember(ctx, stored, id) && await ctx.db.get(id);
      return org ? { id, name: org.name } : null;
    }))).filter(org => org !== null);
    return {
      ...user, workspaces, workspaceName: workspaces.find(org => org.id === user.orgId)?.name ?? null,
      agentName: agent?.via.name ?? null, access: token?.access ?? "readWrite", approvalMode: policy.mode,
      expiresAt: token?.expiresAt ?? null, renews: token?.renews ?? false,
    };
  },
});
