/**
 * Reports (CP9): a saved aggregate over one object's records, drawn as a
 * table or a chart. A report is its creator's until shared, as a saved view
 * is; only its creator or an admin changes or deletes it. A role that may not
 * read the object has no reports of it, its own included. Running one is a
 * read: the record service groups and measures the records where they live
 * (lib/objects/reportSpec.ts), so it answers at TAM scale.
 */
import { legacyReportSpec, moduleReportSpec, reportsLegacyState, REPORTS_MODULE } from "./lib/reports/legacy";
import { can, refusal } from "./lib/capabilities";
import { ConvexError, v } from "convex/values";
import { action, internalQuery, mutation, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { getCurrentUser, requireUser } from "./lib";
import { callerClient } from "./records";
import type { RecordClient } from "./lib/recordClient";
import { CURRENCY_FIELD, oneCurrency, type MoneyClient, type MoneyResponse } from "./lib/reports/oneCurrency";
import { workspaceCurrency } from "./lib/workspaceCurrency";
import { hiddenFields, type Access } from "./lib/access";
import { readsObject, readsSource } from "./lib/reports/readable";
import { accessFor } from "./permissions";
import { asListError } from "./objects";
import { listedDef } from "./savedViews";
import { activityReportDef, compileAggregateRequest, relationsOf } from "./lib/objects/reportSpec";
import { ACTIVITY_OBJECT } from "../modules/kernel/reportLanguage";
import { ListRequestError } from "./lib/objects/listSpec";
import { plainMeasures, plainSpec } from "./lib/objects/metricSplit";
import { reportSpec, type ReportSpec } from "../modules/kernel/reportValidators";

const NAME_MAX = 80;
/** Reports a user may save, and reports an org may share: the list shows them all. */
export const REPORTS_MAX = 200;

/** A report's spec, checked against the org's definitions as the record service will read them. */
export async function checkSpec(ctx: QueryCtx, orgId: Id<"organizations">, spec: ReportSpec): Promise<void> {
  const def = spec.object === ACTIVITY_OBJECT ? activityReportDef() : await listedDef(ctx, orgId, spec.object);
  if (def.archivedAt !== undefined) throw new ConvexError(`${def.pluralLabel} is archived`);
  const related = new Map<string, Awaited<ReturnType<typeof listedDef>>>();
  for (const rel of relationsOf(spec.object, def)) {
    if (spec.groupBy.some((g) => g.via === rel.via) && !related.has(rel.object)) related.set(rel.object, await listedDef(ctx, orgId, rel.object));
  }
  try {
    compileAggregateRequest(spec.object, def, plainSpec(spec), (o) => related.get(o));
  } catch (e) {
    if (e instanceof ListRequestError) throw new ConvexError(e.message);
    throw e;
  }
}

export function cleanName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > NAME_MAX) throw new ConvexError(`A report name is 1 to ${NAME_MAX} characters`);
  return trimmed;
}

// Canon dashboards may retain tiles whose reports were adopted by Reports. Their original access checks still apply.
const visibleTo = (user: Doc<"users">, access: Access, includeReportsModule = true) => (r: Doc<"reports">) => r.orgId === user.orgId && (r.module ? readsSource(access, r.spec.object) : readsObject(access, r.spec.object)) && (r.module === undefined || (includeReportsModule && r.module.moduleId === REPORTS_MODULE)) && (r.shared || r.createdBy === user._id);

const sharedReports = (ctx: QueryCtx, orgId: Id<"organizations">) =>
  ctx.db.query("reports").withIndex("by_orgId_shared", (q) => q.eq("orgId", orgId).eq("shared", true));
const ownReports = (ctx: QueryCtx, user: Doc<"users">) =>
  ctx.db.query("reports").withIndex("by_orgId_createdBy", (q) => q.eq("orgId", user.orgId).eq("createdBy", user._id));

