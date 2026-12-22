"use node";

import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, type ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { hygienePolicy, hygieneRules } from "./lib/hygienePolicy";
import { OPPORTUNITY_RULE_CAP, partialReason, readWorkspace, workspaceAudit, workspaceHealth, workspacePlan, type AuditCoverage } from "./lib/workspaceAudit";
import { patchPlanToMarkdown } from "../engine/src/format.ts";
import { suggestValues } from "../engine/src/suggest.ts";
import type { CanonicalGtmSnapshot, PatchPlan } from "../engine/src/types.ts";

async function audit(ctx: ActionCtx, orgId: Id<"organizations">, options: {
  today?: string; staleDealDays?: number; source?: "sync" | "manual";
} = {}) {
  async function attempt() {
    const before = await ctx.runQuery(internal.integrations.auditSyncState, { orgId });
    const workspace = await readWorkspace(async (table, cursor, limit) => {
      const page = await ctx.runQuery(internal.hygiene.auditPage, { table, cursor, limit, orgId });
      if (!page.continuation) return page;
      // Only a single company chain remains. Detect cycles across query boundaries too.
      const seen = new Set(page.continuation.visited);
      const [row] = JSON.parse(page.json);
      type CompanyId = Id<"canonEntities">;
      let start: CompanyId | undefined = page.continuation.next;
      walk: while (start && !seen.has(start)) {
        const path: { visited: CompanyId[]; next?: CompanyId } =
          await ctx.runQuery(internal.hygiene.companyMergePage, { orgId, start });
        for (const id of path.visited) {
          if (seen.has(id)) break walk;
          seen.add(id);
          row.stream = id;
          if (table === "deals") row.accountId = id;
        }
        start = path.next;
      }
      return { ...page, json: JSON.stringify([row]), resetPageSize: true };
    });
    const after = await ctx.runQuery(internal.integrations.auditSyncState, { orgId });
    // Matching mirror passes cannot distinguish a stable workspace from a
    // pause between sync stages. Both sync observations must also be clean.
    const { coverage } = workspace;
    if ([...before, ...after].some(state => state?.syncing)) coverage.reason = "syncing";
    else if (JSON.stringify(before) !== JSON.stringify(after)) coverage.reason = "changed";
    else if (after.some(state => state?.failed)) coverage.reason = "failed";
    const notes = after.flatMap(state => state?.note ? [state.note] : []);
    if (notes.length) coverage.notes = notes;
    coverage.complete = !coverage.reason;
    return workspace;
  }
  for (let tries = 1; ; tries++) {
    const workspace = await attempt();
    const { reason } = workspace.coverage;
    if (tries === 1 && options.source !== "sync" && (reason === "changed" || reason === "syncing")) continue;
    if (tries > 1) workspace.coverage.attempts = tries;
    const model = await ctx.runQuery(internal.hygiene.modelFor, { orgId });
    const policy = hygienePolicy(model, options.today);
    if (options.staleDealDays !== undefined) policy.staleDealDays = options.staleDealDays;
    return workspaceAudit(workspace, policy, hygieneRules(model));
  }
}

function slicePlan(plan: PatchPlan, count: number): PatchPlan {
  const findings = plan.findings.slice(0, count);
  const ids = new Set(findings.map(f => f.id));
  return {
    ...plan, findings,
    evidence: plan.evidence?.slice(0, count),
    pipelineFindings: plan.pipelineFindings?.filter(f => ids.has(f.id)),
    operations: plan.operations.filter(op => op.findingIds?.some(id => ids.has(id))),
  };
}

export type Preview = {
  plan: PatchPlan; markdown?: string; coverage: AuditCoverage; byRule: Record<string, number>;
  totalFindings: number; totalOperations: number; truncated: boolean;
};

