import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { z } from "zod/v4";
import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import { actionArgumentText } from "../scripts/lib/mcp-action-description.ts";
import { canonTools, toolResultText } from "../src/app/mcp/_canonTools.ts";
import { canonCallTool, canonJobTool, METHOD_COVERS } from "../src/app/mcp/_canonCallTool.ts";
import { allMethods, CUSTOM, methodAction } from "../convex/lib/objects/methods.ts";
import { RETIRED_TOOLS, retiredToolAnswer } from "../convex/lib/objects/retiredTools.ts";

/** Records which Convex functions a tool calls, and how. */
/** What canon_home reads, in an empty workspace. */
const HOME: Record<string, unknown> = {
  "agentIdentityData:whoami": { _id: "u1", orgId: "o1", workspaceName: "Acme" }, "organizations:readiness": { signals: {} }, "permissions:mine": { objects: {} },
  "icps:list": { icps: [], canEdit: true }, "icpSuggestions:current": null, "emailAccounts:mine": { configured: false, accounts: [] }, "chatgptAuth:status": null, "firstEmails:forHome": { rows: [], projectedThrough: null },
  "integrations:readiness": { signals: {} }, "integrationsAvailable:status": {}, "addRecords:recentFills": [], "onboarding:getSteps": [], "unanswered:everSent": false, "addRecords:context": null, "integrations:listSyncRuns": [], "dealReview:list": null, "icps:rankingGaps": { hasIcp: false },
};
function fakeConvex(recordRefs?: boolean) {
  const calls: Array<{ kind: string; name: string; args: unknown }> = [];
  const rec = (kind: string) => async (ref: unknown, args: unknown) => {
    calls.push({ kind, name: getFunctionName(ref as never), args });
    if (kind === "query" && getFunctionName(ref as never) === "modules:describe") return recordRefs === undefined ? {} : { recordRefs };
    if (getFunctionName(ref as never) in HOME) return HOME[getFunctionName(ref as never)];
    if (kind === "query" && ["shell:modules", "users:list", "savedViews:list"].includes(getFunctionName(ref as never))) return [];
    if (getFunctionName(ref as never) === "records:bulkRegister") return { results: [{ streamId: "acc_1", result: { status: "applied" } }], unprocessed: [] };
    return kind === "query" && getFunctionName(ref as never) === "deals:list"
      ? [{ _id: "d1", name: "Acme renewal", amount: 5, secret: "x" }, { _id: "d2", name: "Globex", amount: 7 }]
      : { ok: true };
  };
  return { calls, client: { query: rec("query"), mutation: rec("mutation"), action: rec("action") } as never };
}

const SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
  canon_admin: { action: "audit_log", args: { paginationOpts: { numItems: 25, cursor: null } } },
  canon_get_deal: { dealId: "d1" },
  canon_field_receipts: { dealId: "d1", attribute: "nextStep" },
  canon_propose_facts: { agentId: "a", sourceKind: "call", title: "t", facts: [{ dealId: "d1", attribute: "nextStep", value: "x" }] },
  canon_fact_batch_status: { batchId: "p1" },
  canon_find_entity: { entityType: "account", domain: "acme.com" },
  canon_entity_receipts: { entityId: "e1", attribute: "custom.ehr_vendor" },
  canon_describe_object: { object: "lead" },
  canon_list_records: { object: "account" },
  canon_search_records: { q: "acme" },
  canon_get_record: { streamId: "s1" },
  canon_linkedin_network: { action: "summary", args: {} },
  canon_job: { kind: "companyPeople", id: "r1" },
};


