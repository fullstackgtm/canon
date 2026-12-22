import { v } from "convex/values";
import { agentAttribution, getCurrentUser } from "./lib";
import { policyFor } from "./mcpApprovals";
import { internalQuery, query } from "./_generated/server";
import { credentialMember } from "./lib/membership";

export const clerkIdentity = internalQuery({
  args: { userId: v.id("users"), orgId: v.id("organizations") },
  handler: async (ctx, args): Promise<{ clerkUserId: string; clerkOrgId: string | null } | null> => {
    const org = await ctx.db.get(args.orgId);
    const user = org ? await credentialMember(ctx, await ctx.db.get(args.userId), org._id) : null;
    if (!user || !org) return null;
    return { clerkUserId: user.clerkUserId, clerkOrgId: org.clerkOrgId ?? null };
  },
});

export const whoami = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const [org, agent, policy] = await Promise.all([ctx.db.get(user.orgId), agentAttribution(ctx), policyFor(ctx, user.orgId)]);
    return { ...user, workspaceName: org?.name ?? null, agentName: agent?.via.name ?? null, approvalMode: policy?.mode ?? "browser" };
  },
});
