import assert from "node:assert/strict";
import test from "node:test";
import { ConvexError } from "convex/values";
import { getFunctionName } from "convex/server";
import { toV1Error, type V1Client } from "../src/app/api/v1/_lib.ts";
import { changeAssociation, dismissDuplicates, logActivity, mergeRecords, setDealRole, undoMerge } from "../src/app/api/v1/_relations.ts";
import { canonTools } from "../src/app/mcp/_canonTools.ts";

/** Records each Convex call by function name; a name in `deny` throws the admin-only error the function throws. */
function fake(deny: string[] = []) {
  const calls: Array<{ name: string; args: unknown }> = [];
  const answer = async (ref: unknown, args: unknown) => {
    const name = getFunctionName(ref as never);
    if (deny.includes(name)) throw new ConvexError("Only admins and managers can merge records");
    calls.push({ name, args });
    if (name === "objects:describe") return { methods: ["merge", "undoMerge"].map(name => ({ name, allowed: true })) };
    if (name === "recordMerges:prepareUndo") return { object: "account", survivorId: "a" };
    if (name === "mcpApprovals:hold") return null;
    if (name === "mcpApprovals:restMode") return "automatic";
    return { ok: true };
  };
  return { calls, client: { query: answer, mutation: answer, action: answer } as unknown as V1Client };
}

test("MCP tools call the dashboard's functions with the arguments given", async () => {
  const f = fake();
  const run = (tool: string, action: string, args: Record<string, unknown>) =>
    canonTools.find((t) => t.name === tool)!.run(f.client as never, { action, args });
  await run("canon_activities", "log", { object: "note", values: { body: "hi" }, targets: [{ object: "deal", id: "s1" }] });
  assert.deepEqual(f.calls.map((c) => [c.name, (c.args as { object?: string }).object]), [["activityTargets:logScoped", "note"]]);
});

test("REST writes call the same functions, and a role refusal is a 403", async () => {
  const f = fake();
  await mergeRecords(f.client, "account", { survivorId: "a", loserIds: ["b"], picks: {} });
  await undoMerge(f.client, "m1");
  await dismissDuplicates(f.client, "account", { ids: ["a", "b"] });
  await changeAssociation(f.client, { op: "set_parent", accountId: "a", parentId: null });
  await setDealRole(f.client, "s1", { contactId: "c1", role: "signer", reason: "sent the order form" });
  const logged = await logActivity(f.client, { object: "call", values: {}, targets: [{ object: "contact", id: "c1" }] });
  assert.deepEqual(f.calls.filter(c => c.name === "mcpApprovals:hold").map(c => (c.args as { action: string }).action), ["account_merge", "account_undo_merge"]);
  assert.deepEqual(f.calls.filter(c => !["mcpApprovals:restMode", "mcpApprovals:hold", "objects:describe", "recordMerges:prepareUndo"].includes(c.name)).map(c => c.name), [
    "recordMerges:merge", "recordMerges:undo", "duplicates:dismiss", "associations:setParent", "dealCommittee:setRole", "activityTargets:logScoped",
  ]);
  assert.equal(logged.status, 201);
  const denied = fake(["recordMerges:merge"]);
  await assert.rejects(mergeRecords(denied.client, "account", { survivorId: "a", loserIds: ["b"] }), (e) => toV1Error(e).code === "forbidden");
});

test("a REST change that would be refused answers why, and nobody is asked", async () => {
  const f = fake(), names: string[] = [];
  const answer = async (ref: unknown, args: unknown): Promise<unknown> => {
    const name = getFunctionName(ref as never);
    names.push(name);
    if (name === "mcpApprovals:restMode") return "browser";
    if (name === "objects:callScoped") return { status: "conflict", id: "a", version: 2 };
    return (f.client.query as unknown as typeof answer)(ref, args);
  };
  const client = { query: answer, mutation: answer, action: answer } as unknown as V1Client;
  await assert.rejects(mergeRecords(client, "account", { survivorId: "a", loserIds: ["b"], picks: {} }), (e) => {
    const error = toV1Error(e);
    return error.code === "tool_refused" && /Nobody was asked[\s\S]*version 2/.test(error.message);
  });
  assert.ok(!names.includes("mcpApprovals:hold"));
});

test("canon_recipes, Customization's old tool name, still runs the same actions as canon_customization", async () => {
  const current = canonTools.find((t) => t.name === "canon_customization")!;
  const legacy = canonTools.find((t) => t.name === "canon_recipes")!;
  assert.equal(legacy.run, current.run);
  assert.equal(legacy.inputSchema, current.inputSchema);
  assert.equal(legacy.risk, current.risk);
  assert.deepEqual(legacy.actionRisks, current.actionRisks);
  const f = fake();
  for (const tool of ["canon_customization", "canon_recipes"]) await canonTools.find((t) => t.name === tool)!.run(f.client as never, { action: "list_contributions", args: {} });
  assert.deepEqual(f.calls.map((c) => c.name), ["recipes:contributions", "recipes:contributions"]);
});