const READ_ACTIONS = new Set([
  "callImportActions:look", "callImports:forMeetingScoped", "callImports:statusScoped",
  "accountHandovers:toStart",
  "dataHealth:read", "employmentChecks:forPerson", "employmentChecks:suggestions",
  "recordChanges:list",
  "csvImports:preview", "importUndo:preview", "linkedinCadences:previewEnroll",
  "prospectResearch:fitPreview", "companyWebFacts:cachedForAccount", "companySystems:cachedForAccount",
  "activityTargets:forRecord", "buyerReplies:forHome", "firstEmails:forHome", "renewals:forHome", "lostBuyers:forHome", "enquiries:forHome", "buyerReplies:named", "unanswered:forHome", "unanswered:last", "failedEmails:instead", "suppressions:mayContact", "suppressions:forPerson", "callList:forHome", "followUps:forHome", "associations:related", "audienceActions:campaigns", "audienceActions:exportViewCsv",
  "audienceActions:preview", "audienceActions:previewDefinition", "automations:preview", "canonEntities:findScoped",
  "canonGate:entityReceiptsScoped", "canonGate:myBatchStatusScoped", "canonGate:reviewQueueScoped", "companyPeople:read",
  "conversationsApi:list", "conversationsApi:thread", "dealCommittee:forCompany", "dealCommittee:forDeal", "dealEmails:forDealScoped", "dealEmails:openFile", "dealEmails:unconfirmedScoped",
  "dealPlays:get", "dealPlays:list", "dealQuarter:outlook", "outreach:answers", "dealReview:list", "duplicates:list", "emailHistory:language", "emailHistory:lastNote", "meetingBrief:forMeeting", "githubRecipes:repositories", "hygiene:auditWorkspace",
  "icpTree:counts", "icpWinners:read", "icps:rankingGaps", "icps:stats", "linkedinCadences:segments",
  "marketSources:read", "calendarFeedActions:free", "meetingInvitations:look", "meetings:about", "meetings:forHome", "modules:pacing", "modules:previewInstall", "modules:readiness", "modules:records",
  "modules:stageHistory", "objects:groups", "objects:historyScoped", "objects:job", "objects:list",
  "objects:read", "objects:search", "objects:searchText", "piRuntime:watch", "modules:report", "recordMerges:preview",
  "records:get", "reportPacing:run", "reports:run", "researchAgents:answersScoped",
  "researchAgents:contactAnswersScoped", "signalWatches:checkFirst", "signals:forAccountScoped", "signals:heatByDomainScoped", "stageHistory:run",
  "salesforceImport:preview", "sequenceVariables:draft", "signalBacktest:run", "staging:countSelection", "stripeBookings:preview",
  "tam:facets", "targets:history", "workspaceRecipes:upstream",
]);

test("the error probe still reads argument names from tier-tagged action descriptions", () => {
  const activities = canonTools.find((t) => t.name === "canon_activities")!;
  assert.match(actionArgumentText(activities.description, "for_record"), /object: .*, id/);
  assert.match(actionArgumentText(activities.description, "log"), /object: .*values: /);
});

test("flat read tools dispatch only audited reads", async () => {
  for (const tool of canonTools.filter((t) => t.risk === "read" && !t.actionRisks)) {
    const f = fakeConvex();
    await tool.run(f.client, SAMPLE_ARGS[tool.name] ?? {});
    for (const call of f.calls) assert.ok(call.kind === "query" || (call.kind === "action" && READ_ACTIONS.has(call.name)), `${tool.name}: ${call.name}`);
  }
});

