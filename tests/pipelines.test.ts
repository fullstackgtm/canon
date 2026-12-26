import assert from "node:assert/strict";
import test from "node:test";
import { closeDeal } from "../convex/lib/dealClosing.ts";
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

/** closeDeal for an edit whose stage's outcome is `outcome`. */
const close = (deal: Parameters<typeof closeDeal>[0], edit: Parameters<typeof closeDeal>[1], outcome: Parameters<typeof closeDeal>[2] = {}) =>
  closeDeal(deal, edit, { ...outcome, ...edit }, "2026-12-25");

test("closing a deal in Canon dates it today unless the edit names a day, and reopening puts the expected day back", () => {
  const open = { stage: "proposal", amount: 100, closeDate: "2027-02-05", isClosed: false, isWon: false };
  const [WON, LOST, OPEN] = [{ isClosed: true, isWon: true }, { isClosed: true, isWon: false }, { isClosed: false, isWon: false }];
  const won = close(open, { stage: "closed_won" }, WON);
  assert.equal(won.values.closeDate, "2026-12-25");
  assert.deepEqual(won.closing, { openCloseDate: "2027-02-05", from: { stage: "proposal", amount: 100, closeDate: "2027-02-05" } });
  assert.equal(close(open, { stage: "closed_won", closeDate: "2026-12-01" }, WON).values.closeDate, "2026-12-01");
  // Someone corrected the day it closed: won to lost keeps it, and the expected day is still known.
  const closed = { ...open, stage: "closed_won", closeDate: "2026-12-20", ...WON, closing: won.closing! };
  const lost = close(closed, { stage: "closed_lost" }, LOST);
  assert.equal("closeDate" in lost.values, false);
  assert.equal(lost.closing!.openCloseDate, "2027-02-05");
  // A deal that isn't lost has no loss reason, even one the edit names.
  for (const named of [[], [["lossReason", "Price"]]]) {
    const edit = { stage: "proposal", ...Object.fromEntries(named) };
    assert.deepEqual(close({ ...closed, isWon: false, lossReason: "Price", closing: lost.closing! }, edit, OPEN), { values: { stage: "proposal", ...OPEN, closeDate: "2027-02-05", lossReason: null }, closing: null });
  }
  // Moving a closed deal between won stages, or editing anything else, changes no date.
  assert.deepEqual(close(closed, { amount: 200 }), { values: { amount: 200 } });
});

test("putting a deal back in the stage it was in before it closed gives it what it had there", () => {
  const open = { stage: "proposal", forecastCategory: "commit", probability: 0.9, closeDate: "2027-02-05", isClosed: false, isWon: false };
  const LOST = { forecastCategory: "closed_lost", probability: 0, isClosed: true, isWon: false };
  const WON = { forecastCategory: "closed_won", probability: 1, isClosed: true, isWon: true };
  const PROPOSAL = { forecastCategory: "pipeline", probability: 0.6, isClosed: false, isWon: false };
  const lost = close(open, { stage: "closed_lost" }, LOST);
  const lostDeal = { ...open, ...LOST, stage: "closed_lost", lossReason: "Price", closing: lost.closing! };
  // A hand-set probability returns, unless the edit says another; any other stage brings its own.
  assert.deepEqual([close(lostDeal, { stage: "proposal" }, PROPOSAL).values].map((v) => [v.probability, v.forecastCategory])[0], [0.9, "commit"]);
  assert.equal(close(lostDeal, { stage: "proposal", probability: 0.3 }, PROPOSAL).values.probability, 0.3);
  assert.equal(close(lostDeal, { stage: "qualification" }, PROPOSAL).values.probability, 0.6);
  // Marked won by mistake, then lost again: the reason someone gave is still there.
  const won = close(lostDeal, { stage: "closed_won" }, WON);
  assert.equal(won.values.lossReason, null);
  assert.equal(close({ ...open, ...WON, stage: "closed_won", closing: won.closing! }, { stage: "closed_lost" }, LOST).values.lossReason, "Price");
});

