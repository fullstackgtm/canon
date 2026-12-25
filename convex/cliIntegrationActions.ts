"use node";

import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import { liveCliToken, touchCliToken } from "./cliAuth";
import { checkHubspotKey } from "../engine/src/index.ts";
import { fetchHubSpotAccountInfo } from "./hubspotActions";
import { twinFetch } from "./lib/twins";

/**
 * Register a provider connection from a PAIRED CLI. The CLI holds the CRM token
 * locally and pushes it over its broker token (same auth as cliRunsActions): we
 * resolve the org/user from the token hash, validate the provider token, then
 * store it as the org's integration so the hosted app can sync independently.
 */
export const connectFromCli = action({
  args: {
    cliToken: v.string(),
    provider: v.literal("hubspot"),
    token: v.string(),
  },
  handler: async (ctx, args): Promise<{ ok: true; created: boolean }> => {
    const cliToken = await liveCliToken(ctx, args.cliToken);
    if (!cliToken) throw new ConvexError("Invalid or revoked CLI token");
    await ctx.runQuery(internal.cliAuth.requireProviderPrincipal, { orgId: cliToken.orgId, userId: cliToken.userId });
    await ctx.runQuery(internal.permissions.requireUnrestrictedPrincipal, { orgId: cliToken.orgId, userId: cliToken.userId, what: "provider credentials" });
    await touchCliToken(ctx, cliToken);

    const token = args.token.trim();
    if (!token) throw new ConvexError("A provider token is required");

    // A paired CLI's token replaces the org's connection, so a token that can't sync must not replace one that can.
    const checked = await checkHubspotKey(token, twinFetch);
    if (!checked.ok) throw new ConvexError(checked.reason);
    const account = await fetchHubSpotAccountInfo(token);

    const result = await ctx.runMutation(internal.hubspot.connectFromCli, {
      orgId: cliToken.orgId,
      userId: cliToken.userId,
      accessToken: token,
      scopes: checked.scopes,
      externalOrgId: typeof account?.portalId === "number" ? String(account.portalId) : undefined,
    });
    return { ok: true, created: result.created };
  },
});