export const preview = internalAction({
  args: {
    orgId: v.id("organizations"), rule: v.optional(v.string()), staleDealDays: v.optional(v.number()),
    today: v.optional(v.string()), format: v.optional(v.union(v.literal("json"), v.literal("markdown"))),
  },
  handler: async (ctx, args): Promise<Preview> => {
    const { plan, coverage, byRule, totalFindings, totalOperations } = workspacePlan(await audit(ctx, args.orgId, args), { rule: args.rule, limit: 20 });
    for (let count = plan.findings.length; ; count = Math.floor(count / 2)) {
      const sample = slicePlan(plan, count);
      const truncated = count < totalFindings || sample.operations.length < totalOperations;
      sample.summary = (coverage.notes ? coverage.notes.join(" ") + " " : "") + (coverage.complete ? "" : partialReason(coverage.reason) + " " + (coverage.attempts === 2 ? "Checked twice. " : "")) +
        `Showing ${count} of ${totalFindings} findings and ${sample.operations.length} of ${totalOperations} operations.`;
      const result = { plan: sample, coverage, byRule, totalFindings, totalOperations, truncated,
        markdown: args.format === "markdown" ? patchPlanToMarkdown(sample) : undefined };
      if (count === 0 || Buffer.byteLength(JSON.stringify(result)) <= 48_000) return result;
    }
  },
});

const PATCH_PLAN_OPERATION_CAP = 500;
const PATCH_PLAN_DOCUMENT_BYTES_CAP = 700_000;
export type PlanResult =
    | { status: "created"; patchPlanId: Id<"patchPlans">; operationCount: number; storedOperationCount: number; truncated: boolean }
    | { status: "nothing_to_patch"; rule: string; message: string }
    | { status: "manual_review"; rule: string; message: string };

// Account for each operation together with its review material. A large
// group is indivisible, but must not crowd out a later group that fits.
function selectOperations(plan: PatchPlan, total: number) {
  const review = slicePlan(plan, 0);
  review.summary = `${plan.summary} Stored ${total} of ${total} operation(s).`;
  let bytes = Buffer.byteLength(JSON.stringify(review));
  for (const op of plan.operations) {
    const findings = plan.findings.filter(f => op.findingIds?.includes(f.id));
    const evidence = plan.evidence?.filter(e => op.evidenceIds?.includes(e.id)) ?? [];
    const pipeline = plan.pipelineFindings?.filter(f => op.findingIds?.includes(f.id)) ?? [];
    // One extra byte per item covers its comma in the enclosing array.
    const cost = [op, ...findings, ...evidence, ...pipeline].reduce((n, row) => n + Buffer.byteLength(JSON.stringify(row)) + 1, 0);
    if (bytes + cost > PATCH_PLAN_DOCUMENT_BYTES_CAP) continue;
    bytes += cost;
    review.operations.push(op);
    review.findings.push(...findings);
    review.evidence?.push(...evidence);
    review.pipelineFindings?.push(...pipeline);
  }
  review.summary = review.operations.length === total ? plan.summary
    : `${plan.summary} Stored ${review.operations.length} of ${total} operation(s).`;
  return review;
}

async function suggestionSnapshot(ctx: ActionCtx, orgId: Id<"organizations">, plan: PatchPlan, snapshot: CanonicalGtmSnapshot) {
  const groups = plan.operations.filter(op => op.operation === "merge_records");
  if (!groups.length) return snapshot;
  // One rule per plan. Survivor ranking needs all the original canonical
  // fields, but only for members of groups that fit the review document.
  const selected: CanonicalGtmSnapshot = { ...snapshot, accounts: [], contacts: [], deals: [] };
  const ids = groups.flatMap(op => Array.isArray(op.beforeValue) ? op.beforeValue.map(String) : []);
  for (let i = 0; i < ids.length; i += 8) {
    const rows = await ctx.runQuery(internal.hygiene.survivorRows, { orgId, object: groups[0].objectType, ids: ids.slice(i, i + 8) });
    selected.accounts.push(...rows.accounts);
    selected.contacts.push(...rows.contacts);
    selected.deals.push(...rows.deals);
  }
  return selected;
}

