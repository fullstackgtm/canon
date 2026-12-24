import assert from "node:assert/strict";
import test from "node:test";
import { planImportedPipelines, planPipelineSave, resolvePipelines, stageOf, type PipelineWrite, type StoredPipeline } from "../convex/lib/pipelines.ts";
import { matchPicklistOption, resolveObjectDef, STANDARD_OBJECTS, withPicklistOption, type PicklistOption } from "../convex/lib/objects/registry.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { addStage, stageId } from "../src/app/dashboard/customization/pipeline-draft.ts";

test("moving the latest draft stage past another draft and a saved stage keeps its edit target", () => {
  const first = addStage(resolvePipelines(stageOptions(), [])[0].stages);
  const { stages, initial } = addStage(first.stages);
  const added = stages.at(-1)!;
  stages.unshift(stages.pop()!);
  assert.deepEqual(stages.filter((stage) => stageId(stage) === initial), [added]);
  assert.equal(stages.find((stage) => stageId(stage) === first.initial), first.stages.at(-1));
});

const stageOptions = (picklistOptions?: Record<string, readonly PicklistOption[]>) => {
  const field = resolveObjectDef(STANDARD_OBJECTS.deal, picklistOptions ? { registryVersion: 0, customFields: [], picklistOptions } : undefined).byApiName.get("stage")!;
  return "options" in field ? field.options : [];
};
const store = (writes: PipelineWrite[]): StoredPipeline[] =>
  writes.map((w, i) => ({ id: w.kind === "replace" ? w.id : `p${i + 1}`, name: w.name, stages: w.stages, createdAt: i }));

test("an org with no pipeline gets a default holding every stage, and keeps it when it adds a second", () => {
  const options = stageOptions();
  const [only, ...rest] = resolvePipelines(options, []);
  assert.deepEqual(rest, []);
  assert.deepEqual({ ...only, stages: only.stages.map((s) => [s.value, s.probability, s.forecastCategory]) }, {
    id: null, name: "Sales pipeline", isDefault: true,
    stages: [["prospecting", 20, "pipeline"], ["qualification", 40, "pipeline"], ["proposal", 60, "pipeline"], ["negotiation", 80, "pipeline"], ["closed_won", 100, "closed_won"], ["closed_lost", 0, "closed_lost"]],
  });

  const plan = planPipelineSave(options, [], {
    target: { kind: "new" }, name: "Renewals",
    stages: [{ value: null, label: "Renewal due", probability: 50, forecastCategory: "commit" }, { value: null, label: "Renewed", probability: 100, forecastCategory: "closed_won" }],
  });
  assert.ok(plan.ok);
  assert.deepEqual(plan.writes.map((w) => [w.kind, w.name, w.stages.length]), [["insert", "Sales pipeline", 6], ["insert", "Renewals", 2]]);

  // A stage a CRM registers later, which no pipeline claims, joins the default.
  const later = withPicklistOption(STANDARD_OBJECTS.deal, { registryVersion: 0, customFields: [], picklistOptions: { stage: plan.options } }, "stage", "Verbal")!;
  const pipelines = resolvePipelines(stageOptions(later.picklistOptions), store(plan.writes));
  assert.deepEqual(pipelines.map((p) => [p.name, p.isDefault, p.stages.map((s) => s.value)]), [
    ["Sales pipeline", true, ["prospecting", "qualification", "proposal", "negotiation", "closed_won", "closed_lost", "Verbal"]],
    ["Renewals", false, ["renewal_due", "renewed"]],
  ]);
});

test("a stage belongs to one pipeline: a pipeline cannot take another's stage or silently drop its own", () => {
  const options = stageOptions();
  const first = planPipelineSave(options, [], {
    target: { kind: "new" }, name: "Renewals", stages: [{ value: null, label: "Renewed", probability: 100, forecastCategory: "closed_won" }],
  });
  assert.ok(first.ok);
  const stored = store(first.writes);
  const renewals = { kind: "existing" as const, id: "p2" };
  const renewed = { value: "renewed", label: "Renewed", probability: 100, forecastCategory: "closed_won" as const };

  assert.equal(planPipelineSave(first.options, stored, { target: renewals, name: "Renewals", stages: [renewed, { value: "proposal", label: "Proposal", probability: 60, forecastCategory: "pipeline" }] }).ok, false);
  assert.equal(planPipelineSave(first.options, stored, { target: renewals, name: "Renewals", stages: [{ value: null, label: "Lapsed", probability: 0, forecastCategory: "closed_lost" }] }).ok, false);

  const renamed = planPipelineSave(first.options, stored, { target: renewals, name: "Renewals", stages: [{ ...renewed, label: "Renewed!" }] });
  assert.ok(renamed.ok);
  assert.deepEqual(renamed.writes, [{ kind: "replace", id: "p2", name: "Renewals", stages: [{ value: "renewed", probability: 100, forecastCategory: "closed_won" }] }]);
  const pipelines = resolvePipelines(renamed.options, stored);
  assert.equal(stageOf(pipelines, "renewed")?.pipeline.name, "Renewals");
  assert.equal(stageOf(pipelines, "renewed")?.stage.label, "Renewed!");
  assert.equal(stageOf(pipelines, "proposal")?.pipeline.name, "Sales pipeline");
});

