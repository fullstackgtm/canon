/**
 * Change sets (convex/workspaceProposals.ts): an envelope over personal page versions, automation proposals and held
 * MCP calls. Members wrap only their own changes; only a person who decides approves or rejects one, and each item
 * applies through its own path (promotion, automations.approve, mcpApprovals.decide). Riley is an admin; Avery a rep;
 * Zed a rep in another workspace.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { CLAIMED } from "../convex/lib/mcpApproval.ts";

const ORG = "organizations:org";
const OTHER = "organizations:other";
const RILEY = "users:riley";
const AVERY = "users:avery";
const ZED = "users:zed";

let signedIn: Record<string, unknown> | null = null;
let agentClient: string | null = null;
/** An admin's "view as" preview: requireUser refuses every mutation while it is live (convex/lib.ts). */
let previewing = false;
const promoted: Array<Record<string, unknown>> = [];
const conflicted = new Set<string>();

const M = loadConvex(["workspaceProposals.ts", "automations.ts", "mcpApprovals.ts"], {
  "lib.ts": (real) => ({
    ...real,
    getCurrentUser: async () => signedIn,
    agentClientOf: async () => agentClient,
    requireUser: async (ctx: { db: { insert?: unknown } }) => {
      if (!signedIn) throw new Error("Not authenticated");
      if (previewing && signedIn.role === "admin" && typeof ctx.db.insert === "function") throw new Error("You are viewing as another member: changes are off until you exit the preview");
      return signedIn;
    },
  }),
  // The promotion itself (workspaceRecipes.runPromotion) has its own tests; here it records what it was asked to promote.
  "workspaceRecipes.ts": (real) => ({
    ...real,
    runPromotion: async (_ctx: unknown, args: { layerId: string }) => {
      if (conflicted.has(args.layerId)) return { conflict: true, blocked: false, markdown: "", baseRevision: 1, layerRevision: 1, stamp: "s" };
      promoted.push(args);
      return { conflict: false, blocked: false, markdown: "", baseRevision: 1, layerRevision: 1, stamp: "s" };
    },
  }),
});
const proposals = M["workspaceProposals.ts"]!;
const automations = M["automations.ts"]!;
const mcp = M["mcpApprovals.ts"]!;

function workspace() {
  promoted.length = 0;
  conflicted.clear();
  const user = (id: string, name: string, role: string, orgId = ORG) => ({ _id: id, orgId, role, isActive: true, name, email: `${name}@acme.test` });
  const db = memoryDb({ users: [user(RILEY, "Riley", "admin"), user(AVERY, "Avery", "rep"), user(ZED, "Zed", "rep", OTHER)] });
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => {} } };
  const handlers: Record<string, { handler: (ctx: unknown, args: unknown) => Promise<unknown> }> = {
    "internal.workspaceProposals.beginApproval": proposals.beginApproval,
    "internal.workspaceProposals.recordItem": proposals.recordItem,
    "internal.workspaceProposals.finishApproval": proposals.finishApproval,
    "api.automations.approve": automations.approve,
    "api.mcpApprovals.decide": mcp.decide,
  };
  // An action's runMutation: one transaction, rolled back whole if it throws.
  const call = async (ref: unknown, args: unknown) => {
    const h = handlers[String(ref)];
    if (!h) throw new Error(`unexpected call ${String(ref)}`);
    const cp = db.checkpoint();
    try {
      return await h.handler(ctx, args);
    } catch (error) {
      db.rollback(cp);
      throw error;
    }
  };
  const actionCtx = { auth: ctx.auth, runMutation: call, runQuery: call };
  return { db, ctx, actionCtx };
}

