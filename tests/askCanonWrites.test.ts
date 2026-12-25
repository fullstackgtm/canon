import assert from "node:assert/strict";
import test from "node:test";
import { ask, type ToolCaller } from "../convex/lib/ask/askLoop.ts";
import { argsHash, canonBridge, catalog, MAX_HELD, NotRun, runHeld, type ClaimedCall } from "../src/lib/ask/canonBridge.ts";

const ready = () => {};
import { answerOf, canonTools, type CanonTool } from "../src/app/mcp/_canonTools.ts";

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

test("one step's reads run together; a change runs only when it comes first, alone, and a dangerous call is still held", async () => {
  const log: string[] = [];
  const read = { name: "look", description: "", args: "id", reads: () => true, run: async ({ id }: Record<string, unknown>) => {
    log.push(`start ${id}`);
    await new Promise((r) => setImmediate(r));
    log.push(`end ${id}`);
    if (id === "bad") throw new Error("no such record");
    return { id };
  } };
  const store = approvals();
  const bridge = canonBridge(canonTools, { run: async (tool: CanonTool) => (log.push(tool.name), { ok: true }), hold: store.hold });
  const look = (id: string) => ({ tool: "look", args: { id } });
  const create = { tool: "canon", args: { tool: "canon_create_record", args: { object: "task", values: { subject: "Follow up" } } } };
  const archive = { tool: "canon", args: { tool: "canon_delete_record", args: { object: "task", streamId: "task_1" } } };
  const model = scripted([
    { action: "call", calls: [look("a"), look("bad"), create] },
    { action: "call", calls: [create, look("b")] },
    { action: "call", calls: [archive, create, archive] },
    { action: "call", calls: ["c", "d", "e", "f", "g"].map(look) },
    { action: "call", calls: ["h", "i", "j"].map(look) },
    { action: "answer", answer: "Done." },
  ]);
  const steps: string[][] = [];
  const call: ToolCaller = async (...a) => (steps.push(log.splice(0)), model.call(...a));
  await ask({ tools: [read, ...bridge.tools], call, writes: true, maxRounds: 10, maxPromptChars: 64_000 }, [], "Tidy my tasks");
  assert.deepEqual(steps.slice(1), [
    ["start a", "start bad", "end a", "end bad"],
    ["canon_create_record"],
    [],
    ["start c", "start d", "start e", "start f", "end c", "end d", "end e", "end f"],
    ["start h", "start i", "end h", "end i"], // ten calls a turn, however many run together
  ]);
  assert.deepEqual(bridge.pendingCalls().map((c) => c.id), ["held1"], "one held call, and nothing ran after it");
  assert.match(model.prompts[1], /look \{"id":"a"\}\nResult: \{"id":"a"\}[^]*look \{"id":"bad"\}\nResult: \{"error":"no such record"\}[^]*\(not run\)[^]*\n- canon \{"tool":"canon_create_record"/);
  assert.match(model.prompts.at(-1)!, /used every tool call/);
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

test("a call answered with a refusal says why and may have applied, and an over-budget request leaves the approval unspent", async () => {
  const store = approvals();
  const args = { object: "task", streamId: "task_1", expectedVersion: 1 };
  const conflict = async () => ({ status: "conflict", streamId: "task_1", version: 3, expectedVersion: 1 });
  const bridge = canonBridge(canonTools, { run: conflict, hold: async () => null });
  await bridge.tools[1].run({ tool: "canon_update_record", args: { object: "task", id: "task_1", values: { subject: "x" } } }, new Map());
  assert.match(bridge.changes()[0].error ?? "", /conflict/);

  await store.hold({ tool: "canon_delete_record", args, argsHash: argsHash(args) });
  store.decide("held1", true);
  const limited = () => { throw new Error("Rate limited"); };
  await assert.rejects(runHeld(canonTools, { ready: limited, claim: store.claim("held1"), finish: store.finish("held1"), run: conflict }), /Rate limited/);
  assert.equal(store.rows.get("held1")!.status, "approved", "still approved: a retry can run it");
  const done = await runHeld(canonTools, { ready, claim: store.claim("held1"), finish: store.finish("held1"), run: conflict });
  assert.deepEqual([done.status, "error" in done && done.error], ["unknown", "conflict: the record is at version 3"]);
});

test("a held call that throws once started, or a plan that failed part way, may have applied", async () => {
  const store = approvals();
  const args = { object: "task", streamId: "task_1" };
  await store.hold({ tool: "canon_delete_record", args, argsHash: argsHash(args) });
  store.decide("held1", true);
  // A merge writes, then waits for the projector: an error after the call starts doesn't mean nothing changed.
  const threw = async () => { throw new Error("projector timed out"); };
  const done = await runHeld(canonTools, { ready, claim: store.claim("held1"), finish: store.finish("held1"), run: threw });
  assert.equal(done.status, "unknown");
  // Nor did a plan that failed after two of its rows applied leave things as they were.
  const apply = { action: "apply_plan", args: { patchPlanId: "plan_1" } };
  await store.hold({ tool: "canon_review", args: apply, argsHash: argsHash(apply) });
  store.decide("held2", true);
  const partly = await runHeld(canonTools, { ready, claim: store.claim("held2"), finish: store.finish("held2"), run: async () => ({ status: "failed", providerResult: { applied: 2, skipped: 0, failed: 1 } }) });
  assert.equal(partly.status, "unknown");
  // The same when no approval was needed: the next turn is told a call did not run only when it never started. A refusal
  // can follow a write: running an AI field may pause its agent, and drafting adds the people first.
  const after = async (tool: string, action: string, run: () => Promise<unknown>) => {
    const bridge = canonBridge(canonTools, { run, hold: async () => null });
    await bridge.tools[1].run({ tool, args: { action, args: {} } }, new Map());
    const [{ error, unknown }] = bridge.changes();
    return [Boolean(error), unknown];
  };
  assert.deepEqual(await after("canon_deal_play", "first_touches", async () => ({ drafted: 0, error: "timed out" })), [true, true]);
  assert.deepEqual(await after("canon_ai_fields", "run", async () => ({ runId: null, refused: "The agent is paused" })), [true, true]);
  assert.deepEqual(await after("canon_ai_fields", "run", async () => { throw new NotRun("Changes are off here."); }), [true, undefined]);
});

test("each write reads its own answer: what did nothing is refused with a reason, what ran is not", () => {
  const refused = (name: string, args: Record<string, unknown>, answer: unknown) => answerOf(canonTools.find((t) => t.name === name)!, args, answer).refused;
  const act = (name: string, action: string, answer: unknown) => refused(name, { action, args: {} }, answer);
  const call = (value: unknown) => refused("canon_call", { object: "contact", method: "findEmail", id: "con_1" }, { status: "done", id: "con_1", value });
  const did: unknown[] = [
    refused("canon_update_record", { object: "deal" }, { status: "applied", version: 2 }),
    // A record or a plan whose own state is rejected or failed is not a refused call.
    act("canon_review", "decide_plan", { patchPlanId: "p", status: "rejected" }),
    act("canon_prospect", "start_research", { runId: "r", status: "failed", deduplicated: true }),
    act("canon_records", "update", { results: [{ result: { status: "conflict", version: 2 } }, { result: { status: "applied" } }], unprocessed: [] }),
    refused("canon_propose_facts", {}, { proposed: 0, unchanged: 1, rejected: [{ index: 0, reason: "not_owned" }] }),
    // Every row already held the value: the plan did what it was asked.
    act("canon_review", "apply_plan", { status: "applied", providerResult: { applied: 0, skipped: 3, unchanged: 3, failed: 0 } }),
    act("canon_icp", "suggest", "suggestion_1"),
    act("canon_integrations", "create_plan", { status: "nothing_to_fill" }),
    act("canon_event_agents", "test_run", { turnId: "t", status: "queued" }),
    act("canon_integrations", "sync_explee", { imported: 0, already: 2, skipped: 1 }),
    act("canon_field_standards", "suggest", { added: 0, ai: "skipped" }),
    act("canon_deal_gaps", "scan_mine", { deals: 2, proposals: 0, failed: 0 }),
    act("canon_tam", "test_provider", { testId: "test" }),
    call({ status: "not_found", email: null }),
  ];
  assert.deepEqual(did, did.map(() => null));
  const not: Array<[string | null, RegExp]> = [
    [refused("canon_create_deal", {}, { result: { status: "invalid", errors: [{ field: "name", message: "name is required" }] } }), /invalid: name is required/],
    [act("canon_records", "archive", { results: [{ result: { status: "conflict", version: 2 } }], unprocessed: [] }), /no row applied: conflict/],
    [refused("canon_upsert_accounts", {}, { upserted: 0, ids: [], rejected: [{ index: 0, reason: "bad domain" }] }), /no row applied: bad domain/],
    [act("canon_review", "apply_plan", { status: "applied", alreadyApplied: true, providerResult: { applied: 0, skipped: 3, unchanged: 0, failed: 0 } }), /no row applied/],
    [act("canon_review", "apply_plan", { status: "failed", error: "1 of 3 failed", providerResult: { applied: 2, skipped: 0, failed: 1 } }), /2 already applied/],
    [act("canon_tam", "stop_fill", { stopped: false }), /nothing left to stop/],
    [act("canon_integrations", "create_plan", { status: "incomplete" }), /incomplete/],
    [act("canon_integrations", "create_plan", { status: "partial", patchPlanId: "plan1" }), /partial.*plan1/],
    // Answers that read as success until their tool said otherwise.
    [act("canon_icp", "suggest", null), /no suggestion started/],
    [act("canon_event_agents", "test_run", { turnId: "t", status: "skipped" }), /skipped/],
    [act("canon_integrations", "sync_explee", { imported: 0, already: 0, skipped: 3 }), /3 leads were skipped/],
    [act("canon_field_standards", "suggest", { added: 2, ai: "failed", detail: "timed out" }), /timed out .*2 mappings saved/],
    [act("canon_deal_gaps", "scan_mine", { deals: 2, proposals: 3, failed: 1 }), /1 of 2.*3 proposals recorded/],
    [act("canon_tam", "test_provider", { testId: "test", error: "Source test failed" }), /Source test failed/],
    [act("canon_tam", "start_job", { jobId: null }), /not set up/],
    [act("canon_ai_fields", "run", { runId: null, refused: "No credits left" }), /No credits left/],
    [act("canon_deal_play", "regenerate_state", { started: false, connected: false }), /connect ChatGPT/],
    [act("canon_market_sources", "start", { searchId: "s1", refused: "Add accounts to an active ICP" }), /Add accounts/],
    [act("canon_deal_play", "rank_prospects", { input: "", keys: [], note: "Jev ranking failed" }), /ranking failed/],
    [act("canon_deal_play", "first_touches", { drafted: 0, error: "timed out" }), /timed out \(the people are on the deal.*only the drafts missing/],
    [act("canon_deal_play", "check_now", { drafted: 1, error: "timed out" }), /its check ran and saved; 1 drafted, the rest missing/],
    [act("canon_audiences", "push", { sent: 0, rejected: 1, unconfirmed: 1 }), /took 1 contacts without saying which/],
    [act("canon_audiences", "push", { sent: 0, rejected: 2, unconfirmed: 0 }), /rejected all 2/],
    // One row already so doesn't hide the one refused.
    [act("canon_review", "apply_plan", { status: "applied", providerResult: { applied: 0, skipped: 2, unchanged: 1, failed: 0 } }), /0 failed, 1 skipped/],
    [call({ connected: false }), /connect ChatGPT/],
    [act("canon_deal_chat", "send", { status: "not_connected" }), /connect ChatGPT/],
    [act("canon_market_investigations", "classify", { skipped: "no LLM available" }), /no LLM/],
    [act("canon_signals", "check_now", false), /no check started/],
    [call({ status: "limit_reached", message: "Daily limit reached" }), /Daily limit reached/],
    [call({ records: 2, applied: 0, unchanged: 0, skipped: 2, failed: 0, skipReason: "Acme: amount not_owned" }), /not_owned/],
  ];
  for (const [why, says] of not) assert.match(why ?? "", says);
  // A caller reads why, even where the function answered nothing.
  assert.deepEqual(answerOf(canonTools.find((t) => t.name === "canon_signals")!, { action: "check_now" }, false).value,
    { ok: false, refused: act("canon_signals", "check_now", false) });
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
