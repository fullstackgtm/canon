"use node";

import { createHash } from "node:crypto";
import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import { touchCliToken } from "./cliAuth";
import { hubspotTokenScopes, missingHubspotScopes } from "../engine/src/index.ts";
import { twinFetch } from "./lib/twins";

const HS_SCOPES = [
  "crm.objects.companies.read",
  "crm.objects.contacts.read",
  "crm.objects.deals.read",
  "crm.objects.owners.read",
];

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
    const tokenHash = createHash("sha256").update(args.cliToken).digest("hex");
    const cliToken = await ctx.runQuery(internal.cliAuth.getTokenByHash, { tokenHash });
    if (!cliToken) throw new ConvexError("Invalid or revoked CLI token");
    await ctx.runQuery(internal.cliAuth.requireProviderPrincipal, { orgId: cliToken.orgId, userId: cliToken.userId });
    await ctx.runQuery(internal.permissions.requireUnrestrictedPrincipal, { orgId: cliToken.orgId, userId: cliToken.userId, what: "provider credentials" });
    await touchCliToken(ctx, cliToken);

    const token = args.token.trim();
    if (!token) throw new ConvexError("A provider token is required");

    const response = await twinFetch("https://api.hubapi.com/account-info/v3/details", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      throw new ConvexError(
        "HubSpot rejected the token. Use a private-app token with CRM read scopes.",
      );
    }
    const account: { portalId?: unknown } | null = await response.json();
    const externalOrgId = typeof account?.portalId === "number" ? String(account.portalId) : undefined;
    // A paired CLI's token replaces the org's connection, so a token that can't sync must not replace one that can.
    const scopes = await hubspotTokenScopes(token, twinFetch);
    const missing = scopes && missingHubspotScopes(scopes);
    if (missing) throw new ConvexError(missing);

    const result = await ctx.runMutation(internal.hubspot.connectFromCli, {
      orgId: cliToken.orgId,
      userId: cliToken.userId,
      accessToken: token,
      scopes: scopes ?? HS_SCOPES,
      externalOrgId,
    });
    return { ok: true, created: result.created };
  },
});
