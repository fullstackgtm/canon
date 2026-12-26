/**
 * Signing in with Google or Microsoft to a mailbox on a self-hosted install (docs/gmail-sending.md, "Signing in with
 * Google or Microsoft"): the app the workspace registered there, and who is signing in to which mailbox. The requests are
 * in convex/mailboxSignInActions.ts; the linked mailbox itself is convex/ownMailbox.ts, like any other of theirs.
 */
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { integrationManagers } from "./connectionStops";
import { agentClientOf, getCurrentUser, requireCap } from "./lib";
import { can } from "./lib/capabilities";
import { signedInWith, type SignInProvider } from "./lib/email/ownMailbox";
import { returnAddress, type MailApp } from "./lib/email/signIn";
import { integrationEnabled } from "./lib/integrationsAvailable";
import { sealedV, type Sealed } from "./lib/sealed";
import { siteUrl } from "./lib/siteUrl";

export const providerV = v.union(v.literal("google"), v.literal("microsoft"));
/** A sign-in's name among the other providers' in `oauthStates`. */
const stateOf = (provider: SignInProvider) => `${provider}-mail`;
/** How long a sign-in may take. */
const SIGN_IN_MS = 15 * 60_000;
const PEOPLE_NAMED = 3;

const tableOf = (provider: SignInProvider) => (provider === "google" ? "googleMailApps" as const : "microsoftApps" as const);
const appOf = (ctx: QueryCtx, orgId: Id<"organizations">, provider: SignInProvider) => ctx.db.query(tableOf(provider)).withIndex("by_orgId", (q) => q.eq("orgId", orgId)).unique();

export type StoredApp = MailApp & { clientSecret: Sealed };
/** The workspace's app at a provider, with its secret still encrypted: for what signs in, never for a browser. */
export async function storedApp(ctx: QueryCtx, orgId: Id<"organizations">, provider: SignInProvider): Promise<StoredApp | null> {
  const row = await appOf(ctx, orgId, provider);
  return row && { clientId: row.clientId, clientSecret: row.clientSecret, ...("tenantId" in row ? { tenantId: row.tenantId, personal: row.personal } : {}) };
}

/** Whether members can sign in with this provider here, and what whoever sets that up needs. Never the secret. */
export const setup = query({
  args: { provider: providerV },
  handler: async (ctx, { provider }) => {
    const user = await getCurrentUser(ctx);
    if (!user || !integrationEnabled("ownMailbox")) return null;
    const app = await storedApp(ctx, user.orgId, provider);
    const canSetUp = can(user, "integrations.manage");
    return {
      ready: app !== null, personal: app?.personal ?? false, canSetUp,
      // Who to ask, for someone who can't do it.
      fixers: canSetUp || app ? [] : (await integrationManagers(ctx, user.orgId)).slice(0, PEOPLE_NAMED).map((u) => u.name || u.email),
      app: canSetUp ? { returnTo: returnAddress(provider, siteUrl()), site: siteUrl(), tenantId: app?.tenantId ?? null, clientId: app?.clientId ?? null } : null,
    };
  },
});

/** Who may set the app up: a signed-in person who manages integrations, never an agent acting for them. */
async function manager(ctx: QueryCtx | MutationCtx) {
  const user = await requireCap(ctx, "integrations.manage");
  if (await agentClientOf(ctx)) throw new ConvexError("Set this up from your signed-in browser session.");
  return user;
}

export const editor = internalQuery({
  args: { provider: providerV },
  handler: async (ctx, { provider }) => {
    const user = await manager(ctx);
    if (!integrationEnabled("ownMailbox")) throw new ConvexError("Signing in to a mailbox directly is for self-hosted installs.");
    return { orgId: user.orgId, userId: user._id, secret: (await appOf(ctx, user.orgId, provider))?.clientSecret ?? null };
  },
});

/** Read the workspace's stopped mailboxes at a provider at once, or `all` of them, whose tokens from the app before no longer count (ownMailbox.connection). */
async function readNow(ctx: MutationCtx, orgId: Id<"organizations">, provider: SignInProvider, all: boolean) {
  for await (const mailbox of ctx.db.query("mailboxCredentials").withIndex("by_orgId", (q) => q.eq("orgId", orgId))) {
    if (signedInWith(mailbox) === provider && (all || mailbox.failures > 0)) await ctx.db.patch(mailbox._id, { nextAt: Date.now() });
  }
}

/** Keep the app the provider just accepted, and read every mailbox that waited for it at once. */
export const keepApp = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), clientId: v.string(), clientSecret: sealedV, /** Only an app at Microsoft has one. */ directory: v.optional(v.object({ tenantId: v.string(), personal: v.boolean() })) },
  handler: async (ctx, { orgId, userId, directory, ...app }): Promise<void> => {
    const provider = directory ? "microsoft" : "google";
    const row = await appOf(ctx, orgId, provider);
    const fields = { orgId, ...app, savedBy: userId, savedAt: Date.now() };
    if (row) await ctx.db.delete(row._id);
    if (directory) await ctx.db.insert("microsoftApps", { ...fields, ...directory });
    else await ctx.db.insert("googleMailApps", fields);
    await readNow(ctx, orgId, provider, row?.clientId !== app.clientId);
  },
});

/** Forget the app and its secret. Mailboxes linked with it stop until one is entered again. */
export const removeApp = mutation({
  args: { provider: providerV },
  handler: async (ctx, { provider }): Promise<null> => {
    const user = await manager(ctx);
    const app = await appOf(ctx, user.orgId, provider);
    if (app) await ctx.db.delete(app._id);
    await readNow(ctx, user.orgId, provider, true);
    return null;
  },
});

export const app = internalQuery({
  args: { orgId: v.id("organizations"), provider: providerV },
  handler: (ctx, { orgId, provider }) => storedApp(ctx, orgId, provider),
});

const mailboxV = v.object({ contactId: v.optional(v.string()), dealId: v.optional(v.string()), address: v.optional(v.string()) });

export const begin = internalMutation({
  args: { provider: providerV, orgId: v.id("organizations"), userId: v.id("users"), state: v.string(), codeVerifier: v.string(), mailbox: mailboxV },
  handler: async (ctx, { provider, ...args }): Promise<void> => {
    const now = Date.now();
    await ctx.db.insert("oauthStates", { ...args, provider: stateOf(provider), createdAt: now, expiresAt: now + SIGN_IN_MS });
  },
});

/** What a sign-in was for. It is good once, and only for the member and the workspace that started it. */
export const finish = internalMutation({
  args: { provider: providerV, state: v.string(), orgId: v.id("organizations"), userId: v.id("users") },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("oauthStates").withIndex("by_state", (q) => q.eq("state", args.state)).first();
    if (!row || row.provider !== stateOf(args.provider) || row.userId !== args.userId || row.orgId !== args.orgId) return null;
    await ctx.db.delete(row._id);
    if (!row.codeVerifier || !row.mailbox || (row.expiresAt ?? 0) < Date.now()) return null;
    return { codeVerifier: row.codeVerifier, mailbox: row.mailbox, startedAt: row.createdAt };
  },
});
