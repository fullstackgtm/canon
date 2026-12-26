import { sealedV } from "./lib/sealed";
import { v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { getCurrentUser, requireUser } from "./lib";
import { forget, restored, stopOf, stopped } from "./lib/connectionStops";
import { integrationEnabled } from "./lib/integrationsAvailable";

/**
 * Per-user "Sign in with ChatGPT" state. The device-code dance and token
 * refresh live in chatgptAuthActions.ts / lib/chatgptLlm.ts; this file holds
 * the row. Public functions expose status only — tokens never leave the
 * server.
 */

async function rowFor(ctx: QueryCtx | MutationCtx, userId: Id<"users">) {
  return ctx.db
    .query("chatgptAuth")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .unique();
}

// Older polls stored this message as a permanent error when the code expired.
const expiredCodeError = "The sign-in code expired before it was approved. Start again.";

/** No plan, or only a sign-in whose code ran out before anyone used it. */
const signedOut = (row: Doc<"chatgptAuth"> | null): row is null => !row || (row.status === "error" && row.error === expiredCodeError);

/** The member's own ChatGPT plan is connected. */
export async function chatgptConnected(ctx: QueryCtx, userId: Id<"users">) {
  return integrationEnabled("chatgpt") && (await rowFor(ctx, userId))?.status === "connected";
}

/** The member has a ChatGPT plan here, also one that waits for a sign-in: until they disconnect it, nothing else takes over by itself. */
export async function chatgptComesFirst(ctx: QueryCtx, userId: Id<"users">) {
  return integrationEnabled("chatgpt") && !signedOut(await rowFor(ctx, userId));
}

/** Nothing here can run a model for this member until they connect ChatGPT: the deployment has no key of its own. */
export async function needsChatgpt(ctx: QueryCtx, userId: Id<"users">) {
  return integrationEnabled("chatgpt") && !integrationEnabled("openrouter") && !(await chatgptConnected(ctx, userId));
}

export const status = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const row = await rowFor(ctx, user._id);
    if (signedOut(row)) return { status: "signed-out" as const };
    if (row.status === "pending") {
      return {
        status: "pending" as const,
        userCode: row.userCode ?? null,
        verificationUrl: row.verificationUrl ?? null,
        expiresAt: row.deviceExpiresAt ?? null,
      };
    }
    if (row.status === "connected") {
      return {
        status: "connected" as const,
        email: row.email ?? null,
        planType: row.planType ?? null,
        connectedAt: row.connectedAt ?? null,
      };
    }
    return { status: "error" as const, error: row.error ?? "ChatGPT sign-in failed." };
  },
});

export const disconnect = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    const row = await rowFor(ctx, user._id);
    if (row) await ctx.db.delete(row._id);
    await forget(ctx, user._id);
    return null;
  },
});

export const currentUserId = internalQuery({
  args: {},
  handler: async (ctx) => (await getCurrentUser(ctx))?._id ?? null,
});

/** Full row, encrypted tokens included. Internal only. */
export const getRow = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, args) => rowFor(ctx, args.userId),
});

export const savePending = internalMutation({
  args: {
    userId: v.id("users"),
    deviceAuthId: sealedV,
    userCode: v.string(),
    verificationUrl: v.string(),
    pollIntervalMs: v.number(),
    deviceExpiresAt: v.number(),
  },
  handler: async (ctx, args) => {
    const row = await rowFor(ctx, args.userId);
    // Starting over replaces whatever was there, a live session included:
    // the user asked to sign in again.
    if (row) await ctx.db.delete(row._id);
    await ctx.db.insert("chatgptAuth", { ...args, status: "pending", updatedAt: Date.now() });
    return null;
  },
});

export const expirePending = internalMutation({
  args: { userId: v.id("users"), expectedUserCode: v.string() },
  handler: async (ctx, { userId, expectedUserCode }) => {
    const row = await rowFor(ctx, userId);
    if (row?.status === "pending" && row.userCode === expectedUserCode && (row.deviceExpiresAt ?? 0) <= Date.now()) {
      // A plan that stopped is still stopped, and its owner can still disconnect it.
      const stop = await stopOf(ctx, userId);
      if (stop && stop.endedAt === undefined) {
        await ctx.db.replace(row._id, { userId, status: "error", error: "The sign-in code ran out. Start again.", updatedAt: Date.now() });
      } else await ctx.db.delete(row._id);
    }
    return null;
  },
});

