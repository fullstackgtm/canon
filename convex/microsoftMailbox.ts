/**
 * Signing in with Microsoft to a mailbox on a self-hosted install (docs/gmail-sending.md, "Signing in with Microsoft"):
 * the app the workspace registered at Microsoft, and who is signing in to which mailbox. The requests to Microsoft are
 * in convex/microsoftMailboxActions.ts; the linked mailbox itself is convex/ownMailbox.ts, like any other of theirs.
 */
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { integrationManagers } from "./connectionStops";
import { agentClientOf, getCurrentUser, requireCap } from "./lib";
import { can } from "./lib/capabilities";
import { returnAddress } from "./lib/email/microsoft";
import { integrationEnabled } from "./lib/integrationsAvailable";
import { sealedV } from "./lib/sealed";
import { siteUrl } from "./lib/siteUrl";

const PROVIDER = "microsoft-mail";
/** How long a sign-in at Microsoft may take. */
const SIGN_IN_MS = 15 * 60_000;
const PEOPLE_NAMED = 3;

const appOf = (ctx: QueryCtx, orgId: Id<"organizations">) => ctx.db.query("microsoftApps").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).unique();

/** Whether members can sign in with Microsoft here, and what whoever sets that up needs. Never the secret. */
export const setup = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !integrationEnabled("ownMailbox")) return null;
    const app = await appOf(ctx, user.orgId);
    const canSetUp = can(user, "integrations.manage");
    return {
      ready: app !== null, personal: app?.personal ?? false, canSetUp,
      // Who to ask, for someone who can't do it.
      fixers: canSetUp || app ? [] : (await integrationManagers(ctx, user.orgId)).slice(0, PEOPLE_NAMED).map((u) => u.name || u.email),
      app: canSetUp ? { returnTo: returnAddress(siteUrl()), site: siteUrl(), tenantId: app?.tenantId ?? null, clientId: app?.clientId ?? null } : null,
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
  args: {},
  handler: async (ctx) => {
    const user = await manager(ctx);
    if (!integrationEnabled("ownMailbox")) throw new ConvexError("Signing in with Microsoft directly is for self-hosted installs.");
    return { orgId: user.orgId, userId: user._id, secret: (await appOf(ctx, user.orgId))?.clientSecret ?? null };
  },
});

/** Read the workspace's stopped Microsoft mailboxes at once, or `all` of them, whose tokens from the app before no longer count (ownMailbox.connection). */
async function readNow(ctx: MutationCtx, orgId: Id<"organizations">, all: boolean) {
  for await (const mailbox of ctx.db.query("mailboxCredentials").withIndex("by_orgId", (q) => q.eq("orgId", orgId))) {
    if (!mailbox.imapHost && (all || mailbox.failures > 0)) await ctx.db.patch(mailbox._id, { nextAt: Date.now() });
  }
}

/** Keep the app Microsoft just accepted, and read every mailbox that waited for it at once. */
export const keepApp = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), tenantId: v.string(), clientId: v.string(), clientSecret: sealedV, personal: v.boolean() },
  handler: async (ctx, { userId, ...app }): Promise<void> => {
    const row = await appOf(ctx, app.orgId);
    const fields = { ...app, savedBy: userId, savedAt: Date.now() };
    if (row) await ctx.db.replace(row._id, fields);
    else await ctx.db.insert("microsoftApps", fields);
    await readNow(ctx, app.orgId, row?.clientId !== app.clientId);
  },
});

/** Forget the app and its secret. Mailboxes linked with it stop until one is entered again. */
export const removeApp = mutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    const user = await manager(ctx);
    const app = await appOf(ctx, user.orgId);
    if (app) await ctx.db.delete(app._id);
    await readNow(ctx, user.orgId, true);
    return null;
  },
});

export const app = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }) => {
    const row = await appOf(ctx, orgId);
    return row && { tenantId: row.tenantId, clientId: row.clientId, personal: row.personal, clientSecret: row.clientSecret };
  },
});

const mailboxV = v.object({ contactId: v.optional(v.string()), dealId: v.optional(v.string()), address: v.optional(v.string()) });

export const begin = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), state: v.string(), codeVerifier: v.string(), mailbox: mailboxV },
  handler: async (ctx, args): Promise<void> => {
    const now = Date.now();
    await ctx.db.insert("oauthStates", { ...args, provider: PROVIDER, createdAt: now, expiresAt: now + SIGN_IN_MS });
  },
});

/** What a sign-in was for. It is good once, and only for the member and the workspace that started it. */
export const finish = internalMutation({
  args: { state: v.string(), orgId: v.id("organizations"), userId: v.id("users") },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("oauthStates").withIndex("by_state", (q) => q.eq("state", args.state)).first();
    if (!row || row.provider !== PROVIDER || row.userId !== args.userId || row.orgId !== args.orgId) return null;
    await ctx.db.delete(row._id);
    if (!row.codeVerifier || !row.mailbox || (row.expiresAt ?? 0) < Date.now()) return null;
    return { codeVerifier: row.codeVerifier, mailbox: row.mailbox, startedAt: row.createdAt };
  },
});