test("only explicit removals disappear from the default, and CRM writes can restore them", () => {
  const options = [...stageOptions(), { value: "old", label: "Legacy", active: false }];
  const [pipeline] = resolvePipelines(options, []);
  const input = {
    target: { kind: "existing" as const, id: null }, name: pipeline.name,
    stages: pipeline.stages.slice(1), removedStages: ["prospecting"],
  };
  for (const removedStages of [[], ["proposal"], ["prospecting", "prospecting"], ["prospecting", "unknown"]]) {
    assert.equal(planPipelineSave(options, [], { ...input, removedStages }).ok, false);
  }
  const plan = planPipelineSave(options, [], input);
  assert.ok(plan.ok);
  const stored = store(plan.writes);
  const saved = resolvePipelines(plan.options, stored);
  assert.equal(stageOf(saved, "prospecting"), null);
  assert.equal(stageOf(saved, "old")?.stage.active, false);
  assert.equal(plan.options.find((o) => o.value === "prospecting")?.active, false);
  const ext = withPicklistOption(STANDARD_OBJECTS.deal, { registryVersion: 0, customFields: [], picklistOptions: { stage: plan.options } }, "stage", "prospecting")!;
  assert.equal(stageOf(resolvePipelines(stageOptions(ext.picklistOptions), stored), "prospecting")?.stage.active, true);
  const imported = planImportedPipelines(plan.options, stored, [{
    name: pipeline.name, recordTypeIds: [], stages: [{ name: "prospecting", probability: 10, forecastCategory: "pipeline" }],
  }]);
  assert.equal(stageOf(resolvePipelines(imported.options, store(imported.writes)), "prospecting")?.stage.active, true);
});

test("removal cannot leave only inactive stages or expose a duplicate claim", () => {
  const options = [stageOptions()[0], { value: "old", label: "Old", active: false }];
  const [pipeline] = resolvePipelines(options, []);
  const input = { target: { kind: "existing" as const, id: null }, name: pipeline.name, stages: pipeline.stages.slice(1), removedStages: ["prospecting"] };
  assert.equal(planPipelineSave(options, [], input).ok, false);
  const rows = ["one", "two"].map((id, createdAt) => ({ id, createdAt, name: id, stages: pipeline.stages }));
  assert.equal(planPipelineSave(options.map((o) => ({ ...o, active: true })), rows, { ...input, target: { kind: "existing", id: "one" } }).ok, false);
});

test("a CRM write restores a removed stage to its own pipeline even after another save", () => {
  const options = stageOptions();
  const [base] = resolvePipelines(options, []);
  const stored: StoredPipeline[] = [
    { id: "sales", name: "Sales", stages: base.stages.slice(2), createdAt: 0 },
    { id: "other", name: "Other", stages: base.stages.slice(0, 2), createdAt: 1 },
  ];
  const input = { target: { kind: "existing" as const, id: "other" }, name: "Other", stages: [base.stages[1]] };
  const removed = planPipelineSave(options, stored, { ...input, removedStages: ["prospecting"] });
  assert.ok(removed.ok);
  stored[1].stages = removed.writes[0].stages;
  assert.equal(stageOf(resolvePipelines(removed.options, stored), "prospecting"), null);
  const again = planPipelineSave(removed.options, stored, input);
  assert.ok(again.ok);
  const restored = withPicklistOption(STANDARD_OBJECTS.deal, { registryVersion: 0, customFields: [], picklistOptions: { stage: again.options } }, "stage", "prospecting")!;
  const pipelines = resolvePipelines(stageOptions(restored.picklistOptions), [stored[0], { ...stored[1], stages: again.writes[0].stages }]);
  assert.equal(stageOf(pipelines, "prospecting")?.pipeline.id, "other");
  // Removing it does not send a CRM's value or label to another pipeline's stage of the same name, which would move the deal there.
  const twin = { value: "prospecting_2", label: "Prospecting", active: true };
  for (const raw of ["prospecting", "Prospecting", "PROSPECTING "]) {
    assert.equal(matchPicklistOption([...options, twin], raw), "prospecting");
    assert.equal(matchPicklistOption([...removed.options, twin], raw), "prospecting");
  }
  // Added back by name, it is the same stage, so the CRM's stage and this one never become two.
  const readded = planPipelineSave(removed.options, stored, { ...input, stages: [{ ...base.stages[0], value: null }, base.stages[1]] });
  assert.ok(readded.ok);
  assert.deepEqual(readded.writes[0].stages.map((s) => s.value), ["prospecting", base.stages[1].value]);
});

