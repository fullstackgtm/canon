/**
 * The key a self-hosted workspace searches treg with, saved in the app by its admin, for an install that sets no
 * TREG_TOKEN. It is kept like Deepline's (deepline.ts): encrypted on the workspace's `integrations` row, decrypted only
 * inside actions, never returned. lib/providers/key.ts is where a search reads it. The hosted app offers none of this.
 */
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { agentClientOf, getCurrentUser } from "./lib";
import { isSelfHost } from "./lib/integrationsAvailable";
import { installTregKey, maySaveKey, savedTregKey, savedTregRow } from "./lib/providers/key";
import { tryTregKey } from "./lib/providers/treg";
import { NO_CREDENTIAL } from "./lib/sealed";
import { encryptForStorage } from "./lib/tokenHelpers";
import { TregRefusal, TregTransportError } from "./lib/treg";
import { admitCaller, callerOf, requireCaller } from "./records";

const ADMIN_ONLY = "Only an admin of a self-hosted workspace can save this key.";
const PERSON_ONLY = "Only a person can change this key, in Canon itself.";

/** The workspace's saved key, still encrypted; null when there is none. */
export const sealed = internalQuery({
  args: { orgId: v.string() },
  handler: (ctx, args) => savedTregKey(ctx, args.orgId),
});

/** Where this workspace's search key comes from, and whether the viewer may save one. Never the key. Null on the hosted app. */
export const status = query({
  args: {},
  handler: async (ctx): Promise<{ from: "install" | "workspace" | null; savedAt: number | null; maySave: boolean } | null> => {
    const user = await getCurrentUser(ctx);
    if (!user || !isSelfHost()) return null;
    const savedAt = (await savedTregKey(ctx, user.orgId))?.savedAt ?? null;
    return { from: installTregKey() ? "install" : savedAt ? "workspace" : null, savedAt, maySave: maySaveKey(user) };
  },
});

export const store = internalMutation({
  args: { key: v.string() },
  handler: async (ctx, args) => {
    // Asked again here: the key was tried in between, and the caller may have lost the role meanwhile.
    const caller = admitCaller(await callerOf(ctx));
    if (!maySaveKey(caller)) throw new ConvexError(ADMIN_ONLY);
    const orgId = caller.orgId as Id<"organizations">;
    const now = Date.now();
    const saved = { accessToken: await encryptForStorage(args.key), isActive: true, connectedBy: caller.userId as Id<"users">, connectedAt: now, updatedAt: now };
    const row = await savedTregRow(ctx.db, orgId);
    if (row) await ctx.db.patch(row._id, saved);
    else await ctx.db.insert("integrations", { orgId, provider: "treg", refreshToken: NO_CREDENTIAL, createdAt: now, ...saved });
  },
});

/** What treg said about a key that can't be used, in words an admin can act on. Null when the key is good and treg is only busy. */
function problemWith(error: unknown): string | null {
  // lib/treg.ts throws this only for a key treg doesn't know.
  if (error instanceof ConvexError) return "treg didn't accept this key. Copy the whole key from treg again, then try once more.";
  if (error instanceof TregTransportError) return "Canon couldn't reach treg.to. Check that this server can reach the internet, then try again.";
  if (!(error instanceof TregRefusal)) return "treg didn't give a proper answer. Try again in a few minutes.";
  if (error.code === "insufficient_balance" || error.code === "funds_required") {
    return "treg knows this key, but its account has no credit, and treg won't answer without some. Add credit at treg.to, then try again.";
  }
  if (error.code === "not_free" || error.noFreeAllowance) return "treg wants to charge for this search now, so Canon left it off.";
  return error.temporary ? null : "treg refused this key. Check its limits at treg.to, then try again.";
}

/** Save the workspace's treg key once a real, free search with it has worked. */
export const save = action({
  args: { key: v.string() },
  handler: async (ctx, args): Promise<{ busy: boolean }> => {
    if (await agentClientOf(ctx)) throw new ConvexError(PERSON_ONLY);
    const caller = await requireCaller(ctx);
    if (!maySaveKey(caller)) throw new ConvexError(installTregKey() ? "Whoever runs this Canon has already set its data key." : ADMIN_ONLY);
    const key = args.key.trim();
    if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new ConvexError("That isn't a treg key. Copy the whole key from treg, with no spaces.");
    let busy = false;
    try {
      await tryTregKey(key, caller.orgId);
    } catch (error) {
      const problem = problemWith(error);
      if (problem) throw new ConvexError(`${problem} Nothing was saved.`);
      busy = true;
    }
    await ctx.runMutation(internal.dataKey.store, { key });
    return { busy };
  },
});

/** Drop the saved key. Searches stop at their next call. */
export const remove = mutation({
  args: {},
  handler: async (ctx) => {
    if (await agentClientOf(ctx)) throw new ConvexError(PERSON_ONLY);
    const caller = admitCaller(await callerOf(ctx));
    if (!isSelfHost() || caller.role !== "admin") throw new ConvexError(ADMIN_ONLY);
    const row = await savedTregRow(ctx.db, caller.orgId);
    if (row) await ctx.db.patch(row._id, { isActive: false, accessToken: NO_CREDENTIAL, updatedAt: Date.now() });
  },
});
