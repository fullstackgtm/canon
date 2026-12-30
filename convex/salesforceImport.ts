/**
 * Phase 1b workstream B: Salesforce Bulk API 2.0 import into the record
 * service.
 *
 * `start` (admin/manager) creates an sfImportJobs row and schedules `run`.
 * `run` fetches the org token only through
 * internal.salesforceActions.getOrgAccessToken, imports chunk by chunk with
 * idempotency keys `sf-import:{orgId}:{object}:{bulkJobId}:{chunkIndex}`,
 * checkpoints after every chunk, and reschedules itself after RUN_SLICE_MS so
 * no action approaches the 10-minute limit. Only sfImportJobs is written.
 */
import { can, refusal } from "./lib/capabilities";
import { requestCompanyFill } from "./lib/companyFillWake";
import { ConvexError, v } from "convex/values";
import { requireWritableAgent } from "./agentIdentityData";
import { action, internalAction, internalMutation, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { rehearseArg, trialCtx } from "./lib/rehearsal";
import { bulkWaker } from "./lib/heldWakes";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser } from "./lib";
import { accessFor } from "./permissions";
import { narrowsReads } from "./lib/access";
import { clientFor, registerReadOf, waitForProjector, type ActionCaller } from "./records";
import { KEPT_APART, mergeAs } from "./recordMerges";
import { batchKey } from "./lib/peopleSources";
import { chunk } from "./lib/collections";
import { rowsById } from "./associations";
import { crmRegister } from "./crmCompanies";
import { bringsHistory, CRM_CHANGED, HISTORY, historyFinished } from "./lib/crmHistory";
import { OWNERS_CAP, REJECTED_SAMPLE_CAP, RUN_SLICE_MS, compact, mergeOwners, objectStateValidator, ownerTallyValidator, rejectedRowValidator } from "./lib/sfImportMapping";
import { LEAD } from "../engine/src/sync/salesforceImport/objects.ts";
import { twinFetch } from "./lib/twins";
import { planObjects, runImport } from "../engine/src/sync/salesforceImport/engine.ts";
import { httpSink } from "../engine/src/sync/salesforceImport/sinks.ts";
import type { CanonSink, ImportSink, LeadImport, ObjectImportState, OwnerTally, SfConn, UpsertResult } from "../engine/src/sync/salesforceImport/contracts.ts";

const SF_API_VERSION = "60.0";
const PAGE = 100;

// ───────────────────────────── Caller scope ─────────────────────────────

export const importCaller = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    return { orgId: user.orgId, userId: user._id, role: user.role as string, ...(user.capabilities ? { capabilities: user.capabilities } : {}) };
  },
});

/**
 * The reader of an import job: its org, and whether they see the whole
 * workspace. A rejected row names a record; only a role that sees every record
 * is shown them (CP14), anyone else the counts.
 */
async function readerOf(ctx: QueryCtx): Promise<{ orgId: Id<"organizations">; whole: boolean } | null> {
  const user = await getCurrentUser(ctx);
  if (!user) return null;
  const access = await accessFor(ctx, user);
  return { orgId: user.orgId, whole: !narrowsReads(access) && !access.preview };
}

// ───────────────────────────── Public API ─────────────────────────────

export const start = action({
  args: { objects: v.optional(v.array(v.string())), ...rehearseArg },
  handler: async (real, { rehearse, ...args }): Promise<{ jobId: Id<"sfImportJobs"> }> => {
    const ctx = trialCtx(real, rehearse);
    await requireWritableAgent(ctx);
    const caller = await ctx.runQuery(internal.salesforceImport.importCaller, {});
    if (!caller) throw new ConvexError("Not authenticated");
    if (!can(caller, "imports.run")) throw new ConvexError(refusal("imports.run"));
    await ctx.runQuery(internal.permissions.requireUnrestrictedCaller, { what: "the Salesforce import" });
    const integration = await ctx.runQuery(internal.salesforce.getIntegration, { orgId: caller.orgId });
    if (!integration || !integration.isActive) throw new ConvexError("Connect Salesforce before importing");
    const jobId = await ctx.runMutation(internal.salesforceImport.createJob, { orgId: caller.orgId, startedBy: caller.userId, objects: args.objects });
    return { jobId };
  },
});

/** The objects an import would bring across, with Salesforce's count of each. Reads Salesforce only. */
export const preview = action({
  args: {},
  handler: async (ctx): Promise<Array<{ apiName: string; sfTotal: number }>> => {
    const caller = await ctx.runQuery(internal.salesforceImport.importCaller, {});
    if (!caller) throw new ConvexError("Not authenticated");
    if (!can(caller, "imports.run")) throw new ConvexError(refusal("imports.run"));
    const objects = await planObjects(await connFor(ctx, caller.orgId));
    return objects.map(({ apiName, sfTotal }) => ({ apiName, sfTotal }));
  },
});