type W = ReturnType<typeof workspace>;
const as = async (w: W, id: string, agent: string | null = null) => {
  signedIn = await w.db.get(id);
  agentClient = agent;
};
const layer = (w: W, userId: string, key: string, orgId = ORG) => w.db.insert("pageLayers", {
  orgId, userId, target: { point: `${key}.page`, key: "page" }, recipeId: "canon-base", markdown: "# A", baseMarkdown: "# B", baseRevision: 1, revision: 1, updatedAt: 1,
});
const row = (w: W, id: string) => w.db.get(id) as Promise<Record<string, any>>;
/** A value built inside the loaded modules' sandbox, as plain data this realm compares. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const statuses = async (w: W, id: string) => plain((await row(w, id)).items.map((i: { status: string }) => i.status));
const TAG = { name: "Tag", object: "lead", trigger: { kind: "created" }, conditions: [], actions: [{ kind: "set_field", field: "leadSource", value: "rule" }] };

test("a member wraps only their own changes; the creator edits, sends and discards; a decider narrows a sent one", async () => {
  const w = workspace();
  const mine = await layer(w, AVERY, "account");
  const rileys = await layer(w, RILEY, "deal");
  const foreign = await layer(w, ZED, "deal", OTHER);
  await as(w, AVERY);
  for (const layerId of [rileys, foreign]) {
    await assert.rejects(proposals.create.handler(w.ctx, { title: "Mine", items: [{ kind: "page_layer", layerId }] }), /isn't yours/);
  }
  await assert.rejects(proposals.create.handler(w.ctx, { title: "None", items: [] }), /1–20/);
  await assert.rejects(proposals.create.handler(w.ctx, { title: "Twice", items: [{ kind: "page_layer", layerId: mine }, { kind: "page_layer", layerId: mine }] }), /once/);
  const id = await proposals.create.handler(w.ctx, { title: "My account page", status: "draft", items: [{ kind: "page_layer", layerId: mine }] });
  assert.deepEqual(plain((await row(w, id)).items.map((i: Record<string, unknown>) => [i.target, i.selected, i.status, i.summary])), [["account", true, "pending", "Your version of account"]]);

  // Zed is in another workspace: none of it reads or changes.
  await as(w, ZED);
  assert.equal(await proposals.get.handler(w.ctx, { id }), null);
  await assert.rejects(proposals.toggleItem.handler(w.ctx, { id, itemId: "1", selected: false }), /not found/);

  await as(w, AVERY);
  await proposals.toggleItem.handler(w.ctx, { id, itemId: "1", selected: false });
  await assert.rejects(proposals.submit.handler(w.ctx, { id }), /at least one/);
  await proposals.toggleItem.handler(w.ctx, { id, itemId: "1", selected: true });
  await proposals.submit.handler(w.ctx, { id });
  assert.equal((await row(w, id)).status, "submitted");

  await as(w, RILEY);
  await proposals.toggleItem.handler(w.ctx, { id, itemId: "1", selected: false });
  assert.equal((await row(w, id)).items[0].selected, false);
  // A decider's agent narrows nothing, and only the creator discards.
  await as(w, RILEY, "claude");
  await assert.rejects(proposals.toggleItem.handler(w.ctx, { id, itemId: "1", selected: true }), /can't be edited/);
  await as(w, RILEY);
  await assert.rejects(proposals.discard.handler(w.ctx, { id }), /Only its creator/);
  await as(w, AVERY);
  await proposals.discard.handler(w.ctx, { id });
  assert.equal((await proposals.list.handler(w.ctx, {})).length, 0, "a discarded change set leaves the list");
  assert.ok(await w.db.get(mine), "discarding keeps the personal page");
});

test("only a person who decides approves: selected pages promote and rules approve through their own paths, the rest are skipped", async () => {
  const w = workspace();
  const rolePage = await layer(w, AVERY, "account");
  const everyonePage = await layer(w, AVERY, "contact");
  await as(w, AVERY);
  const pages = await proposals.create.handler(w.ctx, { title: "Rep pages", items: [
    { kind: "page_layer", layerId: rolePage, promoteTarget: { kind: "role", roleKey: "rep" } },
    { kind: "page_layer", layerId: everyonePage, promoteTarget: { kind: "everyone" } },
  ] });
  await assert.rejects(proposals.approve.handler(w.actionCtx, { id: pages }), /Only an admin or manager/);
  await as(w, RILEY, "claude");
  await assert.rejects(proposals.approve.handler(w.actionCtx, { id: pages }), /only a person approves/);
  await assert.rejects(proposals.reject.handler(w.ctx, { id: pages }), /only a person approves/);
  await as(w, RILEY);
  previewing = true;
  try {
    await assert.rejects(proposals.approve.handler(w.actionCtx, { id: pages }), /viewing as another member/);
    await assert.rejects(proposals.reject.handler(w.ctx, { id: pages }), /viewing as another member/);
    await assert.rejects(proposals.toggleItem.handler(w.ctx, { id: pages, itemId: "2", selected: false }), /viewing as another member/);
  } finally {
    previewing = false;
  }
  assert.deepEqual(promoted, [], "nothing was refused halfway");

  await proposals.toggleItem.handler(w.ctx, { id: pages, itemId: "2", selected: false });
  const done = await proposals.approve.handler(w.actionCtx, { id: pages });
  assert.equal(done.status, "approved");
  assert.deepEqual(plain(promoted), [{ layerId: rolePage, target: { kind: "role", roleKey: "rep" } }]);
  assert.deepEqual(await statuses(w, pages), ["applied", "skipped"]);
  assert.deepEqual([(await row(w, pages)).decidedBy, (await row(w, pages)).status], [RILEY, "approved"]);
  await assert.rejects(proposals.approve.handler(w.actionCtx, { id: pages }), /already approved/);

  // Rule drafts may be published by an admin agent; the enclosing mixed page/change-set policy stays person-only.
  await as(w, RILEY, "claude");
  const first = await automations.propose.handler(w.ctx, { ...TAG, note: "one" });
  const second = await automations.propose.handler(w.ctx, { ...TAG, name: "Tag again", note: "two" });
  await as(w, RILEY);
  const rules = await proposals.create.handler(w.ctx, { title: "Lead rules", items: [
    { kind: "automation_version", versionId: first.versionId }, { kind: "automation_version", versionId: second.versionId },
  ] });
  const view = await proposals.get.handler(w.ctx, { id: rules });
  assert.match(view.items[0].live.sentence, /^When a lead is created: set .+ to rule\.$/);
  await proposals.toggleItem.handler(w.ctx, { id: rules, itemId: "2", selected: false });
  assert.equal((await proposals.approve.handler(w.actionCtx, { id: rules })).status, "approved");
  const history = await automations.proposals.handler(w.ctx, {});
  assert.deepEqual([history.decided.find((v: { id: string }) => v.id === first.versionId)?.status, history.open.find((v: { id: string }) => v.id === second.versionId)?.status], ["approved", "proposed"]);
  assert.deepEqual(await statuses(w, rules), ["applied", "skipped"]);
  assert.equal(w.db.rows("automationRules").length, 1);
  await as(w, RILEY, "claude");
  await automations.publish.handler(w.ctx, { versionId: second.versionId });
  assert.equal(w.db.rows("automationRules").length, 2);
  agentClient = null;
});

test("an item that fails keeps its reason and the rest still apply; rejecting keeps every personal page", async () => {
  const w = workspace();
  const stale = await layer(w, AVERY, "account");
  const fresh = await layer(w, AVERY, "contact");
  conflicted.add(stale);
  await as(w, AVERY);
  const id = await proposals.create.handler(w.ctx, { title: "Two pages", items: [{ kind: "page_layer", layerId: stale }, { kind: "page_layer", layerId: fresh }] });
  await as(w, RILEY);
  assert.equal((await proposals.approve.handler(w.actionCtx, { id })).status, "partially_applied");
  const items = (await row(w, id)).items;
  assert.deepEqual(await statuses(w, id), ["failed", "applied"]);
  assert.match(items[0].detail, /changed since/);

  const kept = await layer(w, AVERY, "deal");
  await as(w, AVERY);
  const rejected = await proposals.create.handler(w.ctx, { title: "Deal page", items: [{ kind: "page_layer", layerId: kept }] });
  await assert.rejects(proposals.reject.handler(w.ctx, { id: rejected }), /Only an admin or manager/);
  await as(w, RILEY);
  await proposals.reject.handler(w.ctx, { id: rejected, note: "Keep the stage column" });
  assert.deepEqual([(await row(w, rejected)).status, (await row(w, rejected)).decisionNote], ["rejected", "Keep the stage column"]);
  assert.ok(await w.db.get(kept), "the personal page stays its owner's");
});

test("a member approves a change set of their own held calls through mcpApprovals.decide; a decider can't decide someone else's", async () => {
  const w = workspace();
  const now = Date.now();
  const held = await w.db.insert("pendingActions", { orgId: ORG, userId: AVERY, clientId: "canon-ask", tool: "canon_delete_record", args: { object: "task", streamId: "task_1" },
    argsHash: "h", mode: "browser", status: "pending", createdAt: now, expiresAt: now + 60_000 });
  await as(w, RILEY);
  await assert.rejects(proposals.create.handler(w.ctx, { title: "Hers", items: [{ kind: "mcp_approval", approvalId: held }] }), /isn't yours/);
  const share = () => proposals.create.handler(w.ctx, { status: "draft", title: "Deletes", items: [{ kind: "mcp_approval", approvalId: held }] });
  await as(w, AVERY, "canon-cli:sibling");
  await assert.rejects(share, /That held call isn't yours in this workspace/);
  await as(w, AVERY, "canon-ask");
  const shared = await share();
  assert.match((await proposals.get.handler(w.ctx, { id: shared })).items[0].live.args, /task_1/);
  await as(w, AVERY, "canon-cli:sibling");
  const sibling = await proposals.get.handler(w.ctx, { id: shared });
  assert.equal(sibling.items.length, 0);
  assert.equal(sibling.viewer.mayEdit, false);
  await assert.rejects(proposals.toggleItem.handler(w.ctx, { id: shared, itemId: "1", selected: false }), /Change set not found/);
  await assert.rejects(proposals.submit.handler(w.ctx, { id: shared }), /Change set not found/);
  await assert.rejects(proposals.discard.handler(w.ctx, { id: shared }), /Change set not found/);
  await as(w, AVERY, "canon-ask");
  await proposals.submit.handler(w.ctx, { id: shared });
  await as(w, RILEY, "canon-ask");
  assert.equal((await proposals.get.handler(w.ctx, { id: shared })).items.length, 0, "same client, different member");
  await as(w, RILEY);
  assert.match((await proposals.get.handler(w.ctx, { id: shared })).items[0].live.args, /task_1/, "a person reviewing sees the call");
  await as(w, AVERY);
  const id = await share();
  const changeSet = await proposals.get.handler(w.ctx, { id });
  assert.equal(changeSet.viewer.mayApproveOwn, true);
  assert.equal(changeSet.items[0].live.agentName, "Ask Canon");
  await as(w, AVERY, "claude");
  await assert.rejects(proposals.approve.handler(w.actionCtx, { id }), /only a person approves/);
  await as(w, AVERY);
  assert.equal((await proposals.approve.handler(w.actionCtx, { id })).status, "approved");
  assert.equal((await row(w, held)).status, "approved", "approved, not run: its connection claims and runs it once");
  // The change set says what came of the call, not that it was approved.
  const shown = async () => { const set = await proposals.get.handler(w.ctx, { id }); return [set.status, set.items[0].status, (await proposals.list.handler(w.ctx, {})).find((s: { _id: string }) => s._id === id).status]; };
  assert.deepEqual(await shown(), ["partially_applied", "pending", "partially_applied"]);
  await w.db.patch(held, { status: "executed", result: CLAIMED });
  assert.deepEqual(await shown(), ["partially_applied", "pending", "partially_applied"], "no result yet is not applied");
  await w.db.patch(held, { result: "Execution failed: Record not found" });
  assert.deepEqual(await shown(), ["partially_applied", "failed", "partially_applied"]);
  await w.db.patch(held, { result: '{"status":"archived"}' });
  assert.deepEqual(await shown(), ["approved", "applied", "approved"]);
});
