import assert from "node:assert/strict";
import { test } from "node:test";
import { scopeTierLabel, scopedAskQuestion, suggestScopeTier } from "../src/components/customize/scope-tier.ts";
import { methodBadge, railHasContent, recordRail } from "../src/components/records/record-actions.ts";
import type { ActionMethod } from "../recipes/methodActions.ts";

const tierOf = (text: string, hasRecord = true) => suggestScopeTier(text, hasRecord)?.tier ?? null;

test("the pencil suggests a workspace or record tier only for requests that reach past the page", () => {
  for (const text of [
    "When a deal moves to Closed Won, create a renewal task", "every time a new lead comes in assign it to Sam",
    "add an automation that pings Slack", "create a field for renewal date", "new field: churn risk",
    "pin the amount for everyone", "change the workspace nav", "make a renewals page and when a deal closes add it there",
  ]) assert.equal(tierOf(text), "workspace", text);
  for (const text of [
    "set Jane Doe as champion", "add Priya as the economic buyer", "remove Bob from the deal", "find email", "find their phone",
    "find people at this company", "log a call with the CFO", "log a note: budget approved", "merge this with Acme Inc", "regenerate deal state",
  ]) assert.equal(tierOf(text), "record", text);
  // Ordinary layout edits stay on the page.
  for (const text of [
    "", "move the amount up", "add the industry field to the summary", "make the rule section bigger", "merge these two sections",
    "show the champion in the header", "hide the stage path",
  ]) assert.equal(tierOf(text), null, text);
  // No record on screen: a record action is not suggested, a workspace one still is.
  assert.equal(tierOf("set Jane as champion", false), null);
  assert.equal(tierOf("when a deal closes, set the champion", false), "workspace");
  assert.equal(tierOf("when a deal closes, set the champion", true), "workspace");
});

test("the scope chip names the record and who must approve, and the handoff carries the scope to Ask Canon", () => {
  const record = { object: "deal", id: "canonEntities:d1", title: "Northstar renewal", label: "Deal" };
  assert.equal(scopeTierLabel("page", {}), "This page · only you");
  assert.equal(scopeTierLabel("record", { record }), "This record · Northstar renewal");
  assert.equal(scopeTierLabel("workspace", { admin: false }), "Workspace · needs admin");
  assert.equal(scopeTierLabel("workspace", { admin: true }), "Workspace");
  assert.match(scopedAskQuestion("record", " set Jane as champion ", { record }), /^On this deal "Northstar renewal" \(object deal, id canonEntities:d1\).*canon_call\): set Jane as champion$/);
  assert.match(scopedAskQuestion("workspace", "add a field", { admin: false }), /not an admin, so propose it/);
});

const method = (over: Partial<ActionMethod>): ActionMethod => ({
  name: "logActivity", label: "Log activity", description: "", target: "record", kind: "write", latency: "sync", risk: "safe", allowed: true, args: {}, source: "core", ...over,
});
const rule = (id: string, object: string, kind: string, status = "active") => ({ id, name: id, object, status, trigger: { kind } });

test("the Actions & rules rail lists runnable methods and manual rules apart from the object's automatic rules", () => {
  const methods = [
    method({ name: "logActivity" }),
    method({ name: "regenerateState", latency: "job" }),
    method({ name: "rule_r1", label: "Hand off", source: "rule" }),
    method({ name: "setRole", allowed: false }),
    method({ name: "roles", kind: "read" }),
    method({ name: "bulkThing", target: "object" }),
    method({ name: "nested", args: { required: ["x"], properties: { x: { type: "object" } } } }),
  ];
  const rules = [rule("r1", "deal", "manual"), rule("r2", "deal", "record_changed"), rule("r3", "deal", "schedule", "paused"), rule("r4", "account", "record_changed"), rule("r5", "deal", "record_created", "draft")];
  const rail = recordRail("deal", methods, rules);
  assert.deepEqual(rail.actions.map((m) => m.name), ["logActivity", "regenerateState", "rule_r1"]);
  assert.deepEqual(rail.actions.map(methodBadge), ["core · sync", "core · job", "manual rule"]);
  assert.deepEqual(rail.automatic?.map((r) => r.id), ["r2", "r3"]);
  // automations.list answers null for anyone but an admin: their rail hides the When… list and still offers actions.
  const member = recordRail("deal", methods, null);
  assert.equal(member.automatic, null);
  assert.ok(railHasContent(member));
  // An archived record runs nothing; nothing to run and no rules hides the rail.
  assert.deepEqual(recordRail("deal", methods, rules, { deleted: true }).actions, []);
  assert.equal(railHasContent(recordRail("deal", [], null)), false);
  assert.equal(railHasContent(recordRail("deal", [], [rule("r2", "deal", "record_changed")])), true);
});