test("canon_call runs a method by its declared risk, holds its approval key, and refuses an unknown method", async () => {
  const f = fakeConvex();
  const remove = { object: "deal", id: "s1", method: "removeRole", args: { contactId: "con_1" } };
  await canonCallTool.run(f.client, remove);
  assert.deepEqual(f.calls, [{ kind: "action", name: "objects:callScoped", args: remove }]);
  assert.equal(canonCallTool.riskFor!(remove), "dangerous");
  assert.equal(canonCallTool.actionFor!(remove), "deal_remove_role");
  assert.equal(canonCallTool.riskFor!({ ...remove, method: "setRole" }), "write");
  assert.deepEqual(canonCallTool.actionRisks, { ...Object.fromEntries(allMethods().map((m) => [methodAction(m), m.decl.risk])), module_op: "dangerous", module_transition: "dangerous" });
  assert.equal(new Set(allMethods().map(methodAction)).size, allMethods().length);
  for (const action of Object.keys(canonCallTool.actionRisks!)) assert.match(action, /^[a-z_]+$/);
  const unknown = { object: "account", id: "acc_1", method: "setRole" };
  assert.equal(canonCallTool.riskFor!(unknown), "write");
  await assert.rejects(canonCallTool.run(fakeConvex().client, unknown), /no method setRole/);
  await assert.rejects(canonCallTool.run(fakeConvex().client, { ...remove, method: "rule_../invalid" }), /canon_describe_object/);
  const manual = { object: "deal", id: "s1", method: "rule_manualrule1" };
  const rules = fakeConvex();
  await canonCallTool.run(rules.client, z.object(canonCallTool.inputSchema).parse(manual));
  assert.deepEqual(rules.calls, [{ kind: "action", name: "objects:callScoped", args: manual }]);
  assert.equal(canonCallTool.riskFor!(manual), "write");
  assert.equal(canonCallTool.actionFor!(manual), "manual_rule");
  assert.deepEqual(Object.keys(METHOD_COVERS).sort(), allMethods().map((m) => m.key).sort());
  const find = { object: "account", id: "acc_1", method: "findPeople", args: { maxCredits: 30 } };
  const jobs = fakeConvex();
  await canonCallTool.run(jobs.client, find);
  await canonJobTool.run(jobs.client, { kind: "companyPeople", id: "r1" });
  assert.deepEqual(jobs.calls, [{ kind: "action", name: "objects:callScoped", args: find }, { kind: "action", name: "objects:job", args: { kind: "companyPeople", id: "r1" } }]);
  assert.equal(canonCallTool.riskFor!(find), "write");
  // A method on several records passes ids and no id; a custom object's method takes the object's own name.
  const preview = { object: "account", ids: ["acc_1", "acc_2"], method: "previewMerge" };
  const custom = { object: "custom_projects", id: "s9", method: "logActivity", args: { kind: "note", values: { body: "Kickoff" } } };
  const more = fakeConvex();
  await canonCallTool.run(more.client, preview);
  await canonCallTool.run(more.client, custom);
  assert.deepEqual(more.calls.map((c) => c.args), [preview, custom]);
  assert.equal(z.object(canonCallTool.inputSchema).safeParse(custom).success, true);
  // Its approval key is the method's own, custom_log_activity, as actionRisks lists it for every custom object (#1569).
  assert.deepEqual([canonCallTool.riskFor!(preview), canonCallTool.riskFor!(custom), canonCallTool.actionFor!(custom)], ["read", "write", "custom_log_activity"]);
  assert.ok(Object.hasOwn(canonCallTool.actionRisks!, canonCallTool.actionFor!(custom)));
  assert.equal(canonCallTool.riskFor!({ object: "deal", id: "s1", method: "replaceLineItems" }), "dangerous");
});

test("the record tools and canon_call send a module's object to the module, held as canon_module holds the same write", async () => {
  const f = fakeConvex();
  const object = "module.sequences.sequences";
  const tool = (name: string) => canonTools.find((t) => t.name === name)!;
  await tool("canon_describe_object").run(f.client, { object });
  await tool("canon_list_records").run(f.client, { object, limit: 5 });
  await tool("canon_get_record").run(f.client, { object, id: "k1" });
  const launch = { object, id: "k1", method: "transition:sequence.launch", expectedVersion: 2 };
  await canonCallTool.run(f.client, z.object(canonCallTool.inputSchema).parse(launch));
  assert.deepEqual(f.calls.map((c) => c.name), ["moduleObjects:describe", "moduleObjects:list", "moduleObjects:read", "moduleObjects:call"]);
  await assert.rejects(tool("canon_list_records").run(f.client, { object, filter: [] }), /take no filter/);
  assert.deepEqual([canonCallTool.riskFor!(launch), canonCallTool.actionFor!(launch), canonCallTool.actionFor!({ ...launch, method: "op:sequences.update" })], ["dangerous", "module_transition", "module_op"]);
  await assert.rejects(canonCallTool.run(f.client, { ...launch, method: "launch" }), /no method launch/);
});

