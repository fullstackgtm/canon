/** A CSV import as its background job records it: what it wrote, and whether its records are all saved. */
import type { Doc } from "../_generated/dataModel";

type Job = Doc<"backgroundJobs">;

/** What a CSV import wrote, or null for any other job. Imports queued before csvObject have only a rows phase. */
export function importOf(job: Job): { object?: string } | null {
  if (job.csvObject) return { object: job.csvObject };
  if (job.kind !== "contact_sweep" || job.userId || !job.phases.some((p) => p.key === "rows")) return null;
  return { object: job.href === "/dashboard/deals" ? "deal" : undefined };
}

export const LISTS_UPDATING = "Updating record lists…";
export const LISTS_BEHIND = "Record lists may still be updating. Refresh the list in a moment. No need to import again.";
/** When a job still waiting for the record lists is closed. Its import waits at most 30 seconds, then records its outcome itself. */
export const LISTS_CLOSE_MS = 90_000;

/** Whether every record of a running import is saved: it adds its sync phase only then, before it waits for the record lists. */
export const importSaved = (job: Job) => job.status === "processing" && importOf(job) !== null && job.phases.some((p) => p.key === "sync");
/**
 * No action runs longer than ten minutes, so one that is still waiting after that is dead. Its close (closeAbandoned) comes
 * long before; only a job left waiting by a version that scheduled none reaches this.
 */
export const JOB_STALL_MS = 10 * 60_000;
export const importAbandoned = (job: Job, now: number) => importSaved(job) && now - job.updatedAt > JOB_STALL_MS;
/** The outcome of an import whose action died while it waited: its records are saved, its lists unconfirmed. */
export const abandonedOutcome = (job: Job) => ({
  status: "completed" as const,
  detail: job.detail?.replace(LISTS_UPDATING, LISTS_BEHIND) ?? LISTS_BEHIND,
  phases: job.phases.map((p) => (p.key === "sync" ? { ...p, status: "failed" as const } : p)),
});
