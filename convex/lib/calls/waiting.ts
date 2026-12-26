import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";

/** Read of each sort at once, at most. */
const EACH_MAX = 500;

/**
 * A member's suggestions that wait, for the list (callSuggestions.mine) and its counts (conversationExtract.findings).
 * A mailbox lists hundreds of people in whatever order their threads came up, so of those it is the ones spoken with
 * last. What meetings, deals and plan reads suggest has no such time: the ones added last, which a long mailbox list
 * never pushes out. `more`: others wait beyond these.
 */
export async function waitingSuggestions(ctx: QueryCtx, user: Doc<"users">): Promise<{ rows: Doc<"callSuggestions">[]; more: boolean }> {
  const [added, spoken] = await Promise.all([
    ctx.db.query("callSuggestions").withIndex("by_orgId_and_userId_and_status_and_spoke_at", (q) => q.eq("orgId", user.orgId).eq("userId", user._id).eq("status", "pending").eq("spoke.at", undefined)).order("desc").take(EACH_MAX),
    ctx.db.query("callSuggestions").withIndex("by_orgId_and_userId_and_status_and_spoke_at", (q) => q.eq("orgId", user.orgId).eq("userId", user._id).eq("status", "pending").gte("spoke.at", 0)).order("desc").take(EACH_MAX),
  ]);
  return { rows: [...added.reverse(), ...spoken], more: added.length >= EACH_MAX || spoken.length >= EACH_MAX };
}
