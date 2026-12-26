/** The app a workspace registered at Google or Microsoft, which its mailboxes and calendars are signed in to with (convex/mailboxSignIn.ts keeps it). */
import { v } from "convex/values";
import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import type { Sealed } from "../sealed";
import type { SignInProvider } from "./ownMailbox";
import type { MailApp } from "./signIn";

export const providerV = v.union(v.literal("google"), v.literal("microsoft"));
export const tableOf = (provider: SignInProvider) => (provider === "google" ? "googleMailApps" as const : "microsoftApps" as const);
export const appOf = (ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, provider: SignInProvider) => ctx.db.query(tableOf(provider)).withIndex("by_orgId", (q) => q.eq("orgId", orgId)).unique();

export type StoredApp = MailApp & { clientSecret: Sealed };
/** The workspace's app at a provider, with its secret still encrypted: for what signs in, never for a browser. */
export async function storedApp(ctx: Pick<QueryCtx, "db">, orgId: Id<"organizations">, provider: SignInProvider): Promise<StoredApp | null> {
  const row = await appOf(ctx, orgId, provider);
  return row && { clientId: row.clientId, clientSecret: row.clientSecret, ...("tenantId" in row ? { tenantId: row.tenantId, personal: row.personal } : {}) };
}