export const createPlan = internalAction({
  args: { orgId: v.id("organizations"), userId: v.id("users"), rule: v.string(), today: v.optional(v.string()) },
  handler: async (ctx, args): Promise<PlanResult> => {
    const workspace = await audit(ctx, args.orgId, args);
    const { snapshot, coverage } = workspace;
    if (!coverage.complete) {
      return { status: "manual_review", rule: args.rule, message: partialReason(coverage.reason) + " Run a full check before creating a plan." };
    }
    const { plan, totalOperations } = workspacePlan(workspace, { rule: args.rule, limit: PATCH_PLAN_OPERATION_CAP, operationsOnly: true });
    const reviewDocument = selectOperations(plan, totalOperations);
    if (totalOperations && !reviewDocument.operations.length) {
      return { status: "manual_review", rule: args.rule, message: "These groups are too large to store safely. Review them manually." };
    }
    if (plan.operations.length === 0) {
      return {
        status: "nothing_to_patch",
        rule: args.rule,
        message: `Nothing to patch for ${args.rule}.`,
      };
    }

    const records = await suggestionSnapshot(ctx, args.orgId, reviewDocument, snapshot);
    const suggestions = new Map(suggestValues(reviewDocument, records).map(s => [s.operationId, s]));
    const storedOperations = reviewDocument.operations.map(op => ({
      ...op, packageOpId: op.id, suggestion: suggestions.get(op.id),
    }));
    const persisted: { patchPlanId: Id<"patchPlans"> } = await ctx.runMutation(internal.hygiene.persistRulePlan, {
      userId: args.userId,
      orgId: args.orgId,
      rule: args.rule,
      summary: plan.summary,
      operations: storedOperations,
      document: JSON.parse(JSON.stringify(reviewDocument)),
      foundOperationCount: totalOperations,
    });
    await ctx.runMutation(internal.opportunities.markPlannedForRule, {
      orgId: args.orgId,
      rule: args.rule,
      planId: persisted.patchPlanId,
      objectIds: storedOperations.map((operation) => operation.objectId),
    });
    return {
      status: "created",
      patchPlanId: persisted.patchPlanId,
      operationCount: totalOperations,
      storedOperationCount: storedOperations.length,
      truncated: storedOperations.length < totalOperations,
    };
  },
});

async function activeCrmIntegration(ctx: ActionCtx, orgId: Id<"organizations">) {
  const rows = await ctx.runQuery(internal.healthSnapshots.activeCrmIntegrations, { orgId });
  return rows[0] ?? null;
}

function opportunitiesFromPlan(findings: PatchPlan["findings"], snapshot: CanonicalGtmSnapshot, totals: Record<string, number>) {
  const labels = new Map(findings.map(finding => [finding.objectId, finding.objectId]));
  for (const row of snapshot.accounts) {
    if (labels.has(row.id)) labels.set(row.id, row.name || row.domain || row.id);
  }
  for (const row of snapshot.deals) {
    if (labels.has(row.id)) labels.set(row.id, row.name || row.id);
  }
  for (const row of snapshot.contacts) {
    if (!labels.has(row.id)) continue;
    const name = [row.firstName, row.lastName].filter(Boolean).join(" ").trim();
    labels.set(row.id, name || row.email || row.id);
  }
  return findings.map(finding => ({
    rule: finding.ruleId,
    severity: finding.severity,
    objectType: finding.objectType,
    objectId: finding.objectId,
    objectLabel: (labels.get(finding.objectId) ?? finding.objectId).slice(0, 180),
    summary: (finding.summary || finding.title).slice(0, 280),
    truncated: totals[finding.ruleId] > OPPORTUNITY_RULE_CAP,
  }));
}

type Candidates = Map<string, Map<string, Id<"crmOpportunities">[]>>;