test("record updates accept typed splits while fact proposals retain their scalar input contract", () => {
  const splits = [{ userId: "users:ada", percentage: 100, kind: "revenue" }];
  const update = canonTools.find((t) => t.name === "canon_update_record")!;
  assert.equal(z.object(update.inputSchema).safeParse({ object: "deal", id: "deal", values: { splitAllocations: splits }, expectedVersion: 2 }).success, true);
  const propose = canonTools.find((t) => t.name === "canon_propose_facts")!;
  assert.equal(z.object(propose.inputSchema).safeParse({ agentId: "a", sourceKind: "call", title: "Proposal", facts: [{ dealId: "d1", attribute: "splitAllocations", value: splits }] }).success, false);
});

test("every tool has a title and every grouped action exposes its risk", () => {
  for (const tool of canonTools) {
    assert.ok(tool.title.trim(), tool.name);
    assert.ok(["read", "write", "dangerous"].includes(tool.risk));
    if (!("action" in tool.inputSchema)) continue;
    const names = (tool.inputSchema.action as z.ZodEnum).options;
    assert.deepEqual(Object.keys(tool.actionRisks!), names);
    for (const action of names) {
      const risk = tool.actionRisks![action];
      assert.ok(tool.description.includes(`- ${action} [${risk}]:`), `${tool.name}.${action}`);
      assert.equal(tool.riskFor!({ action }), risk);
    }
  }
  const play = canonTools.find((t) => t.name === "canon_deal_play")!;
  assert.equal(play.actionRisks!.remove_step, "dangerous");
});

test("the retired tools are gone, and each of their actions maps to methods canon_call runs with the arguments they declare", () => {
  const names = new Set(canonTools.map((t) => t.name));
  for (const tool of Object.keys(RETIRED_TOOLS)) assert.equal(names.has(tool), false, tool);
  // canon_activities keeps the actions no method covers (history; a log about several leads or custom records).
  assert.ok(names.has("canon_activities"));
  for (const [tool, actions] of Object.entries(RETIRED_TOOLS)) {
    for (const [action, { methods, call }] of Object.entries(actions)) {
      const label = `${tool} ${action}`;
      assert.ok(methods.length > 0, label);
      for (const key of methods) {
        const method = allMethods().find((m) => m.key === key);
        assert.ok(method, `${label}: ${key}`);
        assert.equal(method!.name, call.method, `${label}: ${key}`);
        // canon_call's arguments: an object the method is on, its target, and only arguments the method declares.
        assert.equal(z.object(canonCallTool.inputSchema).safeParse({ ...call, object: method!.object, ...(typeof call.id === "string" ? { id: "x" } : {}), ...(call.ids ? { ids: ["a", "b"] } : {}), args: {} }).success, true, label);
        assert.equal(method!.decl.target === "record", typeof call.id === "string", `${label}: target`);
        assert.equal(method!.decl.target === "records", call.ids !== undefined, `${label}: ids`);
        const declared = Object.keys((method!.decl.args?.value ?? {}) as Record<string, unknown>);
        for (const arg of Object.keys((call.args ?? {}) as Record<string, unknown>)) assert.ok(declared.includes(arg), `${label}: ${key} declares ${arg}`);
      }
      if (typeof call.object === "string" && !call.object.startsWith("<")) assert.deepEqual(new Set(methods.map((k) => k.split(".")[0])), new Set([call.object]), label);
    }
  }
  // Every dangerous method that did a retired action is held by that action's old key (mcpApprovals.test.ts).
  assert.deepEqual(allMethods().filter((m) => m.decl.risk === "dangerous" && !m.decl.heldAs).map((m) => m.key).sort(),
    ["account.findBuyers", "account.merge", "account.undoMerge", "contact.merge", "contact.setAutomaticMerges", "contact.undoMerge", "contact.unlinkAccount", "deal.merge", "deal.removeRole", "deal.undoMerge"]);
  assert.deepEqual(allMethods().filter((m) => m.decl.heldAs).map((m) => [m.key, m.decl.heldAs]), [["deal.replaceLineItems", "canon_delete_record"]]);
});

