/**
 * Undo a spreadsheet import (docs/import-undo.md): the list of past imports, what an undo would do in numbers, and the
 * background job that does it record by record. What happens to one record is lib/importUndo.ts.
 */
import { ConvexError, v, type Infer } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { mapLimit } from "../engine/src/connectors/hubspotPacing";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { rehearseArg, trialCtx } from "./lib/rehearsal";
import { requireWritableAgent } from "./agentIdentityData";
import { settle } from "./csvImports";
import { getCurrentUser, requireUser } from "./lib";
import type { Access } from "./lib/access";
import { ACTIVITY_OBJECTS } from "./lib/activities";
import { chunk } from "./lib/collections";
import { canImportDeals, importPermissions, requireImportAccess } from "./lib/csvImportAccess";
import { importOf } from "./lib/csvImportJob";
import { RANKS } from "./lib/importReceipts";
import { groupOfReceipts, HAS_ACTIVITY, HAS_PEOPLE, keepFailed, knownRecordId, NOT_LISTED, outlook, type Outlook, undoGroup, undoRunning, undoStores, type Outcome, type Wait } from "./lib/importUndo";
import { objectRow } from "./lib/objects/orgDefs";
import { STANDARD_OBJECTS } from "./lib/objects/registry";
import type { RecordClient } from "./lib/recordClient";
import { accessFor } from "./permissions";
import { clientFor } from "./records";

type OrgId = Id<"organizations">;
type Run = Doc<"csvImportRuns">;
type Undo = Doc<"csvImportUndos">;

/** Records one mutation takes: a batch of the import's own size (csvImports.ts WRITE_BATCH). */
const BATCH = 20;
/** Receipts read at a time, and the bytes such a read may take: one receipt holds a record's values from before. */
const PAGE = 100;
const PAGE_BYTES = 4_000_000;
/** Queries a batch may spend before it hands the rest back; a transaction may make 4,096. */
const QUERIES_MAX = 2500;
/** A worker hands over before an action's ten minutes are up; its watchdog takes over from one that died. */
const WORK_MS = 8 * 60_000;
const DEAD_MS = 11 * 60_000;
/** Imports of one file, and imports on the page. */
const PARTS_MAX = 50;
const RUNS_MAX = 200;
/** People of one company the register alone places there, checked one by one. */
const PLACED_MAX = 25;
const PLACED_WAITS_MAX = 200;
const ACTIVITY_PAGES_MAX = 150;

const plural = (object: string, count: number) => {
  const def = Object.hasOwn(STANDARD_OBJECTS, object) ? STANDARD_OBJECTS[object as keyof typeof STANDARD_OBJECTS] : null;
  return `${count.toLocaleString("en-US")} ${(def ? (count === 1 ? def.label : def.pluralLabel) : count === 1 ? "record" : "records").toLowerCase()}`;
};
const counted = (counts: Record<string, number>) => Object.entries(counts).filter(([, n]) => n > 0).map(([object, n]) => plural(object, n)).join(", ");
const sum = (counts: Record<string, number>) => Object.values(counts).reduce((n, x) => n + x, 0);
const plus = (counts: Record<string, number>, object: string) => ({ ...counts, [object]: (counts[object] ?? 0) + 1 });

// ───────────────────────────── Which imports ─────────────────────────────

/** Whether an import's action may still be writing. One that died says so by its schedule, or by its silence. */
async function importing(ctx: QueryCtx, run: Run, now = Date.now()): Promise<boolean> {
  const job = await ctx.db.get(run.jobId);
  if (job?.status !== "processing" || now - job.updatedAt > DEAD_MS) return false;
  const scheduled = run.scheduledId && await ctx.db.system.get(run.scheduledId);
  return !scheduled || scheduled.state.kind === "pending" || scheduled.state.kind === "inProgress";
}

const mayTake = (run: Run, user: { _id: Id<"users">; orgId: OrgId; role: string }) => run.orgId === user.orgId && (run.userId === user._id || user.role === "admin");

/**
 * One member's runs of the same file (newest first, and so are the results), as the times they took it through Canon. Reading an object
 * another way than before is a new time: undoing the wrong one must not take the corrected one with it.
 */
function takings(runs: readonly Run[]): Run[][] {
  const out: Run[][] = [];
  for (const run of [...runs].reverse()) {
    const last = out[0];
    if (!last || last.some((r) => r.object === run.object && r.reading !== run.reading)) out.unshift([run]);
    else last.unshift(run);
  }
  return out;
}

async function partsOf(ctx: QueryCtx, run: Run): Promise<Run[]> {
  const runs = await ctx.db.query("csvImportRuns").withIndex("by_orgId_and_fileId", (q) => q.eq("orgId", run.orgId).eq("fileId", run.fileId)).order("desc").take(PARTS_MAX);
  return takings(runs.filter((r) => r.userId === run.userId)).find((of) => of.some((r) => r._id === run._id)) ?? [run];
}