async function resolutionCandidates(ctx: ActionCtx, orgId: Id<"organizations">) {
  const candidates: Candidates = new Map();
  for (const status of ["open", "planned"] as const) {
    let cursor: string | null = null;
    while (true) {
      const page: { rows: { rule: string; objectId: string; _id: Id<"crmOpportunities"> }[]; isDone: boolean; continueCursor: string } =
        await ctx.runQuery(internal.opportunities.nonTerminalRulesPage, { orgId, status, cursor });
      for (const { rule, objectId, _id } of page.rows) {
        const objects = candidates.get(rule) ?? new Map<string, Id<"crmOpportunities">[]>();
        const ids = objects.get(objectId) ?? [];
        ids.push(_id);
        objects.set(objectId, ids);
        candidates.set(rule, objects);
      }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
  }
  return candidates;
}

async function replaceOpportunitiesForSnapshot(
  ctx: ActionCtx,
  args: {
    orgId: Id<"organizations">;
    integrationId?: Id<"integrations">;
    provider: string;
    checkId: Id<"healthChecks">;
    opportunities: ReturnType<typeof opportunitiesFromPlan>;
    vanished: Candidates;
  },
) {
  const byRule = new Map<string, ReturnType<typeof opportunitiesFromPlan>>();
  for (const op of args.opportunities) {
    const rows = byRule.get(op.rule) ?? [];
    rows.push(op);
    byRule.set(op.rule, rows);
  }

  const rules = new Set(args.vanished.keys());
  for (const rule of byRule.keys()) rules.add(rule);

  for (const rule of rules) {
    const incoming = byRule.get(rule) ?? [];

    let cleanupCursor: string | null = null;
    while (true) {
      const page: { isDone: boolean; continueCursor: string } = await ctx.runMutation(
        internal.opportunities.cleanupResolvedRulePage,
        { orgId: args.orgId, rule, checkId: args.checkId, cursor: cleanupCursor },
      );
      if (page.isDone) break;
      cleanupCursor = page.continueCursor;
    }

    const ids = [...(args.vanished.get(rule)?.values() ?? [])].flat();
    for (let start = 0; start < ids.length; start += OPPORTUNITY_RULE_CAP) {
      await ctx.runMutation(internal.opportunities.resolveVanishedRulePage, {
        orgId: args.orgId, rule, checkId: args.checkId, ids: ids.slice(start, start + OPPORTUNITY_RULE_CAP),
      });
    }

    await ctx.runMutation(internal.opportunities.upsertIncomingRule, {
      orgId: args.orgId,
      integrationId: args.integrationId,
      provider: args.provider,
      checkId: args.checkId,
      rule,
      opportunities: incoming,
    });
  }
}

export type Capture =
  | { score: number | null; findings: number; coverage: AuditCoverage }
  | { message: string; lastReading: { at: number; score: number | null; findings: number; coverage?: AuditCoverage } | null };

export const capture = internalAction({
  args: {
    orgId: v.id("organizations"), source: v.union(v.literal("manual"), v.literal("sync")),
    syncRunId: v.optional(v.id("integrationSyncRuns")), checkId: v.id("healthChecks"),
  },
  handler: async (ctx, { orgId, source, syncRunId, checkId }): Promise<Capture> => {
    try {
      const workspace = await audit(ctx, orgId, { source });
      const { snapshot, coverage } = workspace;
      // Subtract every failing ID from stored candidates as we score. This is
      // independent of the 500 new rows we keep and needs no full findings list.
      const vanished: Candidates = coverage.complete ? await resolutionCandidates(ctx, orgId) : new Map();
      const { entry, sample } = workspaceHealth(workspace, (rule, id) => vanished.get(rule)?.delete(id));

      if (coverage.complete) {
        const integration = await activeCrmIntegration(ctx, orgId);
        await replaceOpportunitiesForSnapshot(ctx, {
          orgId, checkId, vanished,
          integrationId: integration?._id,
          provider: integration?.provider ?? snapshot.provider ?? "convex",
          opportunities: opportunitiesFromPlan(sample, snapshot, entry.byRule),
        });
      }
      await ctx.runMutation(internal.healthSnapshots.finish, {
        orgId,
        source, checkId,
        coverage: { ...coverage, syncRunId },
        score: entry.score,
        findings: entry.findings,
        weightedFindings: entry.weightedFindings,
        records: entry.records,
        severityCounts: entry.severityCounts,
        byObjectType: coverage.complete ? entry.byObjectType : {},
        byRule: entry.byRule,
      });
      return { score: coverage.complete ? entry.score : null, findings: entry.findings, coverage };
    } catch (error) {
      await ctx.runMutation(internal.healthSnapshots.expire, { checkId });
      throw error;
    }
  },
});
