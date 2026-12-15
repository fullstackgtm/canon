import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PatchPlan, PatchPlanRun } from "../../../src/types.ts";
import { createEvalWorkspace } from "../../cli.ts";
import { MockHubspot } from "./mock/server.ts";
import { getScenario } from "./scenarios/index.ts";
import { createFsgtmExecutor } from "./tools/fsgtm.ts";
import { TODAY } from "./types.ts";

for (const timing of ["before read", "before write"]) {
  const server = new MockHubspot();
  getScenario("past-close-dates").setup(server);
  const { tmp, home, workdir } = await createEvalWorkspace("crm-batch-drift-");
  try {
    const cli = createFsgtmExecutor({ apiBaseUrl: await server.start(), home, workdir });
    const audit = await cli(`audit --provider hubspot --today ${TODAY} --save --out plan.json`);
    assert.match(audit, /^exit code: [02]\n/);
    const plan: PatchPlan = JSON.parse(await readFile(join(workdir, "plan.json"), "utf8"));
    const selected = plan.operations.filter((op) => op.operation === "set_field" && op.field === "closeDate");
    assert.equal(selected.length, 8);
    const apply = `apply --plan-id ${plan.id} --provider hubspot --json`;
    assert.match(await cli(apply), /^exit code: 1\n.*approve operations first/s);
    assert.equal(server.mutations().length, 0);
    const ids = selected.map((op) => op.id).join(",");
    const values = selected.map((op) => `--value ${op.id}=2026-06-30`).join(" ");
    assert.match(await cli(`plans approve ${plan.id} --operations ${ids} ${values}`), /^exit code: 0\n/);
    const tampered = await cli(`${apply} --value ${selected[0].id}=2026-12-31`);
    assert.match(tampered, /^exit code: 1\n.*differ from what was approved/s);
    assert.equal(server.mutations().length, 0);

    const edited = server.get("deals", selected[0].objectId)!;
    const changeDate = () => {
      edited.properties.closedate = "2026-11-01";
    };
    if (timing === "before read") {
      changeDate();
      server.get("deals", selected[1].objectId)!.archived = true;
    } else {
      server.scheduleDrift(-1, "another rep changes the close date", changeDate);
    }

    const output = await cli(apply);
    assert.match(output, /^exit code: 0\n/);
    const run: PatchPlanRun = JSON.parse(output.slice(output.indexOf("\n") + 1));
    const counts = { applied: 0, conflict: 0, skipped: 0, failed: 0 };
    for (const result of run.results) counts[result.status]++;
    const read = server.opLog.find((op) => op.path.endsWith("/batch/read"));
    const writes = server.mutations();
    const update = writes.find((op) => op.path.endsWith("/batch/update"));
    assert.ok(read && update && read.n < update.n);
    assert.equal(run.results.length, plan.operations.length);
    assert.equal(counts.failed, 0);
    assert.equal(counts.applied, writes.length);
    assert.equal(counts.skipped, plan.operations.length - selected.length);
    if (timing === "before read") {
      assert.equal(counts.conflict, 2);
      assert.equal(edited.properties.closedate, "2026-11-01");
      assert.deepEqual(writes.map((op) => op.objectId).sort(), selected.slice(2).map((op) => op.objectId).sort());
    } else {
      assert.equal(server.driftRules[0].firedAtOp, update.n);
    }
    console.log(JSON.stringify({
      timing, planned: plan.operations.length, approved: selected.length, ...counts,
      writes: writes.length, readRequest: read.n, writeRequest: update.n,
      finalCloseDate: edited.properties.closedate, editPreserved: edited.properties.closedate === "2026-11-01",
    }));
  } finally {
    await server.stop();
    await rm(tmp, { recursive: true, force: true });
  }
}
