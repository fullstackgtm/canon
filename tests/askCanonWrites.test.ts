import assert from "node:assert/strict";
import test from "node:test";
import { ask, type ToolCaller } from "../convex/lib/ask/askLoop.ts";
import { argsHash, canonBridge, catalog, MAX_HELD, runHeld, type ClaimedCall } from "../src/lib/ask/canonBridge.ts";
import { outcomeError } from "../src/app/mcp/_outcome.ts";

const ready = () => {};
import { canonTools, type CanonTool } from "../src/app/mcp/_canonTools.ts";

/** Ask Canon's /mcp bridge (docs/ask-canon.md, "Changing records"): writes run, dangerous calls are held and run once, only when approved. */
function scripted(steps: Array<Record<string, unknown>>) {
  let n = 0;
  const prompts: string[] = [];
  const call: ToolCaller = async (prompt) => (prompts.push(prompt), steps[Math.min(n++, steps.length - 1)]);
  return { call, prompts };
}

/** mcpApprovals in memory: hold stores the call, the person decides, claim spends it once. */
function approvals() {
  const rows = new Map<string, ClaimedCall & { status: "pending" | "approved" | "executed" | "denied"; result?: string }>();
  return {
    rows,
    hold: async (call: ClaimedCall) => { const id = `held${rows.size + 1}`; rows.set(id, { ...call, status: "pending" }); return id; },
    decide: (id: string, approve: boolean) => { rows.get(id)!.status = approve ? "approved" : "denied"; },
    claim: (id: string) => async () => {
      const row = rows.get(id)!;
      if (row.status === "denied") return null;
      if (row.status !== "approved") throw new Error("Approval is not ready or has already been consumed.");
      row.status = "executed";
      return row;
    },
    finish: (id: string) => async (result: string) => { rows.get(id)!.result = result; },
  };
}

test("a write runs; a dangerous call is held, ends the turn's tool calls, and runs once only after approval", async () => {
  const ran: string[] = [];
  const run = async (tool: CanonTool) => (ran.push(tool.name), { ok: true, id: "task_1" });
  const store = approvals();
  const bridge = canonBridge(canonTools, { run, hold: store.hold });
  const archive = { tool: "canon_delete_record", args: { object: "task", streamId: "task_1" } };
  const model = scripted([
    { action: "call", tool: "canon", args: { tool: "canon_create_record", args: { object: "task", values: { subject: "Follow up" } } } },
    { action: "call", tool: "canon", args: archive },
    { action: "call", tool: "canon", args: archive },
    { action: "answer", answer: "Archiving waits for you." },
  ]);
  const result = await ask({ tools: bridge.tools, call: model.call, writes: true, answerNow: () => bridge.pending() !== null }, [], "Add a task, then archive it");

  assert.deepEqual(ran, ["canon_create_record"], "the write ran; the archive did not");
  assert.deepEqual(bridge.changes(), [{ tool: "canon_create_record" }], "the next turn learns what already changed");
  assert.deepEqual(bridge.pending(), { id: "held1", tool: "canon_delete_record", args: archive.args });
  assert.equal(result.rounds, 2, "once a call waits, the model may only answer");
  assert.match(model.prompts[0], /You can also change the workspace with the canon tools/);

  // Not approved yet: nothing runs. Approved: it runs once; a second request finds it spent.
  await assert.rejects(runHeld(canonTools, { ready, claim: store.claim("held1"), finish: store.finish("held1"), run }), /not ready/);
  store.decide("held1", true);
  const done = await runHeld(canonTools, { ready, claim: store.claim("held1"), finish: store.finish("held1"), run });
  assert.equal(done.status, "ran");
  await assert.rejects(runHeld(canonTools, { ready, claim: store.claim("held1"), finish: store.finish("held1"), run }), /already been consumed/);
  assert.deepEqual(ran, ["canon_create_record", "canon_delete_record"]);
});

test("Ask Canon holds a manual rule called as a record method under its approval key", async () => {
  const store = approvals();
  const bridge = canonBridge(canonTools, {
    hold: store.hold,
    run: async () => assert.fail("A held rule ran before approval"),
  });
  const args = { object: "deal", id: "deal_1", method: "rule_manualrule1" };
  const call = bridge.tools.find((tool) => tool.name === "canon")!;
  await call.run({ tool: "canon_call", args }, new Map());
  assert.deepEqual(bridge.pending(), { id: "held1", tool: "canon_call", action: "manual_rule", args });
});