const summary = (user: Doc<"users">) => (r: Doc<"reports">) =>
  ({ _id: r._id, name: r.name, shared: r.shared, spec: legacyReportSpec(r.spec), mine: r.createdBy === user._id, updatedAt: r.updatedAt, recipe: r.recipe ?? null });

function refuseUnread(access: Access, spec: ReportSpec) {
  if (!readsObject(access, spec.object)) throw new ConvexError("Your role cannot see these records, so it cannot save a report of them");
}

/** The caller's reports and the org's shared ones, by name. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const byId = new Map([...(await ownReports(ctx, user).take(REPORTS_MAX)), ...(await sharedReports(ctx, user.orgId).take(REPORTS_MAX))].map((r) => [r._id, r]));
    return [...byId.values()].filter(visibleTo(user, await accessFor(ctx, user))).map(summary(user)).sort((a, b) => a.name.localeCompare(b.name));
  },
});

export const get = query({
  args: { reportId: v.id("reports") },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    const r = user && (await ctx.db.get(args.reportId));
    return user && r && visibleTo(user, await accessFor(ctx, user))(r) ? summary(user)(r) : null;
  },
});

export const legacyRoute = query({
  args: { reportId: v.string() },
  handler: async (ctx, a) => {
    const user = await getCurrentUser(ctx);
    const id = ctx.db.normalizeId("reports", a.reportId);
    const r = user && id ? await ctx.db.get(id) : null;
    return !!user && !!r && visibleTo(user, await accessFor(ctx, user), false)(r);
  },
});

export const create = mutation({
  args: { name: v.string(), shared: v.boolean(), spec: reportSpec },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    refuseUnread(await accessFor(ctx, user), args.spec);
    await checkSpec(ctx, user.orgId, args.spec);
    if ((await ownReports(ctx, user).take(REPORTS_MAX)).length >= REPORTS_MAX) throw new ConvexError(`At most ${REPORTS_MAX} saved reports`);
    if (args.shared && (await sharedReports(ctx, user.orgId).take(REPORTS_MAX)).length >= REPORTS_MAX) throw new ConvexError(`Your team already shares ${REPORTS_MAX} reports; unshare one first`);
    const takeover = (await reportsLegacyState(ctx, user.orgId)).takeover;
    return ctx.db.insert("reports", { ...(takeover ? { module: { moduleId: REPORTS_MODULE, report: "deals" } } : {}), orgId: user.orgId, name: cleanName(args.name), createdBy: user._id, shared: args.shared, spec: takeover ? moduleReportSpec(args.spec) : args.spec, updatedAt: Date.now() });
  },
});

async function ownReport(ctx: QueryCtx, reportId: Id<"reports">) {
  const user = await requireUser(ctx);
  const r = await ctx.db.get(reportId);
  const access = await accessFor(ctx, user);
  if (!r || !visibleTo(user, access)(r)) throw new ConvexError("Report not found");
  if (r.createdBy !== user._id && !can(user, "shared.moderate")) throw new ConvexError(refusal("shared.moderate"));
  return { user, access, report: r };
}

/** Rename, share or unshare, or replace the spec. */
export const update = mutation({
  args: { reportId: v.id("reports"), name: v.optional(v.string()), shared: v.optional(v.boolean()), spec: v.optional(reportSpec) },
  handler: async (ctx, args) => {
    const { user, access, report } = await ownReport(ctx, args.reportId);
    if (args.spec) {
      refuseUnread(access, args.spec);
      await checkSpec(ctx, user.orgId, args.spec);
    }
    if (args.shared && !report.shared && (await sharedReports(ctx, user.orgId).take(REPORTS_MAX)).length >= REPORTS_MAX) {
      throw new ConvexError(`Your team already shares ${REPORTS_MAX} reports; unshare one first`);
    }
    await ctx.db.patch(report._id, {
      ...(args.name !== undefined ? { name: cleanName(args.name) } : {}),
      ...(args.shared !== undefined ? { shared: args.shared } : {}),
      ...(args.spec ? { spec: report.module?.moduleId === REPORTS_MODULE ? moduleReportSpec(args.spec) : args.spec } : {}),
      updatedAt: Date.now(),
    });
  },
});