const SPOT_OBJECTS = ["Account", "Contact", "Lead", "Opportunity", "Task", "Event", "Note", "ContentDocument"] as const;

/**
 * What Canon holds for up to 100 Salesforce records of one object, found by
 * their Salesforce ids the way a person would find them (the register's sfId,
 * a lead's own id, the deal's CRM id), for the 50-record spot check (scripts/sf-spot-check.ts).
 * Read-only; admins and managers.
 */
export const spotCheck = action({
  args: { object: v.union(...SPOT_OBJECTS.map((o) => v.literal(o))), sfIds: v.array(v.string()) },
  handler: async (ctx, args): Promise<{ records: unknown[]; unmappedOwners: string[]; reportedFailures: string[] }> => {
    const caller = await ctx.runQuery(internal.salesforceImport.importCaller, {});
    if (!caller) throw new ConvexError("Not authenticated");
    if (!can(caller, "imports.run")) throw new ConvexError(refusal("imports.run"));
    await ctx.runQuery(internal.permissions.requireUnrestrictedCaller, { what: "the import spot check" });
    const orgId = caller.orgId;
    const sfIds = args.sfIds.slice(0, 100);
    const job = await ctx.runQuery(internal.salesforceImport.latestJobInternal, { orgId });
    const unmappedOwners = (job?.owners ?? []).filter((o) => !o.memberId).map((o) => o.sfUserId);
    const asked = new Set(sfIds);
    const reportedFailures = (job?.rejectedSample ?? []).flatMap((r) => (r.sfId && asked.has(r.sfId) ? [r.sfId] : []));
    const members = await ctx.runQuery(internal.salesforceImport.memberEmails, { orgId });
    const emailOf = (id: string | undefined | null) => (id ? members[id] ?? null : null);
    const rs = recordServiceReader(orgId);
    const domainOf = async (accountId: string | undefined) => (accountId ? ((await rs("accounts/get", { id: accountId }))?.account?.domain ?? null) : null);
    if (args.object === "Opportunity") {
      const deals = await ctx.runQuery(internal.salesforceImportCanon.dealsForSpotCheck, { orgId, sfIds });
      const records = [];
      for (const d of deals) {
        if (!d.found) { records.push(d); continue; }
        const contacts = await rowsById(clientFor(ctx), orgId, "contact", d.roles.map((r) => r.contactId));
        const roles = await Promise.all(d.roles.map(async (r) => ({ label: r.label, contactSfId: (await rs("contacts/get", { id: r.contactId }))?.contact?.sfId ?? null, email: contacts.get(r.contactId)?.values.email ?? null })));
        records.push({ ...d, deal: { ...d.deal, companyDomain: await domainOf(d.deal.companyId ?? undefined) }, roles });
      }
      return { records, unmappedOwners, reportedFailures };
    }
    if (args.object !== "Account" && args.object !== "Contact" && args.object !== "Lead") {
      // Activities name their targets by Canon id; the check compares Salesforce ids, so each target is named by the one it came from.
      const activities = await ctx.runQuery(internal.salesforceImportCanon.activitiesForSpotCheck, { orgId, sfIds });
      const sfIdOf = async (id: string) => {
        if (id.startsWith("acc_")) return (await rs("accounts/get", { id }))?.account?.sfId ?? null;
        if (id.startsWith("con_")) return (await rs("contacts/get", { id }))?.contact?.sfId ?? null;
        return ctx.runQuery(internal.salesforceImport.dealCrmIdOfStream, { orgId, streamId: id });
      };
      const records = [];
      for (const a of activities) records.push(a.found ? { ...a, targetSfIds: await Promise.all(a.targets.map(sfIdOf)) } : a);
      return { records, unmappedOwners, reportedFailures: [...reportedFailures, ...activities.flatMap((a) => ("own" in a ? [a.sfId] : []))] };
    }
    const records = [];
    const leads = args.object === "Lead" ? await crmRegister(ctx, clientFor(ctx), { orgId, provider: "salesforce" }, AbortSignal.timeout(60_000))("lead", sfIds) : null;
    for (const sfId of sfIds) {
      if (args.object === "Account") {
        const row = (await rs("accounts/list", { filter: { sfId }, limit: 1 }))?.rows?.[0];
        records.push(row
          ? { sfId, found: true, account: { name: row.name, domain: row.domain, industry: row.industry ?? null, employees: row.employees ?? null, country: row.country ?? null, ownerEmail: emailOf(row.ownerId) } }
          : { sfId, found: false });
      } else {
        const leadId = leads?.get(sfId)?.id;
        const row = leads ? leadId && (await rs("contacts/get", { id: leadId }))?.contact : (await rs("contacts/list", { filter: { sfId }, limit: 1 }))?.rows?.[0];
        records.push(row
          ? { sfId, found: true, contact: { fullName: row.fullName, email: row.email ?? null, title: row.title ?? null, companyDomain: await domainOf(row.accountId) } }
          : { sfId, found: false });
      }
    }
    return { records, unmappedOwners, reportedFailures };
  },
});