test("a retired tool's answer names its methods and canon_call's arguments, the same whatever it is passed, and runs nothing", () => {
  for (const tool of Object.keys(RETIRED_TOOLS)) {
    const answer = retiredToolAnswer(tool)!;
    assert.match(answer, /was retired/);
    assert.match(answer, /Nothing ran/);
    for (const { call } of Object.values(RETIRED_TOOLS[tool]!)) assert.ok(answer.includes(`canon_call ${JSON.stringify(call)}`), `${tool}: ${call.method}`);
  }
  assert.equal(retiredToolAnswer("canon_activities"), null);
  assert.equal(retiredToolAnswer("canon_call"), null);
});

test("update_record edits a company in one transaction, worked or not, sends a refusal back as it came, and versions other objects", async () => {
  const tool = canonTools.find((t) => t.name === "canon_update_record")!;
  // W6: every company edit is objects.writeScoped's, the first edit of one nobody worked included; nothing falls back.
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const account = (refuse: boolean) => ({
    action: async (ref: unknown, args: Record<string, unknown>) => {
      calls.push({ name: getFunctionName(ref as never), args });
      if (refuse) throw new ConvexError("Save this company with objects.writeScoped, which reads its register row first; nothing was written");
      return { status: "applied", id: args.id, streamId: "s9", version: 7, shard: 2, seq: 40 };
    },
  }) as never;
  assert.deepEqual(await tool.run(account(false), { object: "account", id: "r1", values: { industry: "Software" } }), { status: "applied", id: "r1", version: 7, shard: 2, seq: 40 });
  await assert.rejects(tool.run(account(true), { object: "account", id: "r2", values: { industry: "Software" } }), /nothing was written/);
  assert.deepEqual(calls.map((c) => c.name), ["objects:writeScoped", "objects:writeScoped"]);
  const deal = fakeConvex();
  await tool.run(deal.client, { object: "deal", id: "s1", values: { stage: "Won" }, expectedVersion: 3 });
  assert.deepEqual(deal.calls, [{ kind: "action", name: "objects:writeScoped", args: { object: "deal", streamId: "s1", values: { stage: "Won" }, expectedVersion: 3 } }]);
});

test("update_record edits a person in one transaction, and their triage status answers invalid, named, with no second call", async () => {
  const tool = canonTools.find((t) => t.name === "canon_update_record")!;
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const person = {
    action: async (ref: unknown, args: Record<string, unknown>) => {
      calls.push({ name: getFunctionName(ref as never), args });
      const values = args.values as Record<string, unknown>;
      if ("status" in values) return { status: "invalid", errors: [{ field: "status", message: "A person's status is not edited; set leadStatus instead" }] };
      return { status: "applied", id: args.id, streamId: "s7", version: 5, shard: 1, seq: 12 };
    },
  } as never;
  assert.deepEqual(await tool.run(person, { object: "contact", id: "con_1", values: { title: "CTO" } }), { status: "applied", id: "con_1", version: 5, shard: 1, seq: 12 });
  assert.deepEqual(await tool.run(person, { object: "contact", id: "con_2", values: { status: "working" } }), { status: "invalid", errors: [{ field: "status", message: "A person's status is not edited; set leadStatus instead" }] });
  assert.deepEqual(calls.map((c) => `${c.name}:${String(c.args.object)}`), ["objects:writeScoped:contact", "objects:writeScoped:contact"]);
});