test("an agent's stage a person accepts closes the deal as the person's own edit does", async () => {
  const user = { _id: "users:ana", orgId: "org", name: "Ana", role: "admin", isActive: true };
  const files = loadConvex(["deals.ts", "canonGate.ts"], { "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user, requireUser: async () => user, requireCap: async () => user }) });
  const db = memoryDb({ organizations: [{ _id: "org" }], users: [user] });
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null } };
  await files["deals.ts"]!.create!.handler(ctx, { name: "Lanterns", stage: "proposal", closeDate: "2099-05-20" });
  const deal = db.rows("deals")[0]!;
  await db.insert("canonFieldOwnership", { orgId: "org", sourceKind: "agent_run", attribute: "stage", allowed: true });
  const accept = async (value: string) => {
    const batch = await (files["canonGate.ts"] as any).submitProposalBatch(ctx, {
      attribution: { kind: "user", orgId: "org", userId: user._id, label: "agent" }, sourceKind: "agent_run", title: "Move it", admitted: [],
      facts: [{ dealId: deal._id, attribute: "stage", value, evidence: "They said so." }],
    });
    assert.equal(batch.proposed, 1, JSON.stringify(batch.rejected));
    const fact = db.rows("facts").find((f) => f.status === "proposed")!;
    await files["canonGate.ts"]!.decide!.handler(ctx, { decisions: [{ factId: fact._id, status: "accepted" }] });
  };
  await accept("closed_lost");
  assert.deepEqual([deal.stage, deal.isClosed, deal.isWon, deal.probability, deal.forecastCategory], ["closed_lost", true, false, 0, "closed_lost"]);
  assert.match(String(deal.closeDate), /^20[2-8]/, "it closed today, not on the day it was expected");
  assert.ok(deal.closedAt);
  assert.equal((deal.closing as { openCloseDate: string }).openCloseDate, "2099-05-20");
});