/** The Salesforce id of the deal a stream projects, if it came from Salesforce. */
export const dealCrmIdOfStream = internalQuery({
  args: { orgId: v.id("organizations"), streamId: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("canonEntities", args.streamId);
    const entity = id ? await ctx.db.get(id) : null;
    const dealId = entity?.orgId === args.orgId && entity.projectionTable === "deals" ? ctx.db.normalizeId("deals", entity.projectionId) : null;
    return dealId ? ((await ctx.db.get(dealId))?.crmId ?? null) : null;
  },
});

export const latestJobInternal = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: (ctx, args) => latestImport(ctx, args.orgId),
});

/** Each member's email by user id. */
export const memberEmails = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) => {
    const users = await ctx.db.query("users").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).take(2000);
    return Object.fromEntries(users.map((u) => [u._id as string, u.email]));
  },
});

/** Read routes of the record service that the Convex record client does not type (sfId filters, raw rows). */
function recordServiceReader(ws: string) {
  const url = process.env.RECORD_SERVICE_URL;
  const token = process.env.RECORD_SERVICE_TOKEN;
  if (!url || !token) throw new ConvexError("The spot check needs the record service (RECORD_SERVICE_URL)");
  return async (path: string, body: unknown): Promise<any> => {
    const res = await fetch(`${url.replace(/\/$/, "")}/v1/workspaces/${encodeURIComponent(ws)}/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "X-Workspace-Id": ws, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`record service ${path} failed: ${res.status}`);
    return res.json();
  };
}

export const get = query({
  args: { jobId: v.id("sfImportJobs") },
  handler: async (ctx, args) => {
    const reader = await readerOf(ctx);
    const job = await ctx.db.get(args.jobId);
    if (!reader || !job || job.orgId !== reader.orgId) return null;
    return publicJob(job, reader.whole);
  },
});

export const latest = query({
  args: {},
  handler: async (ctx) => {
    const reader = await readerOf(ctx);
    if (!reader) return null;
    const job = await latestImport(ctx, reader.orgId);
    return job ? publicJob(job, reader.whole) : null;
  },
});

/** Rejected rows with reasons, newest job's sample (first REJECTED_SAMPLE_CAP), paged. */
export const listRejected = query({
  args: { jobId: v.id("sfImportJobs"), cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const reader = await readerOf(ctx);
    const job = await ctx.db.get(args.jobId);
    if (!reader || !job || job.orgId !== reader.orgId) return { rows: [], nextCursor: null, total: 0, sampled: 0 };
    if (!reader.whole) return { rows: [], nextCursor: null, total: job.rejectedCount ?? job.rejectedSample.length, sampled: 0 };
    const start = Math.max(0, Number.parseInt(args.cursor ?? "0", 10) || 0);
    const rows = job.rejectedSample.slice(start, start + PAGE);
    const next = start + PAGE < job.rejectedSample.length ? String(start + PAGE) : null;
    return { rows, nextCursor: next, total: job.rejectedCount ?? job.rejectedSample.length, sampled: job.rejectedSample.length };
  },
});

function publicJob(job: Doc<"sfImportJobs">, whole: boolean) {
  return {
    _id: job._id,
    status: job.status,
    objects: job.objects.map(({ apiName, sfTotal, upserted, merged, rejected, bulkJobId, state, seen, error }) => ({ apiName, sfTotal, upserted, merged, rejected, bulkJobId, state, seen, error })),
    rejectedCount: job.rejectedCount ?? 0,
    rejectedSample: whole ? job.rejectedSample.slice(0, 20) : [],
    owners: job.owners ?? [],
    error: job.error,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

// ───────────────────────────── Internal ─────────────────────────────

/** The org's newest jobs, newest first. */
export const recentJobs = (ctx: QueryCtx, orgId: Id<"organizations">) =>
  ctx.db.query("sfImportJobs").withIndex("by_orgId_and_startedAt", (q) => q.eq("orgId", orgId)).order("desc").take(20);

/** The newest import, passing over what a sync brought since (lib/crmHistory.ts), which nobody started here. */
const latestImport = async (ctx: QueryCtx, orgId: Id<"organizations">) => (await recentJobs(ctx, orgId)).find((j) => j.history?.since === undefined) ?? null;

export const jobRunning = (job: Doc<"sfImportJobs">) => job.status === "queued" || job.status === "running";
/** An action ends within ten minutes: a job quiet for longer than this has stopped. */
export const jobStale = (job: Doc<"sfImportJobs">) => jobRunning(job) && Date.now() - (job.heartbeatAt ?? job.startedAt) >= 15 * 60_000;

/**
 * Carry on a stopped job. An object that failed is read again from its start, which changes nothing it already wrote;
 * the one it was in the middle of goes on from its last page. A step under
 * the lease before, still going, changes nothing more on the job and does not go on.
 */
export async function continueJob(ctx: MutationCtx, job: Doc<"sfImportJobs">) {
  const lease = (job.lease ?? 0) + 1;
  await ctx.db.patch(job._id, {
    lease, status: "queued", heartbeatAt: Date.now(), finishedAt: undefined, error: undefined,
    objects: job.objects.map((o) => (o.state === "failed" ? { apiName: o.apiName, sfTotal: o.sfTotal, upserted: 0, merged: 0, rejected: 0, seen: 0, chunksDone: 0, state: "pending" as const, ...(o.since !== undefined ? { since: o.since } : {}), ...(o.leads ? { leads: { ...o.leads, converted: 0, passed: 0 } } : {}) } : o)),
  });
  await ctx.scheduler.runAfter(0, internal.salesforceImport.run, { jobId: job._id, lease });
}

export const createJob = internalMutation({
  args: { orgId: v.id("organizations"), startedBy: v.optional(v.id("users")), objects: v.optional(v.array(v.string())) },
  handler: (ctx, args) => beginJob(ctx, args),
});

/** Begin a job, unless one is running. The caller has checked who asks. */
export async function beginJob(ctx: MutationCtx, args: { orgId: Id<"organizations">; startedBy?: Id<"users">; objects?: string[]; history?: Doc<"sfImportJobs">["history"] }): Promise<Id<"sfImportJobs">> {
  const [prev] = await recentJobs(ctx, args.orgId);
  const now = Date.now();
  if (prev && jobRunning(prev)) {
    if (!jobStale(prev)) throw new ConvexError(prev.history?.since === undefined ? "A Salesforce import is already running" : "Canon is bringing in what changed in Salesforce. Try again in a few minutes.");
    await ctx.db.patch(prev._id, { status: "failed", finishedAt: now, error: "Import stopped reporting progress; start a new import to retry" });
  }
  const jobId = await ctx.db.insert("sfImportJobs", {
    orgId: args.orgId,
    startedBy: args.startedBy,
    history: args.history,
    status: "queued",
    objects: [],
    requestedObjects: args.objects,
    rejectedSample: [],
    rejectedCount: 0,
    startedAt: now,
    heartbeatAt: now,
  });
  await ctx.scheduler.runAfter(0, internal.salesforceImport.run, { jobId });
  return jobId;
}

export const getJobInternal = internalQuery({
  args: { jobId: v.id("sfImportJobs") },
  handler: (ctx, args) => ctx.db.get(args.jobId),
});

export const checkpoint = internalMutation({
  args: {
    jobId: v.id("sfImportJobs"),
    lease: v.optional(v.number()),
    objects: v.array(objectStateValidator),
    rejected: v.array(rejectedRowValidator),
    owners: v.optional(v.array(ownerTallyValidator)),
    missed: v.optional(v.number()),
    status: v.optional(v.union(v.literal("running"), v.literal("done"), v.literal("failed"))),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (!job || job.status === "failed" || job.status === "done" || (job.lease ?? 0) !== (args.lease ?? 0)) return;
    const room = Math.max(0, REJECTED_SAMPLE_CAP - job.rejectedSample.length);
    const owners = args.owners?.map(({ memberId, ...o }) => {
      const id = memberId ? ctx.db.normalizeId("users", memberId) : null;
      return { ...o, ...(id ? { memberId: id } : {}) };
    });
    await ctx.db.patch(args.jobId, {
      objects: args.objects,
      heartbeatAt: Date.now(),
      ...(owners?.length ? { owners: mergeOwners(job.owners ?? [], owners, OWNERS_CAP) } : {}),
      rejectedSample: room ? [...job.rejectedSample, ...args.rejected.slice(0, room).map((r) => ({ ...r, reason: r.reason.slice(0, 300) }))] : job.rejectedSample,
      rejectedCount: (job.rejectedCount ?? 0) + args.rejected.length,
      ...(args.missed ? { missed: (job.missed ?? 0) + args.missed } : {}),
      ...(args.status ? { status: args.status } : {}),
      ...(args.error ? { error: args.error.slice(0, 500) } : {}),
      ...(args.status === "done" || args.status === "failed" ? { finishedAt: Date.now() } : {}),
    });
    // The bulk writes go straight to the record service, so nothing on the way asked to look the new companies up. A read of the history adds them only with leads.
    if ((!job.history || args.objects.some((o) => o.apiName === LEAD && o.upserted > o.merged)) && (args.status === "done" || args.status === "failed")) await requestCompanyFill(ctx, job.orgId);
    if (args.status !== "done" || !bringsHistory("salesforce", job.requestedObjects)) return;
    const read = new Map(args.objects.map((o) => [o.apiName, o]));
    const leads = read.get(LEAD);
    await historyFinished(ctx, "salesforce", {
      orgId: job.orgId, startedBy: job.startedBy, startedAt: job.startedAt, since: job.history?.since, whole: job.history?.whole, missed: (job.missed ?? 0) + (args.missed ?? 0),
      // An object the connected user can't read is left out of the plan, or done with the reason. One an import by hand left out was not asked for.
      skipped: HISTORY.salesforce.filter((o) => (read.has(o) ? read.get(o)!.error !== undefined : !job.requestedObjects || job.requestedObjects.includes(o))),
      ...(leads && leads.error === undefined ? { leads: { whole: leads.since === undefined, came: leads.upserted, created: leads.upserted - leads.merged, left: leads.leads?.left ?? 0, ...(leads.leads?.openSince !== undefined ? { openSince: leads.leads.openSince } : {}) } } : {}),
    });
    // Each sync adds a job: only the last one of changes is kept.
    if (job.history?.since !== undefined) for (const old of await recentJobs(ctx, job.orgId)) if (old._id !== job._id && old.history?.since !== undefined && !jobRunning(old)) await ctx.db.delete(old._id);
  },
});

export const run = internalAction({
  args: { jobId: v.id("sfImportJobs"), lease: v.optional(v.number()) },
  handler: async (ctx, args): Promise<null> => {
    const job = await ctx.runQuery(internal.salesforceImport.getJobInternal, { jobId: args.jobId });
    if (!job || job.status === "done" || job.status === "failed" || (job.lease ?? 0) !== (args.lease ?? 0)) return null;
    const save = (
      objects: ObjectImportState[], rejected: Array<{ object: string; sfId?: string; reason: string }>,
      extra: { status?: "running" | "done" | "failed"; error?: string; owners?: OwnerTally[]; missed?: number } = {},
    ) =>
      ctx.runMutation(internal.salesforceImport.checkpoint, {
        ...args,
        objects: objects.map((o) => compact(o)),
        rejected: rejected.map((r) => compact(r)),
        ...extra,
        ...(extra.owners ? { owners: extra.owners.map((o) => compact(o)) } : {}),
      });
    let objects = job.objects as ObjectImportState[];
    let missed = 0;
    try {
      if (!(await ctx.runQuery(internal.crmHistory.stillConnected, { orgId: job.orgId, provider: "salesforce", startedAt: job.startedAt }))) throw new Error(CRM_CHANGED);
      await save(objects, [], { status: "running" });
      const conn = await connFor(ctx, job.orgId);
      const sink = sinkFor(ctx, job.orgId);
      const wakes = bulkWaker(ctx, job.orgId);
      const canon = canonSinkFor(ctx, job, conn.instanceUrl, wakes, (n) => { missed += n; });
      if (!objects.length) {
        objects = await planObjects(conn, job.requestedObjects ?? undefined, job.history);
        await save(objects, [], { status: "running" });
      }
      const { done } = await runImport({
        conn,
        sink,
        canon,
        orgId: job.orgId,
        objects,
        deadlineAt: Date.now() + RUN_SLICE_MS,
        checkpoint: async (objs, rejected, owners) => {
          await wakes.flush().catch(() => undefined);
          const n = missed;
          await save(objs, rejected, { ...(owners ? { owners } : {}), ...(n ? { missed: n } : {}) });
          missed -= n;
        },
      }).finally(wakes.finish);
      if (!done) {
        await ctx.scheduler.runAfter(0, internal.salesforceImport.run, args);
        return null;
      }
      const failed = objects.filter((o) => o.state === "failed");
      await save(objects, [], failed.length ? { status: "failed", error: failed.map((o) => `${o.apiName}: ${o.error}`).join("; ") } : { status: "done" });
    } catch (error) {
      await ctx.runMutation(internal.salesforceImport.checkpoint, {
        ...args,
        objects: objects.map((o) => compact(o)),
        rejected: [],
        status: "failed",
        error: error instanceof Error ? error.message : "Import failed",
      });
    }
    return null;
  },
});

async function connFor(ctx: ActionCtx, orgId: Id<"organizations">): Promise<SfConn> {
  let creds = await ctx.runAction(internal.salesforceActions.getOrgAccessToken, { orgId });
  return {
    instanceUrl: creds.instanceUrl,
    apiVersion: SF_API_VERSION,
    fetchImpl: twinFetch,
    getToken: async () => creds.accessToken,
    refreshToken: async () => {
      const r = await ctx.runAction(internal.salesforceActions.refreshAccessToken, { orgId });
      creds = { ...creds, accessToken: r.accessToken };
      return r.accessToken;
    },
  };
}

/** Deals per Canon mutation: a new deal writes about 25 documents through the ledger (CP10 imports 20 rows a batch). */
const DEAL_BATCH = 20;
/** History points per deal mutation, on top of its deals. */
const HISTORY_BATCH = 60;
/** Leads per Canon mutation: a new one is a stream, its entry and its identities. */
const LEAD_BATCH = 25;
/** Activities per Canon mutation: a new one is a stream, its entry and an edge per target. */
const ACTIVITY_BATCH = 25;

/** The import's writes into Canon's own tables (convex/salesforceImportCanon.ts). */
function canonSinkFor(ctx: ActionCtx, job: Pick<Doc<"sfImportJobs">, "_id" | "orgId" | "startedBy">, instanceUrl: string, wakes: ReturnType<typeof bulkWaker>, onMissing: (n: number) => void): CanonSink {
  const { orgId } = job;
  const client = clientFor(ctx);
  const signal = AbortSignal.timeout(9 * 60_000);
  const registerIds = crmRegister(ctx, client, { orgId, provider: "salesforce" }, signal);
  const found = new Map<string, string | null>();
  /** The register ids of the accounts and people these name, which have no row in sfImportIds: the sync brought them in, or they are leads. */
  async function knownOf(sfIds: Iterable<string>): Promise<{ known?: Record<string, string> }> {
    const all = [...new Set(sfIds)];
    for (const [prefix, object] of [["001", "account"], ["003", "contact"], ["00Q", "lead"]] as const) {
      const ask = all.filter((id) => id.startsWith(prefix) && !found.has(id));
      if (!ask.length) continue;
      const ids = await registerIds(object, ask);
      for (const id of ask) found.set(id, ids.get(id)?.id ?? null);
    }
    const known = Object.fromEntries(all.flatMap((id) => { const at = found.get(id); return at ? [[id, at]] : []; }));
    return Object.keys(known).length ? { known } : {};
  }
  const rowOf = async (recordId: string) => {
    const row = await client.getContact(orgId, recordId);
    if (!row) return undefined;
    const { stream, snapshot } = registerReadOf("contact", row);
    const { updatedAt: at, phone, ownerId, lifecycleStage, leadStatus } = row;
    return { recordId, ...(stream ? { stream } : {}), ...(snapshot && "fullName" in snapshot ? { snapshot } : {}), holds: compact({ at, phone, ownerId, lifecycleStage, leadStatus }) };
  };
  /** A batch of leads, each with the register rows it may be. */
  async function placeLeads(leads: readonly LeadImport[]) {
    const wanted = await ctx.runQuery(internal.salesforceImportCanon.leadsToPlace, {
      orgId, leads: leads.map((l) => compact({ sfId: l.sfId, email: l.email, contactSfId: l.converted?.contactSfId, converted: l.converted !== undefined })),
    });
    const streams = [...new Set(wanted.flatMap((w) => [w.stream, w.contactStream].flatMap((s) => s ?? [])))];
    const ids: ReadonlyMap<string, string> = streams.length ? await client.registerIds(orgId, "contact", streams, signal) : new Map();
    const emails = [...new Set(wanted.flatMap((w) => w.email ?? []))];
    const listed = emails.length ? (await client.listRegister(orgId, "contact", { filter: [{ field: "email", op: "in", value: emails }], limit: 200 })).rows : [];
    const emailsOf = (r: (typeof listed)[number]) => [...(Array.isArray(r.values.additionalEmails) ? r.values.additionalEmails : []), r.values.email].map((e) => String(e ?? "").trim().toLowerCase());
    // Whoever has it as their own address comes before someone who has it as another.
    const byEmail = new Map([...listed.flatMap((r) => emailsOf(r).slice(0, -1).map((e) => [e, r.id] as const)), ...listed.map((r) => [emailsOf(r).at(-1)!, r.id] as const)]);
    return Promise.all(leads.map(async (lead, i) => {
      const { row: made, email, stream, contactRow, contactStream } = wanted[i];
      const holder = email ? byEmail.get(email) : stream ? ids.get(stream) : undefined;
      const [row, contact] = await Promise.all([made ?? holder, contactRow ?? (contactStream ? ids.get(contactStream) : undefined)].map((id) => (id ? rowOf(id) : undefined)));
      return { lead: compact(lead), ...(row ? { row } : {}), ...(row && !made ? { byEmail: true } : {}), ...(contact ? { contact } : {}) };
    }));
  }
  /** Join a converted lead's person into its contact's, as the member this import runs for. Why it was not done, or null. */
  async function joinLead(who: ActionCaller | null, join: { lead: string; contact: string; picks: string[] }): Promise<string | null> {
    if (!who) return "nobody this import runs for can merge people";
    const ids = await client.registerIds(orgId, "contact", [join.lead, join.contact], signal);
    const [lead, contact] = [ids.get(join.lead), ids.get(join.contact)];
    if (!lead || !contact) return "Canon is still adding them";
    try {
      await mergeAs(ctx, who, { object: "contact", survivorId: contact, loserIds: [lead], picks: Object.fromEntries(join.picks.map((f) => [f, lead])) });
      return null;
    } catch (cause) {
      if (cause instanceof ConvexError) return typeof cause.data === "string" ? cause.data : "they could not be merged";
      throw cause;
    }
  }
  /** Put people at the company their website or work email names. A company Canon has keeps what it says, and a person who has one is not moved. */
  async function leadCompanies(people: ReadonlyArray<{ lead: LeadImport; stream: string }>, ids: ReadonlyMap<string, string>) {
    const at = people.flatMap(({ lead, stream }) => (lead.domain ? [{ stream, fullName: lead.fullName, accountDomain: lead.domain, company: lead.company }] : []));
    // One the register has not made yet would be made a second time.
    const here = at.filter((p) => ids.has(p.stream));
    const accounts = [...new Map(here.map((p) => [p.accountDomain, { domain: p.accountDomain, name: p.company ?? p.accountDomain }])).values()];
    const refused = new Set<string>();
    for (const records of chunk(accounts, 1000)) {
      const out = await client.upsertAccounts(orgId, { records, source: "salesforce", idempotencyKey: batchKey(`salesforce:leads:${job._id}`, "a", records), fill: "missing" });
      for (const r of out.rejected ?? []) refused.add(records[r.index].domain);
    }
    for (const records of chunk(here.filter((p) => !refused.has(p.accountDomain)).map(({ stream, fullName, accountDomain }) => ({ stream, fullName, accountDomain })), 1000)) {
      await client.upsertContacts(orgId, { records, source: "salesforce", idempotencyKey: batchKey(`salesforce:leads:${job._id}`, "c", records), fill: "missing" });
    }
  }
  return {
    async upsertLeads(rows, scope) {
      const out = { created: 0, updated: 0, converted: 0, passed: 0, rejected: [] as Array<{ index: number; reason: string }> };
      const people: Array<{ lead: LeadImport; stream: string }> = [];
      const joins: Array<{ index: number; lead: string; contact: string; picks: string[] }> = [];
      const write = async (batch: Awaited<ReturnType<typeof placeLeads>>, at: (index: number) => number) => {
        const r = await wakes.write(() => ctx.runMutation(internal.salesforceImportCanon.upsertLeads, { orgId, hold: true, rows: batch.map((x) => ({ ...x, lead: { ...x.lead } })), ...scope }));
        for (const k of ["created", "updated", "converted", "passed"] as const) out[k] += r[k];
        onMissing(r.missed);
        out.rejected.push(...r.rejected.map((x) => ({ ...x, index: at(x.index) })));
        people.push(...r.people.map((p) => ({ lead: rows[at(p.index)], stream: p.stream as string })));
        return r.join.map((j) => ({ ...j, index: at(j.index) }));
      };
      for (let i = 0; i < rows.length; i += LEAD_BATCH) joins.push(...await write(await placeLeads(rows.slice(i, i + LEAD_BATCH)), (index) => index + i));
      if (people.length || joins.length) {
        // The register has a person once it has read them off the ledger.
        await waitForProjector(ctx, client, orgId, signal);
        const ids = await client.registerIds(orgId, "contact", [...new Set(people.map((p) => p.stream))], signal);
        for (const batch of chunk([...ids], 200)) await ctx.runMutation(internal.salesforceImportCanon.rowsOfLeads, { orgId, rows: batch.map(([stream, recordId]) => ({ stream: stream as Id<"canonEntities">, recordId })) });
        await leadCompanies(people, ids);
      }
      if (!joins.length) return out;
      const who: ActionCaller | null = job.startedBy ? await ctx.runQuery(internal.dealPlays.principalCaller, { orgId, userId: job.startedBy }) : null;
      for (const join of joins) {
        const why = await joinLead(who, join);
        // Two people someone looked at and kept apart stay apart, and the lead is done.
        const apart = why === KEPT_APART;
        if (why && !apart) {
          onMissing(1);
          out.rejected.push({ index: join.index, reason: `It was converted, and ${rows[join.index].fullName} could not be joined with their contact: ${why}` });
          continue;
        }
        const [placed] = await placeLeads([rows[join.index]]);
        for (const again of await write([{ ...placed, ...(apart ? { apart } : {}) }], () => join.index)) {
          onMissing(1);
          out.rejected.push({ index: again.index, reason: `It was converted, and ${rows[again.index].fullName} changed while they were joined with their contact` });
        }
      }
      return out;
    },
    membersByEmail: (emails) => ctx.runQuery(internal.salesforceImportCanon.membersByEmail, { orgId, emails }),
    prepareCustomFields: (object, specs) => ctx.runMutation(internal.salesforceImportCanon.prepareCustomFields, { orgId, object, specs: specs.map((x) => compact(x)) }),
    preparePipelines: (processes) => ctx.runMutation(internal.salesforceImportCanon.preparePipelines, { orgId, processes: processes.map((p) => ({ ...p, stages: [...p.stages] })) }),
    rememberIds: async (object, pairs) => { await ctx.runMutation(internal.salesforceImportCanon.rememberIds, { orgId, object, pairs }); },
    async upsertDeals(rows) {
      const out = { created: 0, updated: 0, rejected: [] as Array<{ index: number; reason: string }> };
      // A batch holds up to DEAL_BATCH deals and HISTORY_BATCH history points: each point is a ledger write too.
      for (let i = 0; i < rows.length;) {
        let end = i;
        let points = 0;
        while (end < rows.length && end - i < DEAL_BATCH && (end === i || points + (rows[end].history?.length ?? 0) <= HISTORY_BATCH)) points += rows[end++].history?.length ?? 0;
        const r = await wakes.write(() => ctx.runMutation(internal.salesforceImportCanon.upsertDeals, { orgId, hold: true, instanceUrl, deals: rows.slice(i, end).map((d) => compact(d)) }));
        out.created += r.created;
        out.updated += r.updated;
        out.rejected.push(...r.rejected.map((x) => ({ ...x, index: x.index + i })));
        i = end;
      }
      return out;
    },
    async upsertActivities(rows) {
      const out = { created: 0, updated: 0, rejected: [] as Array<{ index: number; reason: string }> };
      for (let i = 0; i < rows.length; i += ACTIVITY_BATCH) {
        const batch = rows.slice(i, i + ACTIVITY_BATCH);
        const known = await knownOf(batch.flatMap((a) => a.targetSfIds));
        const r = await wakes.write(() => ctx.runMutation(internal.salesforceImportCanon.upsertActivities, { orgId, hold: true, rows: batch.map((a) => compact(a)), ...known }));
        onMissing(r.missing);
        out.created += r.created;
        out.updated += r.updated;
        out.rejected.push(...r.rejected.map((x) => ({ ...x, index: x.index + i })));
      }
      return out;
    },
    async logEmails(rows) {
      const out = { logged: 0, rejected: [] as Array<{ index: number; reason: string }> };
      for (let i = 0; i < rows.length; i += ACTIVITY_BATCH) {
        const batch = rows.slice(i, i + ACTIVITY_BATCH);
        const known = await knownOf(batch.flatMap((r) => r.targetSfIds));
        const r = await wakes.write(() => ctx.runMutation(internal.salesforceImportCanon.logEmails, {
          orgId, hold: true, ...known,
          rows: batch.map(({ sfId, at, memberId, direction, from, to, subject, body, targetSfIds }) => ({ id: sfId, occurredAt: at, direction, from, to, subject, body, targetSfIds, ...(memberId ? { userId: memberId as Id<"users"> } : {}) })),
        }));
        out.logged += r.logged;
        out.rejected.push(...r.rejected.map((x) => ({ ...x, index: x.index + i })));
      }
      return out;
    },
    setDealRoles: async (deals) => {
      const known = await knownOf(deals.flatMap((d) => d.roles.map((r) => r.contactSfId)));
      const { missing, ...out } = await wakes.write(() => ctx.runMutation(internal.salesforceImportCanon.setDealRoles, { orgId, hold: true, deals: deals.map((d) => ({ ...d, roles: d.roles.map((r) => compact(r)) })), ...known }));
      onMissing(missing);
      return out;
    },
    setAccountParents: (links) => wakes.write(() => ctx.runMutation(internal.salesforceImportCanon.setAccountParents, { orgId, hold: true, links })),
  };
}

/**
 * Record service 1.2.0 over HTTP when RECORD_SERVICE_URL is set. Otherwise
 * the Convex fake record client (dev only): it has no sfId, merge reporting
 * or custom objects, so custom-object imports fail with a clear error there.
 */
function sinkFor(ctx: ActionCtx, orgId: string): ImportSink {
  const url = process.env.RECORD_SERVICE_URL;
  if (url) {
    const token = process.env.RECORD_SERVICE_TOKEN;
    if (!token) throw new Error("RECORD_SERVICE_URL is set but RECORD_SERVICE_TOKEN is missing.");
    return httpSink({ baseUrl: url, token, ws: orgId });
  }
  const client = clientFor(ctx);
  const adapt = (r: { upserted: number; ids: string[] }): UpsertResult => ({ upserted: r.upserted, ids: r.ids, created: r.upserted, merged: 0, rejected: [] });
  return {
    upsertAccounts: async (body) => adapt(await client.upsertAccounts(orgId, body as never)),
    upsertContacts: async (body) => adapt(await client.upsertContacts(orgId, body as never)),
    defineObjects: async () => {
      throw new Error("Custom objects need record service 1.2.0 (RECORD_SERVICE_URL is unset)");
    },
    upsertCustom: async () => {
      throw new Error("Custom objects need record service 1.2.0 (RECORD_SERVICE_URL is unset)");
    },
  };
}
