import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, type ActionCtx, type QueryCtx } from "./_generated/server";
import { reviewGroups } from "./duplicates";
import { narrowsReads } from "./lib/access";
import { importOf } from "./lib/csvImportJob";
import { fillStatus } from "./lib/fillRecovery";
import { visibleIds } from "./lib/scopedRecordClient";
import { callerClient, requireCaller, type ActionCaller } from "./records";
import { PLAN_DROPPED } from "./lib/tam/investigation";
import { MAP_STOPPED } from "./tamInvestigations";

const day = 86_400_000;
const limit = 5_000;
const args = { orgId: v.id("organizations"), at: v.number(), cursor: v.union(v.null(), v.string()) };
const options = (cursor: string | null) => ({ cursor, numItems: 200, maximumBytesRead: 4_000_000 });

async function outcome(ctx: QueryCtx, job: Doc<"backgroundJobs">) {
  // Approving a staged fill creates a second job. CSV uploads also share this job kind.
  if (importOf(job) || job.phases.some(p => p.key === "add")) return null;
  const { status, retryAt, detail } = fillStatus(job);
  if (retryAt !== undefined) return null;
  const c = job.counters;
  const stopped = c?.stoppedByUser || detail === MAP_STOPPED || detail === PLAN_DROPPED;
  if (status === "failed") return stopped ? "stopped" : "failed";
  if (status !== "completed") return null;
  const staged = await ctx.db.query("stagedRuns").withIndex("by_jobId", q => q.eq("jobId", job._id)).unique();
  const counts = staged?.newRows;
  const found = counts ? counts.accounts || counts.contacts : c?.people || c?.accounts ||
    staged?.approval?.accounts || staged?.approval?.contacts || job.phases.some(p => p.key === "find" && p.count);
  if (found || counts || c?.accounts !== undefined || c?.people !== undefined) {
    if (!found && stopped) return "stopped";
    if (!found && !counts && c?.accounts === undefined) return "unsaved";
    return { found: !!found, retried: !!c?.fillAttempt };
  }
  const market = await ctx.db.query("tamInvestigations").withIndex("by_jobId", q => q.eq("jobId", job._id)).unique();
  // A map whose plan had nothing to read searched nothing.
  if (market?.orgId === job.orgId && !stopped && !market.plan.sources.length) return null;
  if (market?.orgId === job.orgId) return !market.counts.kept && stopped ? "stopped" : { found: !!market.counts.kept, retried: false };
  const company = await ctx.db.query("companyPeopleRuns").withIndex("by_jobId", q => q.eq("jobId", job._id)).unique();
  return company?.orgId === job.orgId ? { found: !!company.people.length, retried: false } : "unsaved";
}

export const importsPage = internalQuery({
  args, handler: async (ctx, { orgId, at, cursor }) => {
    const p = await ctx.db.query("backgroundJobs").withIndex("by_orgId_kind_completedAt", q =>
      q.eq("orgId", orgId).eq("kind", "contact_sweep").gte("completedAt", at - 30 * day).lte("completedAt", at)).paginate(options(cursor));
    return { ...p, page: await Promise.all(p.page.map(job => outcome(ctx, job))) };
  },
});

export const checksPage = internalQuery({
  args, handler: async (ctx, { orgId, at, cursor }) => {
    const p = await ctx.db.query("employmentChecks").withIndex("by_orgId_at", q =>
      q.eq("orgId", orgId).gte("at", at - 90 * day).lte("at", at)).paginate(options(cursor));
    return { ...p, page: p.page.map(r => r.phase === "done" && r.result ? r.contactId : null) };
  },
});

export const mergesPage = internalQuery({
  args, handler: async (ctx, { orgId, at, cursor }) => {
    const p = await ctx.db.query("recordMerges").withIndex("by_orgId_mergedAt", q =>
      q.eq("orgId", orgId).gte("mergedAt", at - 30 * day).lte("mergedAt", at)).paginate(options(cursor));
    return { ...p, page: p.page.map(r => r.undoneAt !== undefined && r.undoneAt <= at) };
  },
});