test("a held call whose stored arguments changed, or that the person denied, never runs", async () => {
  let ran = 0;
  const run = async () => (ran++, null);
  const store = approvals();
  const args = { object: "task", streamId: "task_1" };
  await store.hold({ tool: "canon_delete_record", args, argsHash: argsHash(args) });
  store.rows.get("held1")!.args = { object: "task", streamId: "task_2" };
  store.decide("held1", true);
  const tampered = await runHeld(canonTools, { ready, claim: store.claim("held1"), finish: store.finish("held1"), run });
  assert.equal(tampered.status, "failed");
  assert.match(store.rows.get("held1")!.result ?? "", /integrity/, "the spent approval records why nothing ran");
  await store.hold({ tool: "canon_delete_record", args, argsHash: argsHash(args) });
  store.decide("held2", false);
  assert.deepEqual(await runHeld(canonTools, { ready, claim: store.claim("held2"), finish: store.finish("held2"), run }), { status: "denied" });
  assert.equal(ran, 0);
});

test("arguments are checked with the tool's own schema, and tool help leads with the schema", async () => {
  let ran = 0;
  const bridge = canonBridge(canonTools, { run: async () => (ran++, null), hold: async () => "held" });
  const [help, canon] = bridge.tools;
  await assert.rejects(canon.run({ tool: "canon_create_record", args: { object: "task" } }, new Map()), /canon_create_record/);
  await assert.rejects(canon.run({ tool: "canon_approvals", args: {} }, new Map()), /No canon tool/);
  assert.equal(ran, 0);
  const longest = [...canonTools].sort((a, b) => b.description.length - a.description.length)[0];
  const read = (await help.run({ name: longest.name }, new Map())) as Record<string, unknown>;
  assert.deepEqual(Object.keys(read).slice(0, 2), ["name", "args"]);
  assert.ok(JSON.stringify(read).length < 6_000, `${longest.name}'s help fits one tool result`);
  assert.ok(catalog(canonTools).length < 16_000, "the catalog fits every step's prompt");
});

test("a call answered with a refusal is a failure, not a change, and an over-budget request leaves the approval unspent", async () => {
  const store = approvals();
  const args = { object: "task", streamId: "task_1", expectedVersion: 1 };
  const conflict = async () => ({ status: "conflict", message: "the record changed" });
  const bridge = canonBridge(canonTools, { run: conflict, hold: async () => null });
  await bridge.tools[1].run({ tool: "canon_update_record", args: { object: "task", id: "task_1", values: { subject: "x" } } }, new Map());
  assert.match(bridge.changes()[0].error ?? "", /conflict/);

  await store.hold({ tool: "canon_delete_record", args, argsHash: argsHash(args) });
  store.decide("held1", true);
  const limited = () => { throw new Error("Rate limited"); };
  await assert.rejects(runHeld(canonTools, { ready: limited, claim: store.claim("held1"), finish: store.finish("held1"), run: conflict }), /Rate limited/);
  assert.equal(store.rows.get("held1")!.status, "approved", "still approved: a retry can run it");
  const done = await runHeld(canonTools, { ready, claim: store.claim("held1"), finish: store.finish("held1"), run: conflict });
  assert.deepEqual([done.status, "error" in done && done.error], ["failed", "conflict: the record changed"]);
});

