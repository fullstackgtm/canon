import { requireWritableAgent } from "./agentIdentityData";
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { rehearseArg, trialCtx } from "./lib/rehearsal";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { getCurrentUser, requireUser } from "./lib";
import { accessFor, requireWriteAccess } from "./permissions";
import { sha256 } from "./lib/modules/shares";
import { viewAccessible } from "./lib/reports/viewAccess";
import { present } from "./lib/reports/present";
import { currencyCode } from "../modules/kernel/text";

const visibility = v.union(v.literal("workspace"), v.literal("public"));
const snapshot = { title: v.string(), headers: v.array(v.string()), rows: v.array(v.array(v.string())), total: v.array(v.string()), truncated: v.boolean(), note: v.optional(v.string()) };
async function policy(ctx: QueryCtx, orgId: Id<"organizations">) {
  return (await ctx.db.query("reportViewPolicies").withIndex("by_orgId", q => q.eq("orgId", orgId)).unique())?.publicSharing ?? "admins";
}
async function context(ctx: QueryCtx, reportId: Id<"reports">, asked: "workspace" | "public", viewId?: Id<"reportViews">) {
  const user = await requireUser(ctx);
  const access = await accessFor(ctx, user);
  if (access.preview) throw new ConvexError(`You are viewing as ${access.preview.asName}: changes are off until you exit the preview`);
  const report = await ctx.db.get(reportId);
  if (!report || report.orgId !== user.orgId || (!report.shared && report.createdBy !== user._id) || report.module?.moduleId !== "@canon/reports") throw new ConvexError("Report not found");
  const view = viewId ? await ctx.db.get(viewId) : null;
  if (viewId && (!view || view.orgId !== user.orgId || view.reportId !== reportId || view.revokedAt !== undefined || (view.createdBy !== user._id && user.role !== "admin"))) throw new ConvexError("View not found");
  const vis = view?.visibility ?? asked;
  if (vis === "public" && user.role !== "admin" && await policy(ctx, user.orgId) !== "members") throw new ConvexError("Only admins may share publicly");
  return { user, report, view, vis };
}
export const buildContext = internalQuery({
  args: { reportId: v.id("reports"), visibility, viewId: v.optional(v.id("reportViews")) },
  handler: async (ctx, a) => {
    const { report, view } = await context(ctx, a.reportId, a.visibility, a.viewId);
    const org = await ctx.db.get(report.orgId);
    return { report, version: view?.version ?? 0, currency: currencyCode(org?.defaultCurrency) };
  },
});
export const publish = internalMutation({
  args: { reportId: v.id("reports"), viewId: v.optional(v.id("reportViews")), visibility, tokenHash: v.string(), expectedVersion: v.number(), expectedReport: v.string(), snapshot: v.object(snapshot) },
  handler: async (ctx, a) => {
    const { user, report, view, vis } = await context(ctx, a.reportId, a.visibility, a.viewId);
    if (JSON.stringify(report) !== a.expectedReport || (view?.version ?? 0) !== a.expectedVersion) throw new ConvexError("The report or view changed. Try again.");
    if (JSON.stringify(a.snapshot).length > 250_000) throw new ConvexError("This snapshot is too large. Add report filters first.");
    if (!view && (await ctx.db.query("reportViews").withIndex("by_orgId_reportId", q => q.eq("orgId", user.orgId).eq("reportId", report._id)).take(100)).length >= 100) throw new ConvexError("This report already has 100 views. Refresh an existing view instead.");
    const version = a.expectedVersion + 1;
    const viewId = view?._id ?? await ctx.db.insert("reportViews", { orgId: user.orgId, reportId: report._id, createdBy: user._id, tokenHash: a.tokenHash, visibility: vis, version });
    if (view) await ctx.db.patch(view._id, { version });
    await ctx.db.insert("reportViewVersions", { viewId, version, publishedAt: Date.now(), ...a.snapshot });
    return viewId;
  },
});
export const create = action({
  args: { reportId: v.id("reports"), visibility, viewId: v.optional(v.id("reportViews")), ...rehearseArg },
  handler: async (real, { rehearse, ...a }): Promise<{ viewId: Id<"reportViews">; path: string | null }> => {
    const ctx = trialCtx(real, rehearse);
    await requireWritableAgent(ctx);
    const c = await ctx.runQuery(internal.reportViews.buildContext, a);
    const run = await ctx.runAction(api.modules.report, { module: "@canon/reports", reportId: a.reportId });
    if (run.behind) throw new ConvexError("The report is still syncing. Try again shortly.");
    const fields = run.fields;
    const info = (name: string) => fields.find(f => f.name === name);
    const members = await ctx.runQuery(api.users.list, {});
    const p = present(run.spec, run, run.spec.groupBy.map(g => info(g.field)), run.spec.measures.map(m => info(m.field ?? "")), members, [], c.currency);
    const format = (i: number, n: number | null) => run.spec.display?.shares?.[i]
      ? n === null || !p.total[i] ? "-" : (n / p.total[i]! * 100).toFixed(1) + "%"
      : p.format(i, n);
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
    const viewId = await ctx.runMutation(internal.reportViews.publish, { ...a, tokenHash: await sha256(token), expectedVersion: c.version, expectedReport: JSON.stringify(c.report), snapshot: { title: c.report.name, headers: [...p.keyLabels, ...p.measureLabels.map((label, i) => run.spec.display?.shares?.[i] ? "% of " + label : label)], rows: p.groups.map(g => [...g.labels, ...g.values.map((n, i) => format(i, n))]), total: p.total.map((n, i) => format(i, n)), truncated: p.truncated, ...(p.note ? { note: p.note } : {}) } });
    return { viewId, path: a.viewId ? null : (a.visibility === "public" ? "/report-view" : "/dashboard/report-view") + "#" + token };
  },
});
export const list = query({ args: { reportId: v.id("reports") }, handler: async (ctx, a) => {
  const user = await requireUser(ctx);
  const rows = await ctx.db.query("reportViews").withIndex("by_orgId_reportId", q => q.eq("orgId", user.orgId).eq("reportId", a.reportId)).take(100);
  return rows.filter(r => r.createdBy === user._id || user.role === "admin").map(({ tokenHash: _, ...r }) => r);
} });
export const revoke = mutation({ args: { reportId: v.id("reports"), viewId: v.id("reportViews") }, handler: async (ctx, a) => {
  const user = await requireUser(ctx);
  await requireWriteAccess(ctx, user);
  const view = await ctx.db.get(a.viewId);
  if (!view || view.orgId !== user.orgId || view.reportId !== a.reportId || (view.createdBy !== user._id && user.role !== "admin")) throw new ConvexError("View not found");
  await ctx.db.patch(view._id, { revokedAt: Date.now() });
} });
export const read = query({ args: { token: v.string(), version: v.optional(v.number()) }, handler: async (ctx, a) => {
  if (!/^[a-f0-9]{64}$/.test(a.token)) return null;
  const hash = await sha256(a.token);
  const view = await ctx.db.query("reportViews").withIndex("by_tokenHash", q => q.eq("tokenHash", hash)).unique();
  const org = view ? await ctx.db.get(view.orgId) : null;
  const user = await getCurrentUser(ctx);
  if (!viewAccessible(view, user?.orgId, org?.clerkDeletedAt !== undefined) || !view) return null;
  // Deleting a report ends its links: nobody could revoke them after that.
  if (!await ctx.db.get(view.reportId)) return null;
  const result = await ctx.db.query("reportViewVersions").withIndex("by_viewId_version", q => q.eq("viewId", view._id).eq("version", a.version ?? view.version)).unique();
  if (!result) return null;
  const { version, publishedAt, title, headers, rows, total, truncated, note } = result;
  return { version, publishedAt, title, headers, rows, total, truncated, note, latest: view.version };
} });
export const settings = query({ args: {}, handler: async ctx => { const user = await requireUser(ctx); return { publicSharing: await policy(ctx, user.orgId), admin: user.role === "admin" }; } });
export const setPolicy = mutation({ args: { publicSharing: v.union(v.literal("admins"), v.literal("members")) }, handler: async (ctx, a) => {
  const user = await requireUser(ctx);
  await requireWriteAccess(ctx, user);
  if (user.role !== "admin") throw new ConvexError("Admins only");
  const row = await ctx.db.query("reportViewPolicies").withIndex("by_orgId", q => q.eq("orgId", user.orgId)).unique();
  if (row) await ctx.db.patch(row._id, a); else await ctx.db.insert("reportViewPolicies", { orgId: user.orgId, ...a });
} });
