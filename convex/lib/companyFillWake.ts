/**
 * Ask for the workspace's blank industries, countries and employee counts to be looked up in the free company data
 * (convex/companyFill.ts). Every way a company comes in ends here: a website written to the ledger (convex/objects.ts
 * appendEntry), the end of a CRM sync (wakeHeldWrites) and new register rows (convex/records.ts clientFor).
 *
 * The request is a row of its own, apart from the fill's state, so an import's transactions never wait on a running fill.
 */
import type { MutationCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";

/** Long enough that one import's first batches share a run. */
const SOON_MS = 15_000;
/** A request this late lost its run; the next one starts another. */
const LOST_MS = 10 * 60_000;
/** A start further off than this is a retry of data that could not be reached; companies that just came in don't wait for it. */
const JOIN_MS = 6 * 60_000;
export const REQUESTS_MAX = 50;
const asked = new WeakMap<MutationCtx, Set<string>>();

/** `userId`: who brought the companies in, whose role the fill keeps to; absent for a CRM sync. `full`: look at every account again. */
export async function requestCompanyFill(ctx: MutationCtx, orgId: Id<"organizations">, opts: { userId?: Id<"users">; full?: boolean; delayMs?: number } = {}) {
  const once = asked.get(ctx) ?? new Set<string>();
  asked.set(ctx, once);
  const key = `${orgId}:${opts.userId ?? ""}:${opts.full ? 1 : 0}`;
  if (once.has(key)) return;
  once.add(key);
  const now = Date.now();
  const waiting = await ctx.db.query("companyFillRequests").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(REQUESTS_MAX);
  const next = waiting.filter((r) => r.runAt > now - LOST_MS && r.runAt < now + Math.max(JOIN_MS, opts.delayMs ?? 0)).map((r) => r.runAt).sort((a, b) => a - b)[0];
  if (next !== undefined && waiting.some((r) => r.userId === opts.userId && Boolean(r.full) >= Boolean(opts.full))) return;
  const runAt = next ?? now + (opts.delayMs ?? SOON_MS);
  await ctx.db.insert("companyFillRequests", { orgId, runAt, ...(opts.userId ? { userId: opts.userId } : {}), ...(opts.full ? { full: true } : {}) });
  if (next === undefined) await ctx.scheduler.runAfter(runAt - now, internal.companyFill.start, { orgId });
}