test("what a person says of a closed deal is saved whole, never over a newer change, and undone whole", async () => {
  const user = { _id: "users:ana", orgId: "org", name: "Ana", role: "admin", isActive: true };
  const files = loadConvex(["deals.ts", "dealClosing.ts", "objects.ts"], { "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user, requireUser: async () => user, requireCap: async () => user }) });
  const db = memoryDb({ organizations: [{ _id: "org" }], users: [user] });
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null } };
  const { finish, undo, asked } = files["dealClosing.ts"]!, { write } = files["objects.ts"]!;
  const row = (id: string) => db.rows("recordRows").find((r) => r.streamId === id)!;
  await files["deals.ts"]!.create!.handler(ctx, { name: "Lanterns", stage: "proposal", closeDate: "2099-05-20", amount: 100 });
  const deal = db.rows("deals")[0]!;
  const streamId = db.rows("canonEntities")[0]!._id;
  const task = await write!.handler(ctx, { object: "task", values: { subject: "Chase them", status: "not_started" } });
  const item = () => ({ object: "task", id: task.streamId, version: row(task.streamId).version });
  const lose = async () => {
    await write!.handler(ctx, { object: "deal", streamId, values: { stage: "closed_lost" } });
    const { closing, closeDate, amount, lossReason } = await asked!.handler(ctx, { streamId });
    return { closing, closeDate, amount, lossReason };
  };

  const seen = await lose();
  const said = { streamId, key: "k1", seen, values: { lossReason: "Price" }, items: [item()], next: { subject: "Try again", dueDate: "2099-01-01" } };
  const saved = await finish!.handler(ctx, said);
  assert.deepEqual(await finish!.handler(ctx, said), saved, "sent again after a lost answer, it is one save");
  assert.equal(deal.lossReason, "Price");
  assert.equal(db.rows("canonEntities").filter((e) => e.entityType === "task").length, 2, "its task and one follow-up");
  assert.equal(await finish!.handler(ctx, { ...said, key: "k2", values: { lossReason: "Timing" } }), null, "someone else's reason is not written over");

  // A teammate reopens the task: the undo puts the deal back and leaves theirs alone.
  await write!.handler(ctx, { object: "task", streamId: task.streamId, values: { status: "in_progress" } });
  const undone = await undo!.handler(ctx, { streamId, closing: seen.closing });
  assert.deepEqual(structuredClone(undone.left), [{ object: "task", why: "changed", id: task.streamId, name: "Chase them" }]);
  assert.deepEqual([deal.stage, deal.closeDate, deal.lossReason ?? null], ["proposal", "2099-05-20", null]);
  assert.equal(await undo!.handler(ctx, { streamId, closing: seen.closing }), null, "once");

  // A task changed while the step was open refuses the save.
  const again = await lose(), stale = item();
  await write!.handler(ctx, { object: "task", streamId: task.streamId, values: { subject: "Chase them harder" } });
  await assert.rejects(finish!.handler(ctx, { streamId, key: "k3", seen: again, values: {}, items: [stale] }), /changed since/);

  // The day its customer comes up again is kept with the win, and goes with the undo. It takes someone who may edit the deal.
  await write!.handler(ctx, { object: "deal", streamId, values: { stage: "proposal" } });
  await write!.handler(ctx, { object: "deal", streamId, values: { stage: "closed_won" } });
  const won = await asked!.handler(ctx, { streamId });
  const back = { streamId, key: "k4", seen: { closing: won.closing, closeDate: won.closeDate, amount: won.amount, lossReason: won.lossReason }, values: {}, items: [], comesUpOn: "2099-06-01" };
  user.role = "viewer";
  // What it keeps on the deal is what anyone's undo goes by.
  await assert.rejects(finish!.handler(ctx, { ...back, comesUpOn: undefined }), /can't edit this deal/);
  user.role = "admin";
  await finish!.handler(ctx, back);
  assert.equal(deal.comesUpOn, "2099-06-01");
  await undo!.handler(ctx, { streamId, closing: won.closing });
  assert.deepEqual([deal.isWon, deal.comesUpOn], [false, undefined]);

  // Any later Undo needs only the deal and its close. A role that can't delete tasks leaves the one the step added; an edit of something else is no reason to refuse.
  const last = await lose();
  await finish!.handler(ctx, { streamId, key: "k5", seen: last, values: {}, items: [item()], next: { subject: "Once more", dueDate: "2099-01-01" } });
  await write!.handler(ctx, { object: "deal", streamId, values: { nextStep: "Ask for the logo back" } });
  const rules = await db.insert("rolePermissions", { orgId: "org", role: "manager", rules: [{ object: "task", delete: false }] });
  user.role = "manager";
  const partly = await undo!.handler(ctx, { streamId, closing: last.closing });
  assert.deepEqual(structuredClone(partly.left).map((l: { why: string; name: string }) => `${l.why}: ${l.name}`), ["role: Once more"]);
  assert.deepEqual([deal.stage, deal.nextStep, (row(task.streamId).values as { status: string }).status], ["proposal", "Ask for the logo back", "in_progress"]);
  await db.delete(rules);
  user.role = "admin";

  // Someone changed the forecast since: theirs stands, and nothing is undone.
  const moved = await lose();
  await write!.handler(ctx, { object: "deal", streamId, values: { probability: 0.2 } });
  assert.equal(await undo!.handler(ctx, { streamId, closing: moved.closing }), null);
  // Nor when the step only repeats what someone else had set.
  await write!.handler(ctx, { object: "deal", streamId, values: { stage: "proposal" } });
  const echoed = await lose();
  await write!.handler(ctx, { object: "deal", streamId, values: { closeDate: "2026-12-01" } });
  await finish!.handler(ctx, { streamId, key: "k6", seen: { ...echoed, closeDate: "2026-12-01" }, values: { closeDate: "2026-12-01", amount: 100 }, items: [] });
  assert.equal(await undo!.handler(ctx, { streamId, closing: echoed.closing }), null);
  assert.equal(deal.stage, "closed_lost");

  // One closed before the deal kept what its close left, and edited elsewhere before its step was saved.
  await write!.handler(ctx, { object: "deal", streamId, values: { stage: "proposal" } });
  const early = await lose();
  delete (deal.closing as { to?: unknown }).to;
  await write!.handler(ctx, { object: "deal", streamId, values: { nextStep: "Call back" } });
  await finish!.handler(ctx, { streamId, key: "k7", seen: early, values: { lossReason: "Price" }, items: [] });
  await undo!.handler(ctx, { streamId, closing: early.closing });
  assert.deepEqual([deal.stage, deal.nextStep], ["proposal", "Call back"]);

  // A deal that had no stage has none again.
  await write!.handler(ctx, { object: "deal", streamId, values: { stage: null, forecastCategory: "commit", probability: null } });
  const blank = await lose();
  await undo!.handler(ctx, { streamId, closing: blank.closing });
  assert.deepEqual([deal.stage ?? null, deal.forecastCategory, deal.probability ?? null, deal.isClosed], [null, "commit", null, false]);
});
