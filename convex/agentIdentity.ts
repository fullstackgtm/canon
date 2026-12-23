/**
 * Resolve a paired CLI token (fsgtm_…) to the Clerk identity the app signs a
 * short-lived service JWT for (src/lib/canonServiceJwt.ts). Lets headless
 * agents use the hosted MCP endpoint without an OAuth browser flow.
 *
 * Default runtime, not Node: a self-hosted backend's Node actions call back
 * through SITE_URL, which the container may not reach, and every /mcp and
 * /api/v1 request with a CLI token runs this.
 */
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import { liveCliToken, touchCliToken } from "./cliAuth";

export const resolveCliToken = action({
  args: { cliToken: v.string(), workspace: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ clerkUserId: string; clerkOrgId: string | null; cliTokenId: Id<"cliTokens">; readOnly?: boolean; expiresAt?: number } | null> => {
    if (!args.cliToken.startsWith("fsgtm_") || args.cliToken.startsWith("fsgtm_agent_")) return null;
    const token = await liveCliToken(ctx, args.cliToken, { enforcesReadOnly: true });
    if (!token || (args.workspace !== undefined && args.workspace !== token.orgId)) return null;
    await touchCliToken(ctx, token);
    const member = await ctx.runQuery(internal.agentIdentityData.clerkIdentity, { userId: token.userId, orgId: token.orgId });
    return member && { ...member, ...(token.access === "readOnly" ? { readOnly: true } : {}), cliTokenId: token._id, ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}) };
  },
});