async function scan<T>(load: (cursor: string | null) => Promise<{ page: T[]; continueCursor: string; isDone: boolean }>) {
  const rows: T[] = [];
  let cursor: string | null = null;
  for (;;) {
    const p = await load(cursor);
    rows.push(...p.page);
    if (rows.length > limit) return { moreThan: limit };
    if (p.isDone) return rows;
    cursor = p.continueCursor;
  }
}

async function section<T>(work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 8000); });
  return Promise.race([work, timeout]).catch(() => null).finally(() => clearTimeout(timer));
}

type Limited = { moreThan: number };
type Groups = { count: number; exact: boolean };
type Health = {
  at: number;
  imports: { found: number; empty: number; failed: number; stopped: number; retried: number; unsaved: number } | Limited | null;
  checks: { active: number; checked: number } | Limited | null;
  emails: { total: number; verified: number } | null;
  duplicates: { people: Groups; companies: Groups; merges: { total: number; undone: number } | Limited } | null;
};

async function countHealth(ctx: ActionCtx, caller: ActionCaller): Promise<Health> {
  const client = callerClient(ctx, caller);
  const orgId = caller.orgId as Id<"organizations">;
  const at = Date.now();
  const window = { orgId, at };
  async function fills() {
    const rows = await scan(cursor => ctx.runQuery(internal.dataHealth.importsPage, { ...window, cursor }));
    if (!Array.isArray(rows)) return rows;
    const counts = { found: 0, empty: 0, failed: 0, stopped: 0, retried: 0, unsaved: 0 };
    for (const row of rows) {
      if (typeof row === "string") counts[row]++;
      else if (row) {
        counts[row.found ? "found" : "empty"]++;
        if (row.retried) counts.retried++;
      }
    }
    return counts;
  }
  async function employment() {
    const rows = await scan(cursor => ctx.runQuery(internal.dataHealth.checksPage, { ...window, cursor }));
    if (!Array.isArray(rows)) return rows;
    const people = await client.listRegister(orgId, "contact", { fields: [], limit: 1 });
    const checked = await visibleIds(client, orgId, "contact", rows.flatMap(id => id ?? []));
    return { active: people.total, checked: checked.size };
  }
  async function workEmails() {
    const keys = await ctx.runQuery(internal.icpFills.activeKeys, { orgId });
    if (!keys.length) return { total: 0, verified: 0 };
    const filter = [{ field: "accountIcpIds", op: "hasAny" as const, value: keys }];
    const [all, verified] = await client.listBatch(orgId, [
      { kind: "register", object: "contact", body: { fields: [], limit: 1, filter } },
      { kind: "register", object: "contact", body: { fields: [], limit: 1, filter: [...filter,
        { field: "email", op: "notEmpty" }, { field: "emailStatus", op: "eq", value: "valid" }] } },
    ]);
    return { total: all.total, verified: verified.total };
  }
  async function groups(object: "account" | "contact") {
    const { count, exact } = await reviewGroups(ctx, caller, object);
    return { count, exact };
  }
  async function cleanup() {
    const [people, companies, rows] = await Promise.all([groups("contact"), groups("account"),
      scan(cursor => ctx.runQuery(internal.dataHealth.mergesPage, { ...window, cursor }))]);
    const merges = Array.isArray(rows) ? { total: rows.length, undone: rows.filter(Boolean).length } : rows;
    return { people, companies, merges };
  }
  const [imports, checks, emails, duplicates] = await Promise.all([
    section(fills()), section(employment()), section(workEmails()), section(cleanup()),
  ]);
  return { at, imports, checks, emails, duplicates };
}

export const read = action({
  args: {},
  handler: async (ctx): Promise<Health | null> => {
    const caller = await requireCaller(ctx, { read: true });
    return narrowsReads(caller.access) ? null : countHealth(ctx, caller);
  },
});
