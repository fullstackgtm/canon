import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";

/**
 * Call before a save that may give accounts to someone, and call what it answers with the ids that saved: their new owner
 * is told once for all of them (convex/accountHandovers.ts). It does nothing when the save sets no account's owner.
 * `tell` is false for an Undo. The notice is extra: a failed one is logged, since the accounts are already saved.
 */
export async function handingOver(
  ctx: ActionCtx, caller: { orgId: string; userId: string }, a: { object: string; ids: readonly string[]; values?: Record<string, unknown>; tell: boolean },
): Promise<(saved: readonly string[]) => Promise<void>> {
  const owner = a.values?.ownerId;
  if (a.object !== "account" || !a.ids.length || (typeof owner !== "string" && owner !== null)) return async () => {};
  const ownerId = owner || null;
  const orgId = caller.orgId as Id<"organizations">;
  const failed = (cause: unknown) => { console.warn(`account hand-over notice: ${cause instanceof Error ? cause.message.slice(0, 200) : cause}`); return null; };
  const was = await ctx.runQuery(internal.accountHandovers.owners, { orgId, ids: [...a.ids] }).catch(failed);
  return async (saved) => {
    const accounts = a.ids.flatMap((id, i) => (saved.includes(id) && was?.[i] && was[i].was !== ownerId ? [was[i]] : []));
    if (accounts.length) await ctx.runMutation(internal.accountHandovers.moved, { orgId, byId: caller.userId as Id<"users">, ownerId, tell: a.tell, accounts }).catch(failed);
  };
}