/** Whether anything is left to take back: what the last undo did not reach, or kept. */
const undoable = (run: Run) => sum(run.created) + sum(run.changed) > 0 && (run.undoneAt === undefined || (run.kept ?? 0) > 0);

async function runOf(ctx: QueryCtx, user: Doc<"users">, jobId: Id<"backgroundJobs">): Promise<Run> {
  const run = await ctx.db.query("csvImportRuns").withIndex("by_jobId", (q) => q.eq("jobId", jobId)).unique();
  if (run && mayTake(run, user)) return run;
  const job = await ctx.db.get(jobId);
  if (!run && job?.orgId === user.orgId && importOf(job)) throw new ConvexError(NOT_RECORDED);
  throw new ConvexError("Import not found");
}

const NOT_RECORDED = "This import ran before Canon recorded what an import changes, so it can't be undone. Archive its records from their list instead.";

/**
 * The runs an undo takes, newest first: the one asked for, or every part of its file. What an earlier undo of the same
 * file kept is up again either way, so companies kept for their people go once the people do.
 */
async function scopeOf(ctx: QueryCtx, user: Doc<"users">, jobId: Id<"backgroundJobs">, only: boolean) {
  const { access } = await requireImportAccess(ctx, { orgId: user.orgId, userId: user._id }, "undoing an import");
  const run = await runOf(ctx, user, jobId);
  if (!(await importPermissions(ctx, user, run.object))) throw new ConvexError("Your role can't undo this import");
  const parts = await partsOf(ctx, run);
  const runs: Run[] = [];
  for (const part of parts) {
    if (only && part._id !== run._id && !(part.undoneAt !== undefined && (part.kept ?? 0) > 0)) continue;
    if (!undoable(part) || !(await importPermissions(ctx, user, part.object))) continue;
    if (await importing(ctx, part)) throw new ConvexError("This import is still running. Undo it when it finishes.");
    runs.push(part);
  }
  if (!runs.some((r) => !only || r._id === run._id)) throw new ConvexError("There is nothing left to undo in this import");
  return { run, runs, access };
}

const undoState = v.union(v.literal("running"), v.literal("done"), v.literal("stopped"));
const partView = v.object({
  jobId: v.id("backgroundJobs"), object: v.string(), startedAt: v.number(),
  status: v.union(v.literal("running"), v.literal("done"), v.literal("stopped")),
  created: v.record(v.string(), v.number()), changed: v.record(v.string(), v.number()), membersAdded: v.number(),
  undo: v.union(v.null(), v.object({
    state: undoState, done: v.number(), total: v.union(v.number(), v.null()), at: v.number(),
    archived: v.record(v.string(), v.number()), restored: v.record(v.string(), v.number()), error: v.union(v.string(), v.null()),
    /** It took several parts of the file at once, so its counts are theirs together. */
    together: v.boolean(),
  })),
  /** Records the last undo left as they are. */
  kept: v.number(),
  mayUndo: v.boolean(),
});
const fileView = v.object({
  key: v.string(), fileName: v.union(v.string(), v.null()), by: v.union(v.string(), v.null()), startedAt: v.number(), parts: v.array(partView),
});
type PartView = Infer<typeof partView>;

async function viewOf(ctx: QueryCtx, user: Doc<"users">, run: Run): Promise<PartView> {
  const undo = run.undoId ? await ctx.db.get(run.undoId) : null;
  const job = await ctx.db.get(run.jobId);
  const live = await importing(ctx, run);
  return {
    jobId: run.jobId, object: run.object, startedAt: run.startedAt, created: run.created, changed: run.changed, membersAdded: run.membersAdded,
    status: live ? "running" : job?.status === "completed" ? "done" : "stopped",
    undo: undo ? { state: undo.state, done: undo.done, total: undo.total ?? null, at: undo.startedAt, archived: undo.archived, restored: undo.restored, error: undo.error ?? null, together: undo.runIds.length > 1 } : null,
    kept: run.kept ?? 0,
    mayUndo: !live && undo?.state !== "running" && undoable(run) && (await importPermissions(ctx, user, run.object)) !== null,
  };
}

async function fileOf(ctx: QueryCtx, user: Doc<"users">, runs: readonly Run[]) {
  const by = await ctx.db.get(runs[0].userId);
  return {
    key: runs[0].jobId as string, fileName: runs.find((r) => r.fileName)?.fileName ?? null, by: by?.name ?? null, startedAt: runs[0].startedAt,
    parts: await Promise.all(runs.map((run) => viewOf(ctx, user, run))),
  };
}

