import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { cancelRetry } from "./fillRecovery";
import { requireUser } from "../lib";
import { can, refusal } from "./capabilities";
import { ConvexError } from "convex/values";

export function mayStopPopulation(user: Awaited<ReturnType<typeof requireUser>>, job: Doc<"backgroundJobs">) {
  return can(user, "strategy.edit") || (job.fillStarter === user._id && can(user, "imports.run"));
}

export async function stopPopulation(ctx: MutationCtx, args: { jobId: Id<"backgroundJobs"> }) {
  const user = await requireUser(ctx);
  const job = await ctx.db.get(args.jobId);
  if (!job || job.orgId !== user.orgId || job.counters?.pending === undefined) throw new Error("No such population");
  if (!mayStopPopulation(user, job)) throw new ConvexError(refusal("imports.run"));
  if (job.status === "failed" && job.fillPlan?.retryAt) {
    await cancelRetry(ctx, job);
    return null;
  }
  if (job.status !== "processing" || job.counters.stoppedByUser) return { stopped: false } as const;
  await ctx.db.patch(args.jobId, { fillKey: undefined, counters: { ...job.counters, stopped: 1, stoppedByUser: 1 }, detail: "Stopping…", updatedAt: Date.now() });
  await ctx.scheduler.runAfter(0, internal.populateActions.settleStopped, { jobId: args.jobId });
  return null;
}
