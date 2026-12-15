import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";
import { createEvalWorkspace, restrictToTools } from "../../cli.ts";
import { getScenario } from "../src/fixtures/scenarios.ts";
import { mapClaims } from "../src/grade.ts";
import { runOne } from "../src/runner.ts";
import { createExecutor, toolsForArm } from "../src/tools.ts";

test("the assisted tool rejects live captures, nested models and unverified evidence", async () => {
  const { tmp, home, workdir } = await createEvalWorkspace("market-tool-test-");
  try {
    const execute = createExecutor(getScenario("creative-intelligence-mini"), { home, workdir });
    const raw = restrictToTools(toolsForArm("raw"), execute);
    await assert.rejects(raw("fullstackgtm", { args: "market schema" }));
    for (const args of [
      "fullstackgtm market capture --help",
      "market --profile other refresh --help",
      "market classify --help",
      "market observe --unverified --help",
      "market report --out ../outside.md --help",
    ]) {
      assert.match(await execute("fullstackgtm", { args }), /^exit code: 1\n/, args);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("claim mapping recognizes semantically named generated claims", () => {
  const scenario = getScenario("creative-intelligence-mini");
  const mapped = mapClaims({
    category: scenario.category,
    vendors: scenario.vendors.map((v) => ({ id: v.id, name: v.name, urls: { home: v.urls.home, pricing: v.urls.pricing ?? null, product: v.urls.product ?? [] } })),
    claims: [
      { id: "creative-fatigue", capability: "Creative fatigue detection", icp: "paid social", pricingStructure: "unknown", definition: "Detect ad fatigue and wear-out." },
      { id: "governance", capability: "Brand governance and guardrails", icp: "enterprise", pricingStructure: "unknown", definition: "Approval workflows and guardrails." },
    ],
  }, scenario.goldClaims);
  assert.equal(mapped.get("creative-fatigue"), "fatigue-detection");
  assert.equal(mapped.get("governance"), "enterprise-governance");
});

test("fixture perfect passes in raw and fsgtm arms; sloppy fails", async () => {
  const raw = await runOne("ai-sales-research-mini", "fixture/perfect", "raw");
  assert.equal(raw.metrics.hardGatePass, true);
  assert.equal(raw.taskScore, 100);

  const fsgtm = await runOne("ai-sales-research-mini", "fixture/perfect", "fsgtm");
  assert.equal(fsgtm.metrics.hardGatePass, true);
  assert.equal(fsgtm.taskScore, 100);
  assert.ok(fsgtm.toolCalls >= 3);

  const sloppy = await runOne("ai-sales-research-mini", "fixture/sloppy", "raw");
  assert.ok(sloppy.violations.length > 0);
  assert.ok(sloppy.taskScore < 90);
});