export const remove = mutation({
  args: { reportId: v.id("reports") },
  handler: async (ctx, args) => {
    const { report } = await ownReport(ctx, args.reportId);
    await ctx.db.delete(report._id);
  },
});

/** The spec one run asks for: the one given, checked, or a saved report `user` can see. */
async function specFor(ctx: QueryCtx, user: Doc<"users">, item: { spec?: ReportSpec; reportId?: Id<"reports"> }): Promise<ReportSpec> {
  let spec = item.spec;
  if (item.reportId) {
    const r = await ctx.db.get(item.reportId);
    if (!r || !visibleTo(user, await accessFor(ctx, user))(r)) throw new ConvexError("Report not found");
    spec = legacyReportSpec(r.spec);
  }
  if (!spec) throw new ConvexError("Give a spec or a reportId");
  await checkSpec(ctx, user.orgId, spec);
  return spec;
}

/** A report counts only the records the caller's role sees (CP14), whoever saved it. */
const callerOf = async (ctx: QueryCtx, user: Doc<"users">) => ({ orgId: user.orgId as string, access: await accessFor(ctx, user) });

/** How the workspace's deal money is measured (lib/reports/oneCurrency.ts), but for what the caller's role hides. */
export const dealMoney = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }) => {
    const def = await listedDef(ctx, orgId, "deal");
    return {
      currency: await workspaceCurrency(ctx, orgId),
      fields: def.fields.filter((f) => f.type === "currency" || (f.type === "formula" && f.returns === "currency")).map((f) => f.apiName),
    };
  },
});

/** The caller's record client, its deal money in one currency: every total of deals a report or a target reads. */
export async function moneyClient(ctx: ActionCtx, caller: { orgId: string; access: Access }): Promise<MoneyClient> {
  const { currency, fields }: { currency: string; fields: string[] } = await ctx.runQuery(internal.reports.dealMoney, { orgId: caller.orgId as Id<"organizations"> });
  return oneCurrency(callerClient(ctx, caller), { currency, isMoney: (f) => fields.includes(f), hidden: hiddenFields(caller.access, "deal").includes(CURRENCY_FIELD) });
}

/** The caller's org and the spec to run: the one given, checked, or a saved report the caller can see. */
export const runContext = internalQuery({
  args: { spec: v.optional(reportSpec), reportId: v.optional(v.id("reports")) },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new ConvexError("Not authenticated");
    const spec = await specFor(ctx, user, args);
    return { caller: await callerOf(ctx, user), spec };
  },
});

/**
 * Run a report: `spec` (unsaved, as the builder edits it) or a saved
 * `reportId`. Returns the groups in key order, a subtotal per first key when
 * there are two keys, and the total, with one value per measure. Currency is
 * in cents.
 */
export const run = action({
  args: { spec: v.optional(reportSpec), reportId: v.optional(v.id("reports")) },
  handler: async (ctx, args): Promise<MoneyResponse & { spec: ReportSpec }> => {
    const { caller, spec } = await ctx.runQuery(internal.reports.runContext, args);
    const client = await moneyClient(ctx, caller);
    const res = await asListError(() => client.aggregate(caller.orgId, spec.object, { filter: spec.filter, groupBy: spec.groupBy, measures: plainMeasures(spec.measures) }));
    return { ...res, spec };
  },
});

/** Reports one `runBatch` call may run: a dashboard's tiles. */
export const RUN_BATCH_MAX = 24;
/** Reports one record-service batch reads (RecordClient.aggregateBatch). */
const AGGREGATE_BATCH_MAX = 20;
const batchItem = v.object({ reportId: v.optional(v.id("reports")), spec: v.optional(reportSpec) });

export type BatchSpec = { ok: true; spec: ReportSpec } | { ok: false; error: string };
export type BatchResult = { ok: true; result: MoneyResponse & { spec: ReportSpec } } | { ok: false; error: string };