/** Past imports, newest first: one entry per file and person, with each object it was imported as. Admins see everyone's. */
export const list = query({
  args: {},
  returns: v.union(v.null(), v.object({
    files: v.array(fileView),
    /** Imports from before what they changed was recorded. */
    older: v.array(v.object({ jobId: v.id("backgroundJobs"), title: v.string(), startedAt: v.number(), href: v.string() })),
    truncated: v.boolean(), why: v.string(),
  })),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !(await importPermissions(ctx, user))) return null;
    const runs = user.role === "admin"
      ? await ctx.db.query("csvImportRuns").withIndex("by_orgId_and_startedAt", (q) => q.eq("orgId", user.orgId)).order("desc").take(RUNS_MAX + 1)
      : await ctx.db.query("csvImportRuns").withIndex("by_orgId_and_userId_and_startedAt", (q) => q.eq("orgId", user.orgId).eq("userId", user._id)).order("desc").take(RUNS_MAX + 1);
    const files = new Map<string, Run[]>();
    for (const run of runs.slice(0, RUNS_MAX)) files.set(`${run.fileId}:${run.userId}`, [...files.get(`${run.fileId}:${run.userId}`) ?? [], run]);
    const jobs = await ctx.db.query("backgroundJobs").withIndex("by_orgId_and_startedAt", (q) => q.eq("orgId", user.orgId)).order("desc").take(RUNS_MAX);
    const older = [];
    for (const job of jobs) {
      if (!importOf(job) || await ctx.db.query("csvImportRuns").withIndex("by_jobId", (q) => q.eq("jobId", job._id)).unique()) continue;
      older.push({ jobId: job._id, title: job.title, startedAt: job.startedAt, href: job.href });
    }
    return { files: await Promise.all([...files.values()].flatMap(takings).sort((a, b) => b[0].startedAt - a[0].startedAt).map((of) => fileOf(ctx, user, of))), older, truncated: runs.length > RUNS_MAX, why: NOT_RECORDED };
  },
});

/** One import's file with all its parts, as the import's last step shows it. Null for an import nothing was recorded for. */
export const forJob = query({
  args: { jobId: v.id("backgroundJobs") },
  returns: v.union(v.null(), fileView),
  handler: async (ctx, { jobId }) => {
    const user = await getCurrentUser(ctx);
    const run = user && await ctx.db.query("csvImportRuns").withIndex("by_jobId", (q) => q.eq("jobId", jobId)).unique();
    if (!user || !run || !mayTake(run, user) || !(await importPermissions(ctx, user, run.object))) return null;
    return fileOf(ctx, user, await partsOf(ctx, run));
  },
});

const PAGE_OF: Record<string, (id: string) => string> = { deal: (id) => `/dashboard/records/deal/${id}` };

/** The records one import created or changed, and what an undo did with each. `kept` lists only what it left, with why. */
export const records = query({
  args: { jobId: v.id("backgroundJobs"), kept: v.optional(v.boolean()), paginationOpts: paginationOptsValidator },
  handler: async (ctx, a) => {
    const user = await requireUser(ctx);
    const run = await runOf(ctx, user, a.jobId);
    if (!(await importPermissions(ctx, user, run.object))) throw new ConvexError("Your role can't read this import");
    const page = await ctx.db.query("csvImportReceipts")
      .withIndex("by_runId_and_state_and_rank", (q) => a.kept ? q.eq("runId", run._id).eq("state", "kept") : q.eq("runId", run._id))
      .paginate({ ...a.paginationOpts, numItems: Math.min(a.paginationOpts.numItems, PAGE), maximumBytesRead: PAGE_BYTES });
    return {
      ...page,
      page: await Promise.all(page.page.map(async (r) => ({
        id: r._id, name: r.name, object: r.object, created: r.created, state: r.state, reason: r.reason ?? null, detail: r.detail ?? null,
        href: (PAGE_OF[r.object] ?? ((id: string) => `/dashboard/records/${r.object}/${id}`))((await knownRecordId(ctx, r.streamId, r.object)) ?? r.streamId),
      }))),
    };
  },
});

// ───────────────────────────── The numbers first ─────────────────────────────

type Scope = { orgId: OrgId; runIds: Id<"csvImportRuns">[]; membersAdded: number; fieldsMade: string[]; crm: string[] };