test("upserts keep a caller's idempotency key so a retried batch is not added twice", async () => {
  const f = fakeConvex();
  const accounts = [{ domain: "acme.com", name: "Acme" }];
  await canonTools.find((t) => t.name === "canon_upsert_accounts")!.run(f.client, { accounts, idempotencyKey: "k1" });
  assert.deepEqual(f.calls, [{ kind: "action", name: "records:upsert", args: { object: "account", accounts, idempotencyKey: "k1" } }]);
});

test("propose passes the batch through to canonGate.proposeScoped unchanged", async () => {
  const f = fakeConvex();
  await canonTools.find((t) => t.name === "canon_propose_facts")!.run(f.client, SAMPLE_ARGS.canon_propose_facts);
  assert.deepEqual(f.calls, [{ kind: "action", name: "canonGate:proposeScoped", args: SAMPLE_ARGS.canon_propose_facts }]);
});

test("list_deals filters by name and returns compact deals", async () => {
  const f = fakeConvex();
  const out = await canonTools.find((t) => t.name === "canon_list_deals")!.run(f.client, { nameContains: "acme" });
  assert.deepEqual(out, [{ _id: "d1", name: "Acme renewal", amount: 5 }]);
});

test("grouped tools dispatch a named action to its function and refuse unknown ones", async () => {
  const research = canonTools.find((t) => t.name === "canon_research")!;
  const f = fakeConvex();
  await research.run(f.client, { action: "claim", args: { token: "t1" } });
  assert.deepEqual(f.calls, [{ kind: "mutation", name: "researchSessions:claim", args: { token: "t1" } }]);
  await assert.rejects(() => research.run(fakeConvex().client, { action: "drop_everything" }), /Unknown action/);
  assert.equal(canonTools.find((t) => t.name === "canon_signals")!.risk, "write");
});

test("every grouped action calls its Convex function as the kind it is registered as", async () => {
  const kinds = new Map<string, string>();
  for (const m of allMethods()) {
    const f = fakeConvex();
    await canonCallTool.run(f.client, { object: m.object === CUSTOM ? "custom_projects" : m.object, id: "s1", method: m.name });
    for (const c of f.calls) kinds.set(c.name, c.kind);
  }
  for (const tool of canonTools) {
    const options = (tool.inputSchema.action as { options?: string[] } | undefined)?.options;
    for (const action of options ?? []) {
      if (tool.name === "canon_research" && action === "start") continue; // Server route, covered by councilPublicBoundaries.
      const f = fakeConvex();
      const args = tool.name === "canon_home" ? { today: "2026-12-25" } : action === "offer_text" ? { times: [0], minutes: 30, zone: "UTC" } : {};
      await tool.run(f.client, { action, args });
      for (const c of f.calls) {
        kinds.set(c.name, c.kind);
        if (tool.riskFor?.({ action }) === "read") assert.ok(c.kind === "query" || (c.kind === "action" && READ_ACTIONS.has(c.name)), `${tool.name}.${action}: ${c.name}`);
      }
    }
  }
  // A path kept for older callers re-exports the function from the file it moved to.
  const registeredAs = (file: string, fn: string): string => {
    const source = readFileSync(new URL(`../convex/${file}.ts`, import.meta.url), "utf8");
    const own = new RegExp(`export const ${fn} = (query|mutation|action)\\(`).exec(source)?.[1];
    if (own) return own;
    for (const [, names, from] of source.matchAll(/^export \{ (.+) \} from "\.\/(\w+)";$/gm)) {
      const moved = names.split(", ").map((n) => n.split(" as ")).find((n) => n.at(-1) === fn);
      if (moved) return registeredAs(from, moved[0]);
    }
    return "missing";
  };
  for (const [name, kind] of kinds) {
    const [file, fn] = name.split(":");
    const actual = registeredAs(file, fn);
    assert.equal(kind, actual, `${name} is a ${actual} but an MCP tool calls it as a ${kind}`);
  }
});