test("a held call that throws once started may have applied, and refusals answered in other shapes count as not applied", async () => {
  const store = approvals();
  const args = { object: "task", streamId: "task_1" };
  await store.hold({ tool: "canon_delete_record", args, argsHash: argsHash(args) });
  store.decide("held1", true);
  // A merge writes, then waits for the projector: an error after the call starts doesn't mean nothing changed.
  const threw = async () => { throw new Error("projector timed out"); };
  const done = await runHeld(canonTools, { ready, claim: store.claim("held1"), finish: store.finish("held1"), run: threw });
  assert.equal(done.status, "unknown");
  // Nor did a plan that failed after two of its rows applied leave things as they were.
  await store.hold({ tool: "canon_delete_record", args, argsHash: argsHash(args) });
  store.decide("held2", true);
  const partly = await runHeld(canonTools, { ready, claim: store.claim("held2"), finish: store.finish("held2"), run: async () => ({ status: "failed", providerResult: { applied: 2, skipped: 0, failed: 1 } }) });
  assert.equal(partly.status, "unknown");

  assert.match(outcomeError({ status: "invalid", errors: ["record not found"] }) ?? "", /invalid: record not found/);
  assert.equal(outcomeError({ refused: "the approver left" }), "the approver left");
  assert.equal(outcomeError({ status: "applied", version: 2 }), null);
  assert.equal(outcomeError({ status: "rejected" }, "reject"), null, "a rejection the caller asked for succeeded");
  const stale = { streamId: "s1", result: { status: "conflict" } };
  assert.match(outcomeError({ results: [stale], unprocessed: [] }) ?? "", /no row applied: conflict/);
  assert.equal(outcomeError({ results: [stale, { streamId: "s2", result: { status: "applied" } }], unprocessed: [] }), null);
  assert.match(outcomeError([{ status: "invalid", errors: ["name is required"] }]) ?? "", /no row applied: invalid/);
  assert.equal(outcomeError({ imported: 4, refused: 0 }), null, "a count of refused rows is not a refusal");
  // Facts all refused (canonGate.propose), against a repeat of facts already proposed.
  assert.match(outcomeError({ proposed: 0, unchanged: 0, rejected: [{ index: 0, reason: "not_owned" }] }) ?? "", /every row was rejected/);
  assert.equal(outcomeError({ proposed: 0, unchanged: 1, rejected: [{ index: 0, reason: "not_owned" }] }), null);
  // A method's own answer inside { status: "done" }: a spent limit, a miss that did run, and a refresh where every record failed.
  assert.equal(outcomeError({ status: "done", value: { status: "limit_reached", message: "Daily limit reached" } }), "Daily limit reached");
  assert.equal(outcomeError({ status: "done", value: { status: "not_found", email: null } }), null);
  assert.match(outcomeError({ status: "done", value: { records: 2, applied: 0, unchanged: 0, skipped: 0, failed: 2, error: "HTTP 500" } }) ?? "", /2 failed, 0 skipped \(HTTP 500\)/);
  // A patch plan: every row changed since it was proposed, and one that failed after some rows applied.
  assert.match(outcomeError({ status: "applied", providerResult: { applied: 0, skipped: 3, failed: 0 } }) ?? "", /no row applied/);
  assert.match(outcomeError({ status: "failed", error: "1 of 3 operations failed", providerResult: { applied: 2, skipped: 0, failed: 1 } }) ?? "", /2 already applied/);
});

test("a turn holds several dangerous calls up to the cap, changes nothing else meanwhile, and each runs on its own approval", async () => {
  const ran: string[] = [];
  const run = async (tool: CanonTool, args: Record<string, unknown>) => (ran.push(`${tool.name}:${String(args.streamId ?? "")}`), { ok: true });
  const store = approvals();
  const bridge = canonBridge(canonTools, { run, hold: store.hold });
  const canon = bridge.tools[1];
  const archive = (n: number) => ({ tool: "canon_delete_record", args: { object: "task", streamId: `task_${n}` } });
  for (let n = 1; n <= MAX_HELD; n++) assert.equal(((await canon.run(archive(n), new Map())) as { status?: string }).status, "awaiting_approval");
  assert.match(String(((await canon.run(archive(MAX_HELD + 1), new Map())) as { error?: string }).error), /already waiting/);
  // A write after a held call would run ahead of it: refused, and nothing ran.
  assert.match(String(((await canon.run({ tool: "canon_create_record", args: { object: "task", values: { subject: "x" } } }, new Map())) as { error?: string }).error), /waiting/);
  assert.deepEqual(ran, []);
  assert.equal(bridge.pendingCalls().length, MAX_HELD);
  assert.deepEqual(bridge.pending(), bridge.pendingCalls()[0], "pending() stays the first held call");

  // Approve the second and the fourth: each runs once, the rest stay unrun.
  for (const id of ["held2", "held4"]) {
    store.decide(id, true);
    assert.equal((await runHeld(canonTools, { ready, claim: store.claim(id), finish: store.finish(id), run })).status, "ran");
  }
  assert.deepEqual(ran, ["canon_delete_record:task_2", "canon_delete_record:task_4"]);
  assert.equal(store.rows.get("held1")!.status, "pending");
});
