import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, query } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { DEV_ORG_CLERK_ID } from "./lib/demoOrg";
import { getCurrentUser, isDevAuthBypassEnabled } from "./lib";
import { callerClient, requireCaller } from "./records";
import { accessFor } from "./permissions";
import { may } from "./lib/access";
import { readIcps } from "./lib/icpsInterface";
import { modelSettings } from "./lib/recipes";
import { specGate } from "./lib/icps";
import { normalizeDomain, accountIdFor } from "./lib/recordClient";
import { explainGates } from "./lib/fitExplain";
import { audienceIcpIds, companyRow, missingFields, previewScore, researchArgs, runBelongsToOrg, prospectStatus } from "./lib/prospectResearch";
import { createOnboardingRun } from "./programmaticOnboarding";
import { normalizeDomain as researchDomain } from "./lib/researchPipeline";
import { appUrl } from "./lib/runtimeConfig";

type PreviewResult = { canResearch: boolean; results: Array<{ domain: string; status: "fits" | "no" | "unknown"; inCrm: boolean; accountId?: string; fit?: number; icps: Array<{ id: string; name: string }>; reasons: string[]; missing: string[] }> };
const companyArgs = { domain: v.string(), name: v.optional(v.string()), employees: v.optional(v.number()), industry: v.optional(v.string()), country: v.optional(v.string()) };
async function allowed(ctx: import("./_generated/server").QueryCtx, orgId: import("./_generated/dataModel").Id<"organizations">) {
  if ((process.env.PROSPECT_RESEARCH_ORG_IDS ?? "").split(",").map((id) => id.trim()).includes(orgId)) return true;
  if (isDevAuthBypassEnabled() || process.env.CANON_AUTH === "local") {
    const org = await ctx.db.get(orgId);
    return org?.clerkOrgId === DEV_ORG_CLERK_ID;
  }
  return false;
}
export const context = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new ConvexError("Not authenticated");
    const active = (await readIcps(ctx, user.orgId)).filter((i) => i.active);
    const fit = await modelSettings(ctx, user.orgId, "scoring.fit");
    const fields = await ctx.db.query("researchAgents").withIndex("by_orgId_and_slug", (q) => q.eq("orgId", user.orgId)).collect();
    return { canResearch: await allowed(ctx, user.orgId), gates: active.map((i) => specGate(i.key, i.spec, fit)), names: Object.fromEntries(active.map((i) => [i.key, i.name])), labels: Object.fromEntries(fields.map((f) => [`custom.${f.slug}`, f.label])) };
  },
});
export const highlightSettings = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new ConvexError("Not authenticated");
    const active = (await readIcps(ctx, user.orgId)).filter(i => i.active);
    const audiences = !may(await accessFor(ctx, user), "contact", "read") ? [] : await ctx.db.query("audiences").withIndex("by_orgId_and_createdBy", q => q.eq("orgId", user.orgId).eq("createdBy", user._id)).collect();
    const named = audiences.map(a => ({name: a.name, ids: audienceIcpIds(a)}));
    return {hasAudiences: audiences.length > 0, icps: active.map(i => {
      const names = named.filter(a => a.ids.includes(i.key)).map(a => a.name);
      return {id: i.key, name: i.name, inMyAudiences: names.length > 0, audiences: names};
    })};
  },
});
export const fitPreview = action({
  args: { companies: v.array(v.object({ ...companyArgs, authorTitle: v.optional(v.string()) })) },
  handler: async (ctx, { companies }): Promise<PreviewResult> => {
    if (companies.length > 25) throw new ConvexError("Preview at most 25 companies per call.");
    const caller = await requireCaller(ctx, { read: true });
    const config = await ctx.runQuery(internal.prospectResearch.context, {});
    const client = callerClient(ctx, caller);
    const results = await Promise.all(companies.map(async (company) => {
      const domain = normalizeDomain(company.domain);
      const listed = await client.listRegister(caller.orgId, "account", { filter: [{ field: "domain", op: "eq", value: domain }], limit: 1 });
      const record = listed.rows[0];
      const account = record ? await client.get(caller.orgId, record.id) : null;
      const stored = account?.account;
      const row = stored ?? companyRow(company);
      const score = stored ? { status: (stored.icpIds ?? []).some((id) => id in config.names) ? "fits" as const : "no" as const, fit: stored.fit, icpIds: stored.icpIds ?? [] } : previewScore(row, config.gates);
      const missing = stored ? [] : missingFields(row, config.gates, config.labels);
      // The gate treats a missing value as a fail; to a reader it is "cannot tell yet", so say so.
      const status = !config.gates.length || (!stored && score.status === "no" && missing.some((m) => ["industry", "country", "employees"].includes(m))) ? "unknown" as const : score.status;
      return {
        domain, status, inCrm: Boolean(stored),
        ...(stored ? { accountId: stored.id } : {}), ...("fit" in score ? { fit: score.fit } : {}),
        icps: score.icpIds.filter((id) => id in config.names).map((id) => ({ id, name: config.names[id] })),
        reasons: config.gates.length ? explainGates({ ...row, icpIds: score.icpIds }, config.gates, "fit" in score ? score.fit ?? 0 : 0, (id) => config.names[id])?.reasons.map((r) => r.text) ?? [] : ["This workspace has no active ICP."],
        missing,
      };
    }));
    return { canResearch: config.canResearch, results };
  },
});
export const startRun = internalMutation({
  args: { accountId: v.string(), domain: v.string(), handle: v.optional(v.string()), postUrl: v.optional(v.string()), evidence: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user || !(await allowed(ctx, user.orgId))) throw new ConvexError("Prospect research is not enabled for this workspace.");
    const research = researchArgs(args, user.orgId);
    // A failed run must not block the next click: retire its key so a new run can start.
    const prior = await ctx.db.query("onboardingRuns").withIndex("by_externalId", (q) => q.eq("externalId", research.externalId)).first();
    if (prior?.status === "failed") await ctx.db.patch(prior._id, { externalId: `${research.externalId}:failed:${prior._id}` });
    return createOnboardingRun(ctx, { ...research, accountId: args.accountId, orgId: user.orgId, requestedByUserId: user._id, replyStatus: "none", rateLimitKey: `prospect:${user.orgId}`, rateLimitRule: { limit: 20, windowMs: 3600000 } });
  },
});
export const startResearch = action({
  args: { ...companyArgs, source: v.literal("x"), handle: v.optional(v.string()), postUrl: v.optional(v.string()), evidence: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ runId: string; status: string; shareUrl: string | null; accountId: string; deduplicated: boolean }> => {
    const caller = await requireCaller(ctx);
    const config = await ctx.runQuery(internal.prospectResearch.context, {});
    if (!config.canResearch) throw new ConvexError("Prospect research is not enabled for this workspace.");
    const domain = researchDomain(normalizeDomain(args.domain));
    const row = companyRow(args);
    const key = `ext:${caller.orgId}:${domain}`;
    await ctx.runAction(api.records.upsert, { object: "account", accounts: [{ domain, name: args.name?.trim() || domain, industry: row.industry, country: row.country, employees: row.employees }], idempotencyKey: `${key}:${crypto.randomUUID()}` });
    const found = await callerClient(ctx, caller).listRegister(caller.orgId, "account", { filter: [{ field: "domain", op: "eq", value: domain }], limit: 1 });
    const accountId = found.rows[0]?.id;
    if (!accountId) throw new ConvexError("Company not found.");
    const run = await ctx.runMutation(internal.prospectResearch.startRun, { accountId, domain, handle: args.handle, postUrl: args.postUrl, evidence: args.evidence });
    // The run has started; a refused note (for example no activity permission) must not fail the click.
    if (!run.deduplicated) await ctx.runAction(api.objects.callScoped, { object: "account", id: accountId, method: "logActivity", args: { kind: "note", values: { body: `Prospect research: ${run.shareUrl ?? run.sharePath}` } }, idempotencyKey: `${key}:${run.runId}` }).catch(() => null);
    return { runId: run.runId, status: prospectStatus(run.status), shareUrl: run.shareUrl, accountId, deduplicated: run.deduplicated };
  },
});
export const researchStatus = query({
  args: { runId: v.id("onboardingRuns") },
  handler: async (ctx, { runId }) => {
    const user = await getCurrentUser(ctx);
    const run = await ctx.db.get(runId);
    if (!user || !runBelongsToOrg(run, user.orgId) || !run) throw new ConvexError("Research run not found.");
    const session = await ctx.db.get(run.sessionId);
    return { runId, domain: run.domain, status: prospectStatus(run.status), events: (session?.events ?? []).map((e) => ({ at: e.at, text: e.text })), shareUrl: appUrl() ? `${appUrl()}${run.sharePath}` : null, accountId: run.accountId ?? accountIdFor(run.domain), ...(run.error ? { error: run.error } : {}), ...(run.result ? { summary: { companyName: run.result.company?.name, tamTotal: run.result.tamTotal, leadCount: run.result.leads.length } } : {}) };
  },
});