test("module writes preserve the legacy mutation until the backend advertises record refs", async () => {
  const tool = canonTools.find((t) => t.name === "canon_module")!;
  const args = { module: "visit-log", op: "visits.update", key: "visit", expect: 2, data: { title: "Updated" } };
  for (const recordRefs of [undefined, true]) {
    const f = fakeConvex(recordRefs);
    await tool.run(f.client, { action: "op", args });
    assert.deepEqual(f.calls, [
      { kind: "query", name: "modules:describe", args: { module: "visit-log" } },
      { kind: recordRefs ? "action" : "mutation", name: recordRefs ? "modules:writeOp" : "modules:op", args },
    ]);
  }
});


test("MCP line-item CRUD schemas admit the object and forward versioned writes to Canon", async () => {
  for (const [name, args, fn] of [
    ["canon_create_record", { object: "lineItem", values: { dealId: "d1", productId: "p1", quantity: 1, totalPrice: 999 } }, "objects:writeScoped"],
    ["canon_update_record", { object: "lineItem", id: "s1", values: { totalPrice: 777 }, expectedVersion: 2 }, "objects:writeScoped"],
    ["canon_delete_record", { object: "lineItem", streamId: "s1", expectedVersion: 3 }, "objects:remove"],
    ["canon_delete_record", { object: "lineItem", streamId: "s1", restore: true, expectedVersion: 4 }, "objects:restore"],
    // A company or person archives as its own page does, not through objects.remove (which refuses them).
    ["canon_delete_record", { object: "account", streamId: "acc_1" }, "records:bulkRegister"],
  ] as const) {
    const tool = canonTools.find((t) => t.name === name)!;
    assert.equal(z.object(tool.inputSchema).safeParse(args).success, true);
    const f = fakeConvex();
    await tool.run(f.client, args);
    assert.equal(f.calls[0].name, fn);
    if ("expectedVersion" in args) assert.equal((f.calls[0].args as { expectedVersion: number }).expectedVersion, args.expectedVersion);
  }
});

test("single-record tools retain the scoped ledger's custom values and account contacts", async () => {
  const record = { values: { "custom.segment": "Enterprise" }, streamId: "s1" };
  const account = { account: { id: "r1" }, contacts: [{ id: "c1" }] };
  const client = {
    query: async () => ({ _id: "d1" }),
    action: async (ref: never) => getFunctionName(ref) === "records:get" ? account : record,
  } as never;
  const deal = await canonTools.find((t) => t.name === "canon_get_deal")!.run(client, { dealId: "d1" }) as { record: unknown };
  assert.deepEqual(deal.record, record);
  const company = await canonTools.find((t) => t.name === "canon_get_record")!.run(client, { accountRecordId: "r1" });
  assert.deepEqual(company, { ...account, record });
});


test("missing TAM suggestions report a lookup miss through the grouped tool", async () => {
  const tool = canonTools.find((t) => t.name === "canon_tam")!;
  const input = { action: "list_suggestions", args: {} };
  assert.equal(z.object(tool.inputSchema).safeParse(input).success, true);
  const calls: string[] = [];
  const result = await tool.run({ query: async (ref: never) => { calls.push(getFunctionName(ref)); return null; } } as never, input);
  assert.deepEqual(calls, ["tamSuggestions:latest"]);
  const output = JSON.parse(toolResultText(tool, input, result));
  assert.equal(output.found, false);
  assert.equal(output.ok, undefined);
});