/** The message a person reads for a report that cannot run; anything else is a failure of the whole batch. */
function tileError(e: unknown): string | null {
  if (e instanceof ListRequestError) return e.message;
  if (!(e instanceof ConvexError)) return null;
  const data: unknown = e.data;
  if (typeof data === "string") return data;
  return data && typeof data === "object" && "message" in data && typeof data.message === "string" ? data.message : "This report is unavailable";
}

/** `runContext` for each item, resolved under one auth read: a tile that is missing, hidden or invalid fails alone. */
export const runBatchContext = internalQuery({
  args: { items: v.array(batchItem) },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new ConvexError("Not authenticated");
    const specs: BatchSpec[] = [];
    for (const item of args.items) {
      try {
        specs.push({ ok: true, spec: await specFor(ctx, user, item) });
      } catch (e) {
        const error = tileError(e);
        if (error === null) throw e;
        specs.push({ ok: false, error });
      }
    }
    return { caller: await callerOf(ctx, user), specs };
  },
});

/**
 * Run resolved specs as `run` runs each: one record-service batch per object
 * (activity reports singly, keeping their projection fence), in item order.
 * A batch the service refuses as a request falls back to single reads, so one
 * bad spec fails only its own tile.
 */
export async function runBatchSpecs(client: Pick<RecordClient, "aggregate" | "aggregateBatch">, orgId: string, specs: readonly BatchSpec[]): Promise<BatchResult[]> {
  const out: BatchResult[] = specs.map((s) => (s.ok ? { ok: false, error: "This report did not run" } : s));
  const request = (spec: ReportSpec) => ({ filter: spec.filter, groupBy: spec.groupBy, measures: plainMeasures(spec.measures) });
  const byObject = new Map<string, { i: number; spec: ReportSpec }[]>();
  specs.forEach((s, i) => {
    if (s.ok) byObject.set(s.spec.object, [...(byObject.get(s.spec.object) ?? []), { i, spec: s.spec }]);
  });
  const single = async ({ i, spec }: { i: number; spec: ReportSpec }) => {
    try {
      out[i] = { ok: true, result: { ...(await client.aggregate(orgId, spec.object, request(spec))), spec } };
    } catch (e) {
      const error = tileError(e);
      if (error === null) throw e;
      out[i] = { ok: false, error };
    }
  };
  await Promise.all([...byObject].map(async ([object, items]) => {
    if (object === ACTIVITY_OBJECT) return void (await Promise.all(items.map(single)));
    for (let start = 0; start < items.length; start += AGGREGATE_BATCH_MAX) {
      const chunk = items.slice(start, start + AGGREGATE_BATCH_MAX);
      if (chunk.length === 1) {
        await single(chunk[0]);
        continue;
      }
      try {
        const results = await client.aggregateBatch(orgId, object, chunk.map((c) => request(c.spec)));
        chunk.forEach(({ i, spec }, k) => { out[i] = { ok: true, result: { ...results[k], spec } }; });
      } catch (e) {
        if (tileError(e) === null) throw e;
        await Promise.all(chunk.map(single));
      }
    }
  }));
  return out;
}

/**
 * Run up to 24 reports (a dashboard's tiles) as `run` runs each, under one
 * auth and access read. The answers align with `items`; each is a result or
 * that tile's own error.
 */
export const runBatch = action({
  args: { items: v.array(batchItem) },
  handler: async (ctx, args): Promise<BatchResult[]> => {
    if (args.items.length > RUN_BATCH_MAX) throw new ConvexError(`At most ${RUN_BATCH_MAX} reports in one batch`);
    if (!args.items.length) return [];
    const { caller, specs }: { caller: { orgId: string; access: Access }; specs: BatchSpec[] } = await ctx.runQuery(internal.reports.runBatchContext, args);
    return runBatchSpecs(await moneyClient(ctx, caller), caller.orgId, specs);
  },
});