export const scope = internalQuery({
  args: { jobId: v.id("backgroundJobs"), only: v.boolean() },
  handler: async (ctx, a): Promise<Scope> => {
    const user = await requireUser(ctx);
    const { runs } = await scopeOf(ctx, user, a.jobId, a.only);
    const crm = [];
    for (const [provider, name] of [["hubspot", "HubSpot"], ["salesforce", "Salesforce"]] as const) {
      const row = await ctx.db.query("integrations").withIndex("by_orgId_provider", (q) => q.eq("orgId", user.orgId).eq("provider", provider)).first();
      if (row?.isActive) crm.push(name);
    }
    // The fields the imports made and nobody archived since, by name.
    const fieldsMade = [];
    for (const run of runs) {
      const row = run.fieldsMade?.length ? await objectRow(ctx, user.orgId, run.object) : null;
      fieldsMade.push(...(row?.customFields ?? []).filter((f) => f.archivedAt === undefined && run.fieldsMade!.includes(f.fieldId)).map((f) => f.label));
    }
    return { orgId: user.orgId, runIds: runs.map((r) => r._id), fieldsMade, membersAdded: runs.reduce((n, r) => n + r.membersAdded, 0), crm };
  },
});

export const receiptPage = internalQuery({
  args: { runId: v.id("csvImportRuns"), state: v.union(v.literal("active"), v.literal("kept")), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, a): Promise<{ rows: Array<Row & { rank: number }>; cursor: string | null }> => {
    const page = await ctx.db.query("csvImportReceipts").withIndex("by_runId_and_state_and_rank", (q) => q.eq("runId", a.runId).eq("state", a.state))
      .paginate({ numItems: PAGE * 2, cursor: a.cursor, maximumBytesRead: PAGE_BYTES });
    return { rows: page.page.map((r) => ({ streamId: r.streamId, object: r.object, rank: r.rank, created: r.created || r.wasArchived === true })), cursor: page.isDone ? null : page.continueCursor };
  },
});

const waitArg = v.object({ on: v.array(v.string()), reason: v.string(), placed: v.optional(v.string()) });
const item = v.object({ streamId: v.id("canonEntities"), recordId: v.union(v.string(), v.null()), outside: v.array(waitArg) });
type Item = Infer<typeof item>;

/** What the undo would do to some records. Hands back the ones it had no room for. */
export const look = internalQuery({
  args: { runIds: v.array(v.id("csvImportRuns")), items: v.array(item) },
  handler: async (ctx, a): Promise<{ out: Outlook[]; left: Item[] }> => {
    const user = await requireUser(ctx);
    const access = await accessFor(ctx, user);
    const runs = new Set<string>(a.runIds);
    const meter = { queries: 0 };
    const out: Outlook[] = [];
    for (const it of a.items) {
      if (out.length && meter.queries > QUERIES_MAX) break;
      out.push(await outlook(ctx, user.orgId, access, { ...it, runs, meter }));
    }
    return { out, left: a.items.slice(out.length) };
  },
});

type Row = { streamId: Id<"canonEntities">; object: string; created: boolean };

/** What only the record service knows about records an undo may archive: their ids there, and who and what refers to them. */
async function facts(client: RecordClient, orgId: OrgId, object: string, rows: readonly Row[]): Promise<Item[]> {
  const judged = rows.filter((r) => r.created).map((r) => r.streamId as string);
  const party = object === "account" || object === "contact" ? object : null;
  const ids = party && judged.length ? await client.registerIds(orgId, party, judged) : new Map<string, string>();
  const waits = new Map<string, Wait[]>();
  const add = (streamId: string | undefined, wait: Wait) => { if (streamId) waits.set(streamId, [...waits.get(streamId) ?? [], wait]); };
  const lookup = party === "account" ? "accountId" : party ? "contactId" : object === "deal" ? "dealId" : null;
  if (lookup && judged.length) {
    const streamOf = new Map(judged.flatMap((s) => [[s, s], ...(ids.has(s) ? [[ids.get(s)!, s]] : [])] as [string, string][]));
    await Promise.all([
      ...ACTIVITY_OBJECTS.map(async (activity) => {
        let cursor: string | undefined;
        for (let i = 0; ; i++) {
          if (i === ACTIVITY_PAGES_MAX) { for (const s of judged) add(s, { on: [], reason: HAS_ACTIVITY }); return; }
          const page = await client.listObjects(orgId, activity, { fields: [lookup], filter: [{ field: lookup, op: "in", value: [...streamOf.keys()] }], limit: 200, ...(cursor ? { cursor } : {}) });
          for (const row of page.rows) add(streamOf.get(String(row.values[lookup])), { on: [row.id], reason: HAS_ACTIVITY });
          if (!page.nextCursor) return;
          cursor = page.nextCursor;
        }
      }),
      ...(party === "account" ? [placed(client, orgId, new Map([...ids].map(([s, id]) => [id, s])), add)] : []),
    ]);
  }
  return rows.map((r) => {
    const recordId = ids.get(r.streamId) ?? null;
    const missing = r.created && party && !recordId && client.mode === "http" ? [{ on: [], reason: NOT_LISTED }] : [];
    return { streamId: r.streamId, recordId, outside: [...missing, ...waits.get(r.streamId) ?? []] };
  });
}

