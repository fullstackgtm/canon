/**
 * What a CRM holds that its sync leaves out: Salesforce's leads (docs/salesforce-leads.md), calls, meetings, notes, emails, tasks and the people on each deal.
 * Connecting brings it in after the first sync, and each later sync brings what changed (convex/crmHistory.ts). What is
 * kept of the last read is on the connection (`integrations.historyRead`); the runs are the Import page's own.
 */
import { v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { HISTORY_OBJECTS, LEAD } from "../../engine/src/sync/salesforceImport/objects.ts";

export type CrmProvider = "hubspot" | "salesforce";
export const crmProvider = v.union(v.literal("hubspot"), v.literal("salesforce"));

/** The import objects that are history: a run that brings all of them has read it. One without leads has too: they are asked for by their own mark (HistoryRead `leads`). */
export const HISTORY: Record<CrmProvider, readonly string[]> = { hubspot: ["links", "engagements"], salesforce: HISTORY_OBJECTS };
export const bringsHistory = (provider: CrmProvider, objects: readonly string[] | undefined) => HISTORY[provider].every((o) => o === LEAD || !objects || objects.includes(o));

/** Which old leads a read takes: `all`, or those since `openSince` with `left` staying in Salesforce, as the read before settled. */
export const leadsAsked = v.object({ all: v.optional(v.boolean()), openSince: v.optional(v.number()), left: v.optional(v.number()) });

export const historyRead = v.object({
  /** Changes in the CRM up to here are in. */
  through: v.number(),
  /** When the last read of everything started. */
  fullAt: v.number(),
  finishedAt: v.number(),
  /** Records the history names that Canon did not have when it was read, since the last read of everything. */
  missed: v.number(),
  /** Parts the connection may not read. */
  skipped: v.array(v.string()),
  /** Salesforce's leads, once they were read: how many came in, and how many older than `openSince` stayed there. */
  leads: v.optional(v.object({ came: v.number(), left: v.number(), openSince: v.optional(v.number()) })),
});
export type HistoryRead = Infer<typeof historyRead>;

/** A CRM's search can list a change some minutes late. */
const OVERLAP_MS = 10 * 60_000;
/** What was about a record Canon had not got yet is read again with everything, this often at most. */
const REREAD_MS = 6 * 24 * 60 * 60_000;

/** What the next read takes: everything, or what changed `since`, with the parts in `whole` read from the start. */
export type HistoryPlan = { since?: number; whole: string[] };
export function planHistory(read: HistoryRead | undefined, now: number, provider: CrmProvider = "hubspot"): HistoryPlan {
  // A connection from before leads came in reads everything once more, for the leads and what was logged on them.
  if (provider === "salesforce" && read && !read.leads && !read.skipped.includes(LEAD)) return { whole: [] };
  if (!read || (read.missed > 0 && now - read.fullAt > REREAD_MS)) return { whole: [] };
  return { since: read.through - OVERLAP_MS, whole: read.skipped };
}

/** The leads one read took: `whole`, every one it was to take; else those that changed, `created` of them new to Canon. */
export type LeadsRead = { whole: boolean; came: number; created: number; left: number; openSince?: number };
const leadsAfter = (before: HistoryRead | undefined, run: LeadsRead | undefined) => {
  if (!run) return before?.leads ? { leads: before.leads } : {};
  if (!run.whole && before?.leads) return { leads: { ...before.leads, came: before.leads.came + run.created } };
  return { leads: { came: run.came, left: run.left, ...(run.openSince !== undefined ? { openSince: run.openSince } : {}) } };
};

/** What is known once a read finishes. A read of changes keeps what the one before it left out, unless it took that part itself. */
export function readAfter(before: HistoryRead | undefined, run: { startedAt: number; since?: number; whole?: readonly string[]; missed?: number; skipped: readonly string[]; leads?: LeadsRead }, now: number): HistoryRead {
  const missed = run.missed ?? 0;
  const leads = leadsAfter(before, run.leads);
  if (run.since === undefined || !before) return { through: run.startedAt, fullAt: run.startedAt, finishedAt: now, missed, skipped: [...run.skipped], ...leads };
  const stillOut = before.skipped.filter((s) => !run.whole?.includes(s));
  return { through: run.startedAt, fullAt: before.fullAt, finishedAt: now, missed: before.missed + missed, skipped: [...new Set([...stillOut, ...run.skipped])], ...leads };
}

export const crmConnection = (ctx: QueryCtx, orgId: Id<"organizations">, provider: CrmProvider) =>
  ctx.db.query("integrations").withIndex("by_orgId_provider", (q) => q.eq("orgId", orgId).eq("provider", provider)).first();

/** Whether the CRM a run started on is still the one connected: another portal's records must not come in as this one's. */
export const sameCrm = (connection: Doc<"integrations"> | null, startedAt: number) => connection?.isActive === true && (connection.connectedAt ?? 0) <= startedAt;

/** What a run says when its CRM was disconnected or replaced while it ran. */
export const CRM_CHANGED = "The connection changed since this import started. Start it again.";

/** Record a finished read, whichever page started it. The person who ran one by hand is who later syncs bring changes for. */
export async function historyFinished(ctx: MutationCtx, provider: CrmProvider, run: { orgId: Id<"organizations">; startedBy?: Id<"users"> } & Parameters<typeof readAfter>[1]) {
  const connection = await crmConnection(ctx, run.orgId, provider);
  if (!connection || !sameCrm(connection, run.startedAt)) return;
  await ctx.db.patch(connection._id, {
    historyRead: readAfter(connection.historyRead, run, Date.now()),
    ...(!connection.historyBy && run.startedBy ? { historyBy: run.startedBy } : {}),
  });
}

/**
 * What a connect or reconnect changes: whoever connects is who the history comes in for, and another portal's was
 * another's. `same` is the connection when it is to the same portal. Connecting again can allow the files that notes
 * name, which OAuth does not say, so everything is read once more.
 */
export const connectHistory = (userId: Id<"users">, same: Doc<"integrations"> | null) => {
  const read = same?.historyRead;
  return { historyBy: userId, historyRead: read?.skipped.includes("files") ? { ...read, fullAt: 0, missed: Math.max(read.missed, 1) } : read };
};