const tokenFields = {
  accessToken: sealedV,
  refreshToken: sealedV,
  idToken: sealedV,
  accessTokenExpiresAt: v.optional(v.number()),
};

/** Completes a pending login. No-op if the user restarted or disconnected meanwhile. */
export const saveConnected = internalMutation({
  args: {
    userId: v.id("users"),
    expectedUserCode: v.string(),
    ...tokenFields,
    accountId: v.string(),
    email: v.optional(v.string()),
    planType: v.optional(v.string()),
  },
  handler: async (ctx, { userId, expectedUserCode, ...fields }) => {
    const row = await rowFor(ctx, userId);
    if (!row || row.status !== "pending" || row.userCode !== expectedUserCode) return false;
    const now = Date.now();
    await ctx.db.replace(row._id, { userId, status: "connected", ...fields, connectedAt: now, updatedAt: now });
    await restored(ctx, userId);
    // What was read from their messages while there was no plan to look through it.
    await ctx.scheduler.runAfter(0, internal.conversationExtract.resume, { userId });
    return true;
  },
});

/**
 * Store refreshed tokens. CAS on the refresh token the caller started from:
 * if a concurrent refresh already rotated it, keep the winner's tokens.
 */
export const saveRefreshed = internalMutation({
  args: { userId: v.id("users"), expectedRefreshToken: v.string(), ...tokenFields },
  handler: async (ctx, { userId, expectedRefreshToken, ...fields }) => {
    const row = await rowFor(ctx, userId);
    if (!row || row.status !== "connected" || row.refreshToken !== expectedRefreshToken) return false;
    await ctx.db.patch(row._id, { ...fields, updatedAt: Date.now() });
    return true;
  },
});

/** ChatGPT refused a session that had time left: treat it as run out, so the next use refreshes it or finds it is dead. */
export const expireSession = internalMutation({
  args: { userId: v.id("users"), expectedRefreshToken: v.string() },
  handler: async (ctx, { userId, expectedRefreshToken }) => {
    const row = await rowFor(ctx, userId);
    if (row?.status !== "connected" || row.refreshToken !== expectedRefreshToken || row.accessTokenExpiresAt === 0) return false;
    await ctx.db.patch(row._id, { accessTokenExpiresAt: 0 });
    return true;
  },
});

async function planStopped(ctx: MutationCtx, userId: Id<"users">, since: number) {
  const user = await ctx.db.get(userId);
  if (user) await stopped(ctx, { orgId: user.orgId, userId, kind: "chatgpt", ref: userId }, { since });
}

/** Plans that stopped before Canon told anyone of it. A sign-in that was never finished is not one. */
export const sweepStopped = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const row of await ctx.db.query("chatgptAuth").withIndex("by_status", (q) => q.eq("status", "error")).take(500)) {
      if (row.error?.startsWith("ChatGPT session can no longer be refreshed")) await planStopped(ctx, row.userId, row.updatedAt);
    }
  },
});

export const markError = internalMutation({
  args: {
    userId: v.id("users"),
    error: v.string(),
    // Pending login: only fail the attempt that is still current.
    expectedUserCode: v.optional(v.string()),
    // Connected session: only fail it if nobody refreshed it meanwhile.
    expectedRefreshToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await rowFor(ctx, args.userId);
    if (!row) return null;
    if (args.expectedUserCode !== undefined && row.userCode !== args.expectedUserCode) return null;
    if (args.expectedRefreshToken !== undefined && row.refreshToken !== args.expectedRefreshToken) return null;
    await ctx.db.replace(row._id, {
      userId: args.userId,
      status: "error",
      error: args.error.slice(0, 300),
      updatedAt: Date.now(),
    });
    // A sign-in that failed half way is on the person's screen; a plan that worked and stopped is not.
    if (row.status === "connected") await planStopped(ctx, args.userId, Date.now());
    return null;
  },
});
