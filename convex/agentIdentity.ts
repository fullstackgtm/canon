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
import { action, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { liveCliToken, requireAuthBroker, touchCliToken } from "./cliAuth";
import { CONNECTION_TOKEN_PREFIX } from "./lib/agents/connect";

type Resolved = { clerkUserId: string; clerkOrgId: string | null; cliTokenId: Id<"cliTokens">; readOnly?: boolean; expiresAt?: number } | null;

async function resolve(ctx: ActionCtx, args: { cliToken: string; workspace?: string }, connection?: true): Promise<Resolved> {
  const token = await liveCliToken(ctx, args.cliToken, { enforcesReadOnly: true, ...(connection ? { connection } : {}) });
  if (!token || (args.workspace !== undefined && args.workspace !== token.orgId)) return null;
  await touchCliToken(ctx, token);
  const member = await ctx.runQuery(internal.agentIdentityData.clerkIdentity, { userId: token.userId, orgId: token.orgId });
  return member && { ...member, ...(token.access === "readOnly" ? { readOnly: true } : {}), cliTokenId: token._id, ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}) };
}

const tokenArgs = { cliToken: v.string(), workspace: v.optional(v.string()) };

export const resolveCliToken = action({
  args: tokenArgs,
  handler: async (ctx, args): Promise<Resolved> => {
    if (!args.cliToken.startsWith("fsgtm_") || args.cliToken.startsWith("fsgtm_agent_") || args.cliToken.startsWith(CONNECTION_TOKEN_PREFIX)) return null;
    return resolve(ctx, args);
  },
});

/** The access token of an assistant that connected by signing in. It is for /mcp only, so only the app server asks. */
export const resolveConnection = action({
  args: tokenArgs,
  handler: async (ctx, args): Promise<Resolved> => {
    await requireAuthBroker(ctx);
    return args.cliToken.startsWith(CONNECTION_TOKEN_PREFIX) ? resolve(ctx, args, true) : null;
  },
});