test("a removed stage stays removed for a deal's past values and returns when a deal enters it", async () => {
  const user = { _id: "users:ana", orgId: "org", name: "Ana", role: "admin", isActive: true };
  const files = loadConvex(["deals.ts", "pipelines.ts", "hubspotImport.ts", "canon.ts", "canonGate.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user, requireUser: async () => user, requireCap: async () => user }),
  });
  const world = async () => {
    const db = memoryDb({ organizations: [{ _id: "org" }], users: [user] });
    const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null } };
    await files["deals.ts"]!.create!.handler(ctx, { name: "Lanterns", stage: "proposal", closeDate: "2099-05-20" });
    const deal = db.rows("deals")[0]!;
    await db.patch(deal._id, { crmId: "D1", crmProvider: "hubspot" });
    const stages = async () => (await files["pipelines.ts"]!.list!.handler(ctx, {}))[0].stages.map((s: { value: string }) => s.value);
    const remove = async () => {
      const [pipeline] = await files["pipelines.ts"]!.list!.handler(ctx, {});
      const kept = pipeline.stages.filter((s: { value: string }) => s.value !== "qualification");
      await files["pipelines.ts"]!.save!.handler(ctx, {
        pipelineId: "default", name: pipeline.name, removedStages: ["qualification"],
        stages: kept.map(({ value, label, probability, forecastCategory }: Record<string, unknown>) => ({ value, label, probability, forecastCategory })),
      });
      assert.ok(!(await stages()).includes("qualification"));
    };
    return { db, ctx, deal, stages, remove };
  };

  const crm = await world();
  await crm.remove();
  // HubSpot's history names the stage by its value or its label; neither brings it back, or adds a second one.
  const history = ["qualification", "Qualification"].map((value, i) => ({ object: "deal", crmId: "D1", field: "stage", value, at: 1000 + i, ref: `hubspot-history:${i}` }));
  assert.equal((await files["hubspotImport.ts"]!.writeHistory!.handler(crm.ctx, { orgId: "org", rows: history })).written, 2);
  assert.deepEqual([...await crm.stages()], ["prospecting", "proposal", "negotiation", "closed_won", "closed_lost"]);
  assert.equal(crm.deal.stage, "proposal");
  // The deal itself moving there does, by label too.
  await (files["canon.ts"] as any).saveDealValues(crm.ctx, crm.deal, { kind: "user", userId: user._id }, { stage: "Qualification" });
  assert.equal(crm.deal.stage, "qualification");
  assert.ok((await crm.stages()).includes("qualification"));

  const gate = await world();
  await gate.db.insert("canonFieldOwnership", { orgId: "org", sourceKind: "agent_run", attribute: "stage", allowed: true });
  const batch = await (files["canonGate.ts"] as any).submitProposalBatch(gate.ctx, {
    attribution: { kind: "user", orgId: "org", userId: user._id, label: "agent" }, sourceKind: "agent_run", title: "Move it", admitted: [],
    facts: [{ dealId: gate.deal._id, attribute: "stage", value: "qualification", evidence: "They qualified." }],
  });
  assert.equal(batch.proposed, 1, JSON.stringify(batch.rejected));
  await gate.remove();
  const fact = gate.db.rows("facts").find((f) => f.status === "proposed")!;
  await files["canonGate.ts"]!.decide!.handler(gate.ctx, { decisions: [{ factId: fact._id, status: "accepted" }] });
  assert.equal(gate.deal.stage, "qualification");
  assert.ok((await gate.stages()).includes("qualification"), "an accepted move never leaves the deal outside every pipeline");
});
