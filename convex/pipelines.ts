import { pipelinesSaveArgs } from "./lib/objects/validators";
import { ConvexError } from "convex/values";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { getCurrentUser, requireCap, logDataModelChange } from "./lib";
import { accessFor, visibleDeals } from "./permissions";
import { canReadDealMoney, fieldLevel, permissionOf, seesEveryRecord } from "./lib/access";
import { planPipelineSave, resolvePipelines, stageOf, totalDealMoney, type Pipeline, type PipelineInput } from "./lib/pipelines";
import type { Provenance } from "../recipes/templates.ts";
import { resolveObjectDef, STANDARD_OBJECTS, type OrgObjectExtension } from "./lib/objects/registry";
import { fromStored, toStored } from "./lib/objects/validators";

/** Deals `totals` reads; past it the totals say they are partial. */
const TOTALS_CAP = 5000;

async function readState(ctx: QueryCtx, orgId: Id<"organizations">) {
  const defRow = await ctx.db.query("objectDefs").withIndex("by_orgId_apiName", (q) => q.eq("orgId", orgId).eq("apiName", "deal")).unique();
  const ext = defRow ? fromStored<OrgObjectExtension>(defRow) : undefined;
  const field = resolveObjectDef(STANDARD_OBJECTS.deal, ext).byApiName.get("stage");
  const options = field && "options" in field ? field.options : [];
  const rows = await ctx.db.query("dealPipelines").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(100);
  const stored = rows.map((r) => ({ id: r._id as string, name: r.name, stages: r.stages, createdAt: r.createdAt }));
  return { defRow, ext, options, stored };
}

/** The org's deal pipelines, default first, with each stage's probability and forecast category. */
export async function orgPipelines(ctx: QueryCtx, orgId: Id<"organizations">): Promise<Pipeline[]> {
  const { options, stored } = await readState(ctx, orgId);
  return resolvePipelines(options, stored);
}

export const list = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    return user ? orgPipelines(ctx, user.orgId) : null;
  },
});

/**
 * Deal count and amount (cents) per stage value; "" is deals with no stage. A
 * list, not an object: a CRM's stage names are not valid Convex object keys.
 */
export const totals = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const access = await accessFor(ctx, user);
    const deal = permissionOf(access, "deal");
    if (!deal.read || deal.fields.stage === "hidden") return null;
    const deals = await visibleDeals(ctx, user.orgId, access, TOTALS_CAP + 1);
    const partial = deals.length > TOTALS_CAP;
    const amounts = !partial && canReadDealMoney(access);
    const byStage = new Map<string, typeof deals>();
    for (const d of deals.slice(0, TOTALS_CAP)) {
      const stage = d.stage ?? "";
      const bucket = byStage.get(stage) ?? [];
      bucket.push(d);
      byStage.set(stage, bucket);
    }
    const stages = [...byStage].map(([stage, bucket]) => {
      const money = amounts ? totalDealMoney(bucket) : null;
      return { stage, count: bucket.length, amount: money?.cents ?? null, currency: money?.currency ?? null };
    });
    return { stages, partial };
  },
});

/** Create a pipeline (`pipelineId` null) or replace one, with its full ordered stage list. Admins and managers. */
export const save = mutation({
  args: pipelinesSaveArgs,
  handler: async (ctx, args) => {
    const user = await requireCap(ctx, "pipelines.edit");
    if (args.removedStages?.length) {
      const access = await accessFor(ctx, user);
      if (access.preview || !seesEveryRecord(access, "deal") || fieldLevel(access, "deal", "stage") === "hidden") {
        throw new ConvexError("Ask an admin who can see all deals and their stages to remove this stage.");
      }
    }
    const target = args.pipelineId === null ? { kind: "new" as const } : { kind: "existing" as const, id: args.pipelineId === "default" ? null : args.pipelineId };
    const before = args.removedStages?.length ? await orgPipelines(ctx, user.orgId) : [];
    await savePipeline(ctx, user.orgId, { target, name: args.name, stages: args.stages, removedStages: args.removedStages });
    const removed = (args.removedStages ?? []).map((value) => stageOf(before, value)?.stage.label ?? value);
    await logDataModelChange(ctx, user, { object: "deal", kind: "pipeline_saved", summary: `Saved pipeline ${args.name.trim()}${removed.length ? `. Removed ${removed.join(", ")}` : ""}` });
    return null;
  },
});

/** Write a checked pipeline save and return the pipeline it saved, the plan's last write. A recipe's template installs through it. */
export async function savePipeline(ctx: MutationCtx, orgId: Id<"organizations">, input: PipelineInput, recipe?: Provenance): Promise<Id<"dealPipelines">> {
  const { defRow, ext, options, stored } = await readState(ctx, orgId);
  const plan = planPipelineSave(options, stored, input);
  if (!plan.ok) throw new ConvexError(plan.error);
  const occupied: string[] = [];
  for (const value of input.removedStages ?? []) {
    const deal = await ctx.db.query("deals").withIndex("by_orgId_stage_archivedAt", (q) => q.eq("orgId", orgId).eq("stage", value)).first();
    if (deal) occupied.push(options.find((o) => o.value === value)?.label ?? value);
  }
  if (occupied.length) throw new ConvexError(`Undo removal of ${occupied.join(", ")}. Deals still use ${occupied.length > 1 ? "these stages" : "this stage"}. Archived deals count too.`);
  const picklistOptions = toStored({ ...ext?.picklistOptions, stage: plan.options });
  if (defRow) await ctx.db.patch(defRow._id, { picklistOptions, updatedAt: Date.now() });
  else await ctx.db.insert("objectDefs", { orgId, apiName: "deal", registryVersion: 0, customFields: [], picklistOptions, updatedAt: Date.now() });
  let createdAt = Date.now();
  let saved: Id<"dealPipelines"> | null = null;
  for (const [i, w] of plan.writes.entries()) {
    const mine = i === plan.writes.length - 1 && recipe ? { recipe } : {};
    if (w.kind === "insert") saved = await ctx.db.insert("dealPipelines", { orgId, name: w.name, stages: w.stages, createdAt: createdAt++, ...mine });
    else {
      const row = await ctx.db.get(w.id as Id<"dealPipelines">);
      if (!row || row.orgId !== orgId) throw new ConvexError("That pipeline no longer exists");
      await ctx.db.patch(row._id, { name: w.name, stages: w.stages });
      saved = row._id;
    }
  }
  return saved!;
}
