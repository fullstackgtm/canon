/**
 * A person's own API key at OpenAI, Anthropic or OpenRouter, for someone without a ChatGPT or Claude plan. It is
 * theirs, not the workspace's: only its owner uses it, from their own signed-in session, for what they press
 * themselves (lib/llmResolver.ts resolveKeyLlm). It costs them money per use, so nothing runs on it in the background.
 * It is stored encrypted and never returned. aiKeyActions.save tries it before it is stored.
 */
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { chatgptComesFirst } from "./chatgptAuth";
import { claudeConnected } from "./claudeAuth";
import { agentClientOf, getCurrentUser, requireUser } from "./lib";
import { integrationEnabled } from "./lib/integrationsAvailable";
import { keyProviderV } from "./lib/press";
import { encryptForStorage } from "./lib/tokenHelpers";

const rowFor = (ctx: QueryCtx | MutationCtx, userId: Id<"users">) => ctx.db.query("aiKeys").withIndex("by_userId", (q) => q.eq("userId", userId)).unique();

/** The plan Canon uses before the member's key, also a ChatGPT plan that waits for a sign-in. */
async function planBefore(ctx: QueryCtx, userId: Id<"users">) {
  return await chatgptComesFirst(ctx, userId) ? "chatgpt" as const : await claudeConnected(ctx, userId) ? "claude" as const : null;
}

/** What the member presses runs on their saved key, and it is they who ask: their agent's requests never count it. */
export async function aiKeyInUse(ctx: QueryCtx, userId: Id<"users">) {
  return integrationEnabled("aiKey") && !(await agentClientOf(ctx)) && Boolean(await rowFor(ctx, userId)) && !(await planBefore(ctx, userId));
}

/** Which key is saved, by its last four characters, and the plan Canon uses before it (`behind`). Null where none can be saved. */
export const status = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !integrationEnabled("aiKey") || await agentClientOf(ctx)) return null;
    const row = await rowFor(ctx, user._id);
    return { saved: row && { provider: row.provider, last4: row.last4, savedAt: row.savedAt }, behind: await planBefore(ctx, user._id) };
  },
});

export const store = internalMutation({
  args: { provider: keyProviderV, key: v.string() },
  handler: async (ctx, { provider, key }) => {
    const user = await requireUser(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person can save an AI key, in Canon itself.");
    const fields = { userId: user._id, provider, key: await encryptForStorage(key), last4: key.slice(-4), savedAt: Date.now() };
    const row = await rowFor(ctx, user._id);
    if (row) await ctx.db.replace(row._id, fields);
    else await ctx.db.insert("aiKeys", fields);
  },
});

export const remove = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person can remove their AI key, in Canon itself.");
    const row = await rowFor(ctx, user._id);
    if (row) await ctx.db.delete(row._id);
    return null;
  },
});

/** The key, still encrypted, for its owner's own session and nobody else's. */
export const getOwn = internalQuery({
  args: { actingUserId: v.id("users") },
  handler: async (ctx, { actingUserId }) => {
    if (!integrationEnabled("aiKey") || !(await ctx.auth.getUserIdentity()) || await agentClientOf(ctx)) return null;
    const user = await getCurrentUser(ctx);
    return user?._id === actingUserId ? rowFor(ctx, user._id) : null;
  },
});
