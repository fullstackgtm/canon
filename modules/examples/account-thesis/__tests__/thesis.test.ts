import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { calls } from "../server.ts";
import { accountThesisFixture } from "../../../kernel/aiTestFixtures.ts";
import { parseModuleManifest } from "../../../kernel/manifest.ts";
import type { CallContext, ReadDoc } from "../../../kernel/calls.ts";

const ctx: CallContext = { now: 1234, caller: { userId: "member", role: "rep" }, args: { key: "acc_test" } };
const page = { id: "homepage", url: "https://acme.test/", text: "This fictional company supplies warehouse inventory tools to regional manufacturers." };
const run: ReadDoc = { key: "acc_test", version: 2, owner: "member", parentKey: null, createdAt: 1, updatedAt: 2, data: { ...accountThesisFixture({ pages: [page] }), researchPlan: [{ key: "executive-and-earnings", source: "web.search", params: [], skipped: "" }], state: "researching", offer: "Lumen: creative analytics", productName: "Lumen", companyId: "acc_test", runAt: 1234, pages: [page] } };
test("only gated completion saves an untested thesis; reruns retain the graded previous version", async () => {
  const first = await calls.keepThesis(ctx, { run, current: null });
  const put = first.intents!.find((i) => i.op === "put" && i.collection === "theses")!;
  assert.equal(put.op, "put"); if (put.op !== "put") return;
  assert.equal(put.data.status, "untested"); assert.equal(put.data.version, 1);
  const current = { ...run, data: put.data };
  const graded = await calls.grade({ ...ctx, args: { status: "confirmed", note: "Buyer confirmed the handoff is blocked." } }, { current, company: [{ id: current.key }] });
  const patch = graded.intents![0]; if (patch.op !== "patch") assert.fail();
  assert.equal(patch.data.status, "confirmed");
  await assert.rejects(async () => calls.grade({ ...ctx, args: { status: "confirmed", note: "Buyer note." } }, { current, company: [] }));
  const prior = { ...current, data: { ...current.data, ...patch.data } };
  const next = await calls.keepThesis(ctx, { run, current: prior });
  const history = next.intents!.find((i) => i.op === "put" && i.collection === "history");
  assert.ok(history && history.op === "put"); assert.deepEqual(history.data.watches, (prior.data.watches as Array<Record<string, unknown>>).map(w => ({ ...w, active: false })));
  const saved = next.intents!.find((i) => i.op === "put" && i.collection === "theses");
  assert.ok(saved && saved.op === "put"); assert.equal(saved.data.status, "untested"); assert.equal(saved.data.version, 2);
  await assert.rejects(async () => calls.keepThesis(ctx, { run: { ...run, data: { ...run.data, pages: [] } }, current: prior }));
  const second = await calls.grade({ ...ctx, caller: { userId: "other", role: "rep" }, args: { status: "disproved", note: "Buyer solved this already." } }, { current, company: [{ id: current.key }] });
  assert.equal(second.intents?.[0].op, "patch");
  await assert.rejects(async () => calls.grade({ ...ctx, args: { status: "confirmed", note: " " } }, { current, company: [{ id: current.key }] }));
});
test("manifest exposes research and human-only grading through the ordinary module call contract", () => {
  const manifest = JSON.parse(readFileSync(new URL("../module.json", import.meta.url), "utf8"));
  const parsed = parseModuleManifest(manifest);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("\n"));
  assert.equal(manifest.calls.grade.agent, "human");
  assert.equal(manifest.calls.research.ai.credits, false);
  assert.equal(manifest.calls.writeThesis.agent, "allowed");
});


test("bad watch proposals do not discard a verified thesis and valid proposals survive", async () => {
  const valid = { methodKey: "executive-and-earnings", lookFor: "Mandate disappears", meaning: "weakens", evidenceUrl: page.url };
  for (const [watchNext, count] of [[undefined, 0], [[], 0], [[{ ...valid, methodKey: "unknown" }, { ...valid, evidenceUrl: "https://example.com/unverified" }, valid], 1], [Array.from({ length: 8 }, () => valid), 6]] as const) {
    const result = await calls.keepThesis(ctx, { run: { ...run, data: { ...run.data, watchNext } }, current: null });
    const thesis = result.intents!.find(i => i.op === "put" && i.collection === "theses");
    assert.ok(thesis && thesis.op === "put");
    assert.equal(thesis.data.status, "untested");
    assert.equal((thesis.data.watches as unknown[]).length, count);
    assert.ok(thesis.data.watchNote);
  }
});

test("a suggestion never grades without a current, accepted person action", async () => {
  const current = { ...run, key: "acc_test", data: { ...run.data, version: 1, status: "untested" } };
  const suggestion = { ...run, key: "suggestion", data: { companyId: current.key, thesisVersion: 1, status: "confirmed", evidence: "Our inventory handoff is blocked every Monday.", decision: "pending" } };
  const reads = { current, suggestion, company: [{ id: current.key }] };
  await assert.rejects(async () => calls.dismissGrade({ ...ctx, caller: { userId: "another", role: "rep" } }, reads));
  const accepted = await calls.acceptGrade(ctx, reads);
  const patch = accepted.intents?.find(i => i.op === "patch" && i.collection === "theses");
  assert.ok(patch && patch.op === "patch");
  assert.equal(patch.data.buyerPremise, suggestion.data.evidence);
  assert.equal((patch.data.grade as { by: string }).by, ctx.caller.userId);
  assert.ok((await calls.dismissGrade(ctx, reads)).intents?.every(i => i.op === "patch" && i.collection === "gradeSuggestions"));
  for (const data of [{ ...suggestion.data, thesisVersion: 2 }, { ...suggestion.data, companyId: "other" }, { ...suggestion.data, decision: "accepted" }]) {
    await assert.rejects(async () => calls.acceptGrade(ctx, { current, suggestion: { ...suggestion, data } }));
  }
});