/**
 * People the register places at a company. A person with a company link on the ledger is judged by that link instead (judge); one the
 * register placed by email domain alone was put there by the company's import, and goes back to none without it.
 */
async function placed(client: RecordClient, orgId: OrgId, streamOf: ReadonlyMap<string, string>, add: (streamId: string | undefined, wait: Wait) => void) {
  if (!streamOf.size) return;
  const seen = new Map<string, number>();
  let cursor: string | undefined;
  let pages = 0;
  do {
    if (pages++ === ACTIVITY_PAGES_MAX) {
      for (const stream of streamOf.values()) add(stream, { on: [], reason: HAS_PEOPLE });
      return;
    }
    const page = await client.listContacts(orgId, { filter: { accountIds: [...streamOf.keys()] }, limit: 200, ...(cursor ? { cursor } : {}) });
    await mapLimit(page.rows, 8, async (row) => {
      const company = [row.viaAccountId, row.accountId].find((id) => id && streamOf.has(id));
      if (!company) return;
      const checked = seen.get(company) ?? 0;
      seen.set(company, checked + 1);
      // Past what one check can ask about, each counts as put there by someone, and past what it can list the company stays.
      if (checked === PLACED_WAITS_MAX) add(streamOf.get(company), { on: [], reason: HAS_PEOPLE });
      if (checked >= PLACED_WAITS_MAX) return;
      const contact = checked < PLACED_MAX ? await client.getContact(orgId, row.id) : null;
      if (checked >= PLACED_MAX || (contact && contact.fieldUpdatedAt?.accountId !== undefined)) add(streamOf.get(company), { on: [row.id, ...(row.stream ? [row.stream] : [])], reason: HAS_PEOPLE, placed: row.id });
    });
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}

const whatArgs = {
  jobId: v.id("backgroundJobs"),
  /** Only this part of the file; every part of it otherwise. */
  only: v.optional(v.boolean()),
};

/** What an undo would do, in numbers. It judges each record as the undo does and changes nothing. */
export const preview = action({
  args: whatArgs,
  returns: v.object({
    archive: v.record(v.string(), v.number()), restore: v.record(v.string(), v.number()), keep: v.number(),
    /** Of the kept records, those that get back the values nothing changed since. */
    partly: v.number(),
    reasons: v.array(v.object({ reason: v.string(), count: v.number() })), membersAdded: v.number(), fieldsMade: v.array(v.string()), crm: v.array(v.string()),
  }),
  handler: async (ctx, a) => {
    const s: Scope = await ctx.runQuery(internal.importUndo.scope, { jobId: a.jobId, only: a.only === true });
    const client = clientFor(ctx);
    const rows = new Map<string, Row & { rank: number }>();
    for (const runId of s.runIds) for (const state of ["active", "kept"] as const) {
      let cursor: string | null = null;
      do {
        const page: { rows: Array<Row & { rank: number }>; cursor: string | null } = await ctx.runQuery(internal.importUndo.receiptPage, { runId, state, cursor });
        for (const r of page.rows) rows.set(r.streamId, { ...r, created: r.created || rows.get(r.streamId)?.created === true });
        cursor = page.cursor;
      } while (cursor);
    }
    const archive: Record<string, number> = {}, restore: Record<string, number> = {}, why = new Map<string, number>();
    let partly = 0;
    // What the undo archives before a record no longer holds that record back.
    const gone = new Set<string>();
    for (const rank of RANKS) {
      const now = [...rows.values()].filter((r) => r.rank === rank);
      const batches = [...new Set(now.map((r) => r.object))].flatMap((object) => chunk(now.filter((r) => r.object === object), PAGE).map((some) => ({ object, some })));
      const looks = (await mapLimit(batches, 4, async ({ object, some }) => {
        const items = await facts(client, s.orgId, object, some);
        return (await mapLimit(chunk(items, BATCH), 3, async (batch) => {
          const out: Outlook[] = [];
          for (let left: Item[] = batch; left.length;) {
            const page: { out: Outlook[]; left: Item[] } = await ctx.runQuery(internal.importUndo.look, { runIds: s.runIds, items: left });
            out.push(...page.out);
            left = page.left;
          }
          return out;
        })).flat();
      })).flat();
      const kept: string[] = [], freed: string[] = [];
      for (const l of looks) {
        const wait = l.kind === "archive" ? l.waits.find((w) => !w.on.some((id) => gone.has(id))) : undefined;
        if (l.kind === "nothing") continue;
        if (l.partly) partly++;
        if (l.kind === "keep" || wait) kept.push(wait?.reason ?? l.reason!);
        else {
          const counts = l.kind === "archive" ? archive : restore;
          counts[l.object] = (counts[l.object] ?? 0) + 1;
        }
        if (!wait) freed.push(...l.gone);
      }
      freed.forEach((id) => gone.add(id));
      for (const reason of kept) why.set(reason, (why.get(reason) ?? 0) + 1);
    }
    const reasons = [...why].map(([reason, count]) => ({ reason, count })).sort((x, y) => y.count - x.count);
    return { archive, restore, keep: reasons.reduce((n, r) => n + r.count, 0), partly, reasons, membersAdded: s.membersAdded, fieldsMade: s.fieldsMade, crm: s.crm };
  },
});

// ───────────────────────────── The undo ─────────────────────────────

/** Undo an import, or every part of its file. It runs in the background and shows in the activity tray. */
export const start = action({
  args: { ...whatArgs, ...rehearseArg },
  returns: v.object({ undoJobId: v.id("backgroundJobs") }),
  handler: async (real, { rehearse, ...a }): Promise<{ undoJobId: Id<"backgroundJobs"> }> => {
    const ctx = trialCtx(real, rehearse);
    await requireWritableAgent(ctx);
    return ctx.runMutation(internal.importUndo.enqueue, a);
  },
});

const pageOf = (jobId: Id<"backgroundJobs">) => `/dashboard/imports?file=${jobId}`;

export const enqueue = internalMutation({
  args: whatArgs,
  handler: async (ctx, a): Promise<{ undoJobId: Id<"backgroundJobs"> }> => {
    const user = await requireUser(ctx);
    const running = await undoRunning(ctx, user.orgId);
    const { run, runs } = await scopeOf(ctx, user, a.jobId, a.only === true);
    if (running) {
      if (running.runIds.includes(run._id)) return { undoJobId: running.jobId };
      throw new ConvexError("Another import is being undone. Start this one when that finishes.");
    }
    const now = Date.now();
    for (const other of await ctx.db.query("csvImportRuns").withIndex("by_orgId_and_startedAt", (q) => q.eq("orgId", user.orgId)).order("desc").take(PARTS_MAX)) {
      if (await importing(ctx, other, now)) throw new ConvexError("An import is running. Undo this one when it finishes.");
    }
    for (const r of runs) {
      const job = await ctx.db.get(r.jobId);
      if (job?.status === "processing") await ctx.db.patch(job._id, { status: "failed", error: "The background import was interrupted.", updatedAt: now, completedAt: now, phases: job.phases.map((p) => ({ ...p, status: "failed" as const })) });
    }
    const fresh = runs.every((r) => r.undoId === undefined);
    const total = fresh ? runs.reduce((n, r) => n + sum(r.created) + sum(r.changed), 0) : undefined;
    const name = runs.find((r) => r.fileName)?.fileName;
    const undoJobId = await ctx.db.insert("backgroundJobs", {
      orgId: user.orgId, kind: "import_undo", title: name ? `Undo import of ${name}` : "Undo import", detail: "Checking what changed since…", href: pageOf(run.jobId),
      phases: [{ key: "records", label: "Records", status: "processing", done: 0, ...(total !== undefined ? { total } : {}) }], status: "processing", startedAt: now, updatedAt: now,
    });
    const undoId = await ctx.db.insert("csvImportUndos", {
      orgId: user.orgId, jobId: undoJobId, userId: user._id, runIds: runs.map((r) => r._id), state: "running", worker: "", from: 0, startedAt: now,
      ...(total !== undefined ? { total } : {}), done: 0, archived: {}, restored: {}, kept: 0,
    });
    for (const r of runs) await ctx.db.patch(r._id, { undoId, undoneAt: undefined, kept: 0 });
    await launch(ctx, undoId, 0);
    return { undoJobId };
  },
});

/** Give the undo a new worker, and a watchdog that takes over if it dies. An older worker no longer writes. */
async function launch(ctx: MutationCtx, undoId: Id<"csvImportUndos">, from: number): Promise<void> {
  const worker = crypto.randomUUID();
  await ctx.db.patch(undoId, { worker, from });
  await ctx.scheduler.runAfter(0, internal.importUndo.work, { undoId, worker });
  await ctx.scheduler.runAfter(DEAD_MS, internal.importUndo.handOver, { undoId, worker });
}

const held = { undoId: v.id("csvImportUndos"), worker: v.string() };
const LOST = "Another worker took this undo over";

async function holding(ctx: QueryCtx, a: { undoId: Id<"csvImportUndos">; worker: string }): Promise<Undo> {
  const undo = await ctx.db.get(a.undoId);
  if (undo?.state !== "running" || undo.worker !== a.worker) throw new ConvexError(LOST);
  return undo;
}

/** Called by a worker whose time is up, and by the watchdog of one that died. An undo that got nowhere since stops. */
export const handOver = internalMutation({
  args: held,
  handler: async (ctx, a): Promise<null> => {
    const undo = await ctx.db.get(a.undoId);
    if (undo?.state !== "running" || undo.worker !== a.worker) return null;
    if (undo.done === undo.from) await end(ctx, undo, "It stopped making progress.");
    else await launch(ctx, undo._id, undo.done);
    return null;
  },
});

const progressOf = (undo: Pick<Undo, "archived" | "restored" | "kept">) => [
  sum(undo.archived) ? `Archived ${counted(undo.archived)}` : "", sum(undo.restored) ? `Put back ${counted(undo.restored)}` : "", undo.kept ? `Kept ${undo.kept.toLocaleString("en-US")}` : "",
].filter(Boolean).join(" · ") || "Nothing to undo";

async function end(ctx: MutationCtx, undo: Undo, error?: string) {
  const now = Date.now();
  await ctx.db.patch(undo._id, { state: error ? "stopped" : "done", ...(error ? { error } : {}) });
  if (!error) for (const id of undo.runIds) await ctx.db.patch(id, { undoneAt: now });
  await ctx.db.patch(undo.jobId, {
    status: error ? "failed" : "completed", detail: progressOf(undo), ...(error ? { error: `${error} Undo it again to finish.` } : {}), updatedAt: now, completedAt: now,
    phases: [{ key: "records", label: "Records", status: error ? "failed" : "completed", done: undo.done, ...(undo.total !== undefined ? { total: undo.total } : {}) }],
  });
}

export const finish = internalMutation({
  args: { ...held, error: v.optional(v.string()) },
  handler: async (ctx, a): Promise<null> => {
    await end(ctx, await holding(ctx, a), a.error);
    return null;
  },
});

/** Take up again what an earlier undo kept. Runs before anything is judged, so every kept receipt is an earlier one's. */
export const reopen = internalMutation({
  args: held,
  handler: async (ctx, a): Promise<boolean> => {
    const undo = await holding(ctx, a);
    if (undo.opened) return true;
    for (const runId of undo.runIds) {
      const receipts = () => ctx.db.query("csvImportReceipts").withIndex("by_runId_and_state_and_rank", (q) => q.eq("runId", runId).eq("state", "kept"));
      // A function may page once, so only the run that has some is paged.
      if (!(await receipts().first())) continue;
      const kept = await receipts().paginate({ numItems: PAGE, cursor: null, maximumBytesRead: PAGE_BYTES });
      for (const r of kept.page) await ctx.db.patch(r._id, { state: "active", reason: undefined, detail: undefined });
      return false;
    }
    await ctx.db.patch(undo._id, { opened: true });
    return true;
  },
});

/** The next records to undo: what refers to others first, and the newest import first within that. */
export const next = internalQuery({
  args: held,
  handler: async (ctx, a): Promise<{ object: string; rows: Row[] } | null> => {
    const undo = await holding(ctx, a);
    const runs = new Set<string>(undo.runIds);
    for (const rank of RANKS) for (const runId of undo.runIds) {
      const receipts = () => ctx.db.query("csvImportReceipts").withIndex("by_runId_and_state_and_rank", (q) => q.eq("runId", runId).eq("state", "active").eq("rank", rank));
      if (!(await receipts().first())) continue;
      const page = await receipts().paginate({ numItems: PAGE, cursor: null, maximumBytesRead: PAGE_BYTES });
      const object = page.page[0].object;
      const rows: Row[] = [];
      for (const r of page.page) {
        if (r.object !== object) continue;
        // A later run may only have changed what an earlier one of the same file created.
        const created = r.created || r.wasArchived === true || (runs.size > 1 && (await groupOfReceipts(ctx, undo.orgId, r.streamId, runs)).group.some((g) => g.created || g.wasArchived));
        rows.push({ streamId: r.streamId, object, created });
      }
      return { object, rows };
    }
    return null;
  },
});

/** Undo some records. Hands back the ones it had no room for; `stop` says the member may no longer do this. */
export const take = internalMutation({
  args: { ...held, items: v.array(item), failed: v.optional(v.boolean()) },
  handler: async (ctx, a): Promise<{ left: Item[]; stop?: string }> => {
    const undo = await holding(ctx, a);
    const runs = new Set<string>(undo.runIds);
    let access: Access;
    try {
      const rights = await requireImportAccess(ctx, undo, "undoing an import", "principal");
      access = rights.access;
      for (const id of undo.runIds) {
        const run = await ctx.db.get(id);
        if (run && (!mayTake(run, rights.actor) || (run.object === "deal" && !canImportDeals(rights.actor, access)))) throw new ConvexError("Your role can't undo this import.");
      }
    } catch (error) {
      if (error instanceof ConvexError) return { left: [], stop: String(error.data) };
      throw error;
    }
    const by = { orgId: undo.orgId, userId: undo.userId, undoId: undo._id as string, now: Date.now() };
    const stores = undoStores(ctx);
    const meter = { queries: 0 };
    const totals = { done: undo.done, archived: undo.archived, restored: undo.restored, kept: undo.kept };
    const keptBy = new Map<Id<"csvImportRuns">, number>();
    let at = 0;
    for (; at < a.items.length; at++) {
      if (at && meter.queries > QUERIES_MAX) break;
      const it = a.items[at];
      const { group } = await groupOfReceipts(ctx, undo.orgId, it.streamId, runs);
      if (!group.length) continue;
      const out: Outcome = a.failed ? await keepFailed(ctx, undo.orgId, undo._id, it.streamId, runs) : await undoGroup(ctx, stores, by, access, { ...it, undoId: undo._id, runs, meter });
      totals.done += group.length;
      if (out.kind === "archived") totals.archived = plus(totals.archived, group[0].object);
      if (out.kind === "restored") totals.restored = plus(totals.restored, group[0].object);
      if (out.kind === "kept") {
        totals.kept++;
        for (const r of group) keptBy.set(r.runId, (keptBy.get(r.runId) ?? 0) + 1);
      }
    }
    await ctx.db.patch(undo._id, totals);
    for (const [id, n] of keptBy) await ctx.db.patch(id, { kept: ((await ctx.db.get(id))?.kept ?? 0) + n });
    await ctx.db.patch(undo.jobId, {
      detail: progressOf(totals), updatedAt: by.now,
      phases: [{ key: "records", label: "Records", status: "processing", done: totals.done, ...(undo.total !== undefined ? { total: undo.total } : {}) }],
    });
    return { left: a.items.slice(at) };
  },
});

const lost = (error: unknown) => error instanceof ConvexError && error.data === LOST;

export const work = internalAction({
  args: held,
  handler: async (ctx, a): Promise<null> => {
    const until = Date.now() + WORK_MS;
    const client = clientFor(ctx);
    try {
      while (!(await ctx.runMutation(internal.importUndo.reopen, a))) if (Date.now() > until) return await over(ctx, a);
      const orgId = await ctx.runQuery(internal.importUndo.orgOf, a);
      // The record lists say who refers to a record, so they have to know what happened up to now.
      let caught = false;
      for (let i = 0; i < 3 && !caught; i++) caught = await settle(ctx, client, orgId).catch(() => false);
      if (!caught) return await ctx.runMutation(internal.importUndo.finish, { ...a, error: "The record lists are behind." });
      for (;;) {
        const page = await ctx.runQuery(internal.importUndo.next, a);
        if (!page) break;
        for (const batch of chunk(await facts(client, orgId, page.object, page.rows), BATCH)) {
          for (let left: Item[] = batch; left.length;) {
            if (Date.now() > until) return await over(ctx, a);
            const out = await takeAll(ctx, a, left);
            if (out.stop) return await ctx.runMutation(internal.importUndo.finish, { ...a, error: out.stop });
            left = out.left;
          }
        }
      }
      // The next import matches against the lists, so it waits for this.
      await settle(ctx, client, orgId).catch(() => false);
      await ctx.runMutation(internal.importUndo.finish, a);
    } catch (error) {
      if (lost(error)) return null;
      console.error("Import undo stopped", a.undoId, error);
      await ctx.runMutation(internal.importUndo.finish, { ...a, error: "Something went wrong." }).catch((e) => { if (!lost(e)) throw e; });
    }
    return null;
  },
});

export const orgOf = internalQuery({ args: held, handler: async (ctx, a): Promise<OrgId> => (await holding(ctx, a)).orgId });

const over = async (ctx: ActionCtx, a: { undoId: Id<"csvImportUndos">; worker: string }): Promise<null> => ctx.runMutation(internal.importUndo.handOver, a);

/** A batch that fails is tried record by record, so what is wrong with one record keeps only that one. */
async function takeAll(ctx: ActionCtx, a: { undoId: Id<"csvImportUndos">; worker: string }, items: Item[]): Promise<{ left: Item[]; stop?: string }> {
  try {
    return await ctx.runMutation(internal.importUndo.take, { ...a, items });
  } catch (error) {
    if (lost(error)) throw error;
    console.warn("Import undo: a batch failed, trying its records one by one", a.undoId, error);
  }
  for (const one of items) {
    const out: { left: Item[]; stop?: string } = await ctx.runMutation(internal.importUndo.take, { ...a, items: [one] }).catch((error: unknown) => {
      if (lost(error)) throw error;
      console.error("Import undo: a record failed", a.undoId, one.streamId, error);
      return ctx.runMutation(internal.importUndo.take, { ...a, items: [one], failed: true });
    });
    if (out.stop) return out;
  }
  return { left: [] };
}
