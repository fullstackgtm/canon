/** The record creates' Idempotency-Keys (lib/idempotency.ts): the company and person claim, and the hourly purge. */
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { getCurrentUser, memberInOrg, requireUser } from "./lib";
import { createOnce, purgeExpiredKeys } from "./lib/idempotency";

const MAX_PENDING_ATTEMPTS = 32;

// A null result binds a successful (including legacy) upsert for the TTL.
// Pending attempts share the request hash, but each can withdraw only its own reservation.
type Reservation = { orgId: Id<"organizations">; userId: Id<"users">; key: string; attempt: string };
const reservation = async (ctx: MutationCtx, { orgId, userId, key }: Reservation) => {
  return ctx.db.query("apiIdempotencyKeys")
    .withIndex("by_orgId_and_userId_and_key", q => q.eq("orgId", orgId).eq("userId", userId).eq("key", key))
    .unique();
};

const memberArg = v.optional(v.object({ orgId: v.id("organizations"), userId: v.id("users") }));

/**
 * Who is adding: whoever is signed in, read again here so access taken back since is refused. A scheduled action (a
 * booking, a sync) has nobody signed in and adds for the member it names.
 */
async function whoAdds(ctx: QueryCtx | MutationCtx, member: { orgId: Id<"organizations">; userId: Id<"users"> } | undefined) {
  if (!member || await getCurrentUser(ctx) || await ctx.auth.getUserIdentity()) return requireUser(ctx);
  const user = await memberInOrg(ctx, member.userId, member.orgId);
  if (!user) throw new ConvexError("They are no longer a member of this workspace");
  return user;
}

export const claim = internalMutation({
  args: { key: v.string(), request: v.any(), attempt: v.string(), member: memberArg },
  handler: async (ctx, args): Promise<Reservation | null> => {
    const user = await whoAdds(ctx, args.member);
    const binding = { orgId: user.orgId, userId: user._id, key: args.key, attempt: args.attempt };
    const pending = await createOnce<{ attempts: string[] } | null>(
      ctx, { orgId: user.orgId, userId: user._id }, args.key, args.request, async () => ({ attempts: [args.attempt] }),
    );
    if (!Array.isArray(pending?.attempts)) return null;
    if (!pending.attempts.includes(args.attempt)) {
      if (pending.attempts.length >= MAX_PENDING_ATTEMPTS) throw new ConvexError("Too many pending requests for this Idempotency-Key");
      const row = await reservation(ctx, binding);
      await ctx.db.patch(row!._id, { result: { attempts: [...pending.attempts, args.attempt] } });
    }
    return binding;
  },
});

/** Whether a create with this key was started already: a retry, whose own record is no one else's namesake. */
export const started = internalQuery({
  args: { key: v.string(), member: memberArg },
  returns: v.boolean(),
  handler: async (ctx, { key, member }): Promise<boolean> => {
    const user = await whoAdds(ctx, member);
    return await ctx.db.query("apiIdempotencyKeys").withIndex("by_orgId_and_userId_and_key", q => q.eq("orgId", user.orgId).eq("userId", user._id).eq("key", key)).unique() !== null;
  },
});

// The external write may already have committed. Settle only this attempt, even if its session has since ended.
export const settle = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), key: v.string(), attempt: v.string(), committed: v.boolean() },
  handler: async (ctx, args) => {
    const row = await reservation(ctx, args);
    const pending = row?.result as { attempts: string[] } | null;
    if (!row || !Array.isArray(pending?.attempts) || !pending.attempts.includes(args.attempt)) return;
    const attempts = pending.attempts.filter(id => id !== args.attempt);
    if (args.committed) await ctx.db.patch(row._id, { result: null });
    else if (attempts.length) await ctx.db.patch(row._id, { result: { attempts } });
    else await ctx.db.delete(row._id);
  },
});

const PURGE_BATCH = 500;

export const purgeExpired = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const purged = await purgeExpiredKeys(ctx, PURGE_BATCH);
    if (purged === PURGE_BATCH) await ctx.scheduler.runAfter(0, internal.apiIdempotency.purgeExpired, {});
    return purged;
  },
});