test("bulk actions fix the lifecycle operation and forward only the action args", async () => {
  const tool = canonTools.find((t) => t.name === "canon_records")!;
  const create = fakeConvex();
  const rows = [{ "custom.name": "Kit" }];
  await tool.run(create.client, { action: "create", args: { object: "custom_kit", rows } });
  assert.deepEqual(create.calls, [{ kind: "action", name: "objects:createManyScoped", args: { object: "custom_kit", rows } }]);
  for (const [action, op] of [["update", "update"], ["archive", "delete"], ["restore", "restore"]]) {
    const f = fakeConvex();
    await tool.run(f.client, { action, orgId: "ignored", args: { object: "lead", streamIds: ["s1"], op: "override" } });
    assert.deepEqual(f.calls, [{ kind: "action", name: "objects:bulkScoped", args: { object: "lead", streamIds: ["s1"], op } }]);
  }
});

test("feedback validates bounded input and dispatches as a caller mutation", async () => {
  const tool = canonTools.find(t => t.name === "canon_feedback")!;
  assert.equal(tool.risk, "write");
  const args = { message: "Workspace setup failed", category: "missing_tool", toolName: "canon_admin", context: "Tried creating a workspace" };
  const schema = z.object(tool.inputSchema);
  assert.equal(schema.safeParse(args).success, true);
  for (const invalid of [{ ...args, message: "" }, { ...args, message: "x".repeat(4001) }, { ...args, context: "x".repeat(4001) }, { ...args, toolName: "x".repeat(101) }, { ...args, category: "unknown" }]) {
    assert.equal(schema.safeParse(invalid).success, false);
  }
  const f = fakeConvex();
  await tool.run(f.client, args);
  assert.deepEqual(f.calls, [{ kind: "mutation", name: "agentFeedback:submit", args }]);
  const admin = fakeConvex();
  await canonTools.find(t => t.name === "canon_admin")!.run(admin.client, { action: "feedback", args: {} });
  assert.deepEqual(admin.calls, [{ kind: "query", name: "agentFeedback:list", args: {} }]);
});

test("canon_list_records answers records as the list has them, without the dashboard's register-trails marker", async () => {
  const tool = canonTools.find((t) => t.name === "canon_list_records")!;
  const client = { action: async () => ({ rows: [{ id: "acc_1", version: 4, registerVersion: 2, values: {} }], total: 1, nextCursor: null }) } as never;
  assert.deepEqual(await tool.run(client, { object: "account" }), { rows: [{ id: "acc_1", version: 4, values: {} }], total: 1, nextCursor: null });
});

test("prospect highlight settings are an ungated workspace read with no arguments", async () => {
  const tool = canonTools.find(t => t.name === "canon_prospect")!;
  const f = fakeConvex();
  const args = {action: "highlight_settings", args: {}};
  assert.equal(tool.riskFor!(args), "read");
  await tool.run(f.client, args);
  assert.deepEqual(f.calls, [{kind: "query", name: "prospectResearch:highlightSettings", args: {}}]);
});

test("canon_module's guide gives every topic whole, and names the topics when asked for one it lacks", async () => {
  const tool = canonTools.find((t) => t.name === "canon_module")!;
  const guide = (args: Record<string, unknown>) => tool.run(null as never, { action: "authoring_guide", args }) as Promise<{ topics: Array<{ topic: string; parts: number }>; parts: number; text: string }>;
  const { topics } = await guide({});
  assert.ok(["collections", "ops", "server-code", "pages"].every((t) => topics.some((x) => x.topic === t)));
  const doc = readFileSync("docs/modules.md", "utf8");
  for (const { topic, parts } of topics) {
    const texts = await Promise.all(Array.from({ length: parts }, (_, i) => guide({ topic, part: i + 1 })));
    assert.ok(doc.includes(texts.map((p) => p.text).join("")), topic);
  }
  await assert.rejects(guide({ topic: "nothing" }), /The topics: .*server-code/);
  await assert.rejects(guide({ topic: "ops", part: 9 }), /one part/);
});
