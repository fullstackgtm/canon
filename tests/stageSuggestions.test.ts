import assert from "node:assert/strict";
import test from "node:test";
import { conversationFactsPrompt, groundedOutcome, threadText, type ConversationFactsContext, type ThreadMessage } from "../convex/lib/conversations/facts.ts";
import { resolvePipelines } from "../convex/lib/pipelines.ts";
import { defaultModel } from "../recipes/index.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const thread: ThreadMessage[] = [
  { at: Date.UTC(2099, 3, 30, 16), from: "Vendor Bot", direction: "us", text: "Do you still need the blue set? I can cancel the lantern rental." },
  { at: Date.UTC(2099, 4, 1, 10), from: "Curator Bot", direction: "them", text: "The exhibit will use glowstones. We have cancelled the\n  lantern rental for the moon garden." },
  { at: Date.UTC(2099, 4, 1, 11), from: "Vendor Bot", direction: "us", text: "I put the lanterns back in stock." },
];
const context = (o: Partial<ConversationFactsContext> = {}): ConversationFactsContext => ({
  source: { kind: "email", id: "test-thread" }, title: "Lighting for the moon garden", day: "2099-05-01", summary: null,
  text: threadText(thread), owner: { name: "Vendor Bot", email: null },
  deal: { name: "Moon garden lantern rental", stage: "prospecting", nextStep: null, closeDate: "2099-05-20" },
  people: [], askOutcome: true, theirText: threadText(thread.filter((m) => m.direction === "them")), ...o,
});
const lost = { outcome: { value: "lost", evidence: "We have cancelled the lantern rental for the moon garden." } };

test("a loss is kept only when the other company's own message says it, quoted word for word", () => {
  assert.deepEqual(groundedOutcome(lost, context()), { value: "lost", evidence: lost.outcome.evidence });
  // Our own words never close a deal, though they are in the thread.
  assert.equal(groundedOutcome({ outcome: { value: "lost", evidence: "I can cancel the lantern rental." } }, context()), null);
  // A paraphrase is not a quote; an unknown value is not an outcome.
  assert.equal(groundedOutcome({ outcome: { value: "lost", evidence: "We decided against renting lanterns for the garden." } }, context()), null);
  assert.equal(groundedOutcome({ outcome: { value: "paused", evidence: lost.outcome.evidence } }, context()), null);
  // Not asked, or no deal to move: nothing, whatever the model says.
  assert.equal(groundedOutcome(lost, context({ askOutcome: false })), null);
  assert.equal(groundedOutcome(lost, context({ deal: null })), null);
  assert.equal(groundedOutcome({ outcome: null }, context()), null);
});

test("the prompt asks for an outcome only on a thread with a deal; a call's prompt asks for none", () => {
  const define = defaultModel("calls.model").define;
  assert.match(conversationFactsPrompt(context(), define), /- outcome: "lost" only when someone from the other company/);
  assert.match(conversationFactsPrompt(context({ askOutcome: false }), define), /- outcome: null\./);
  assert.match(conversationFactsPrompt(context({ deal: null }), define), /- outcome: null\./);
  assert.doesNotMatch(conversationFactsPrompt(context({ source: { kind: "call", id: "test-call" }, askOutcome: undefined }), define), /outcome/);
});

const S = loadConvex(["stageSuggestions.ts"], {
  "lib.ts": (real) => ({ ...real, requireUser: async () => ({ _id: "test-vendor", orgId: "test-shop", role: "admin", isActive: true }) }),
  "permissions.ts": (real) => ({ ...real, requireWriteAccess: async () => ({ userId: "test-vendor", role: "admin", rules: [] }), accessFor: async () => ({ userId: "test-vendor", role: "admin", rules: [] }) }),
  "objects.ts": (real) => ({ ...real, requireWritable: async () => undefined, saveDealAsCaller: async (_ctx: unknown, _user: unknown, streamId: string, values: unknown) => (saved.push({ streamId, values }), { status: "applied" }) }),
})["stageSuggestions.ts"]!;
const saved: unknown[] = [];

function setup(deal: Record<string, unknown> = {}) {
  saved.length = 0;
  const db = memoryDb({
    deals: [{ _id: "test-rental", orgId: "test-shop", name: "Moon garden lantern rental", stage: "prospecting", isClosed: false, primaryRepId: "test-vendor", ...deal }],
    canonEntities: [{ _id: "test-stream", orgId: "test-shop", projectionTable: "deals", projectionId: "test-rental", entityType: "opportunity" }],
    callSuggestions: [],
  });
  const ctx = { db };
  const record = () => S.record!.handler(ctx, { orgId: "test-shop", userId: "test-vendor", conversationId: "test-thread", channel: "email", dealId: "test-rental", outcome: "lost", evidence: lost.outcome.evidence });
  const rows = () => db.rows("callSuggestions");
  return { db, ctx, record, rows };
}

test("a loss suggests the deal's pipeline's closed-lost stage once, and accepting it is the person's own deal edit", async () => {
  const s = setup();
  assert.equal(await s.record(), 1);
  assert.equal(await s.record(), 0, "one pending stage change per deal");
  const [row] = s.rows();
  assert.equal(row!.kind, "stage");
  assert.equal(row!.dealId, "test-stream");
  assert.deepEqual(JSON.parse(JSON.stringify(row!.values)), { stage: "closed_lost", name: "Closed lost" });
  assert.equal(row!.status, "pending");

  assert.deepEqual(JSON.parse(JSON.stringify(await S.accept!.handler(s.ctx, { id: row!._id }))), { moved: true, stage: "Closed lost" });
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [{ streamId: "test-stream", values: { stage: "closed_lost" } }]);
  assert.equal(s.rows()[0]!.status, "created");
  // Handled: a second accept changes nothing.
  await assert.rejects(S.accept!.handler(s.ctx, { id: row!._id }), /gone or already handled/);
  assert.equal(saved.length, 1);
});

test("a deal closed or moved meanwhile drops its suggestion instead of moving again; a closed deal gets none", async () => {
  const s = setup();
  await s.record();
  const [row] = s.rows();
  await s.db.patch("test-rental", { isClosed: true, stage: "closed_won" });
  // Returned, not thrown, so the dismissal commits (a throw rolls the whole mutation back).
  assert.equal((await S.accept!.handler(s.ctx, { id: row!._id })).moved, false);
  assert.equal(s.rows()[0]!.status, "dismissed");
  assert.deepEqual(saved, []);
  assert.equal(await setup({ isClosed: true, stage: "closed_won" }).record(), 0);
  assert.equal(await setup({ archivedAt: 1 }).record(), 0);
});

test("the closed stage comes from the deal's own pipeline", async () => {
  const { closedStageFor } = S as unknown as { closedStageFor: typeof import("../convex/stageSuggestions.ts").closedStageFor };
  const options = [
    { value: "test-quoted", label: "Order quoted", active: true },
    { value: "test-placed", label: "Order placed", active: true },
    { value: "test-declined", label: "Order declined", active: true },
    { value: "test-held", label: "Rental on hold", active: true },
    { value: "test-cancelled", label: "Rental cancelled", active: true },
  ];
  const pipelines = resolvePipelines(options as never, [
    { id: "test-orders", name: "Test orders", createdAt: 1, stages: [
      { value: "test-quoted", probability: 10, forecastCategory: "pipeline" },
      { value: "test-placed", probability: 100, forecastCategory: "closed_won" },
      { value: "test-declined", probability: 0, forecastCategory: "closed_lost" },
    ] },
    { id: "test-rentals", name: "Test rentals", createdAt: 2, stages: [
      { value: "test-held", probability: 50, forecastCategory: "pipeline" },
      { value: "test-cancelled", probability: 0, forecastCategory: "closed_lost" },
    ] },
  ]);
  assert.equal(closedStageFor(pipelines, "test-held", "lost")?.value, "test-cancelled");
  assert.equal(closedStageFor(pipelines, "test-quoted", "lost")?.value, "test-declined");
  assert.equal(closedStageFor(pipelines, "test-quoted", "won")?.value, "test-placed");
  // The rental pipeline has no won stage, so it must never borrow one from orders.
  assert.equal(closedStageFor(pipelines, "test-held", "won"), null);
  // A stage no pipeline holds falls back to the default pipeline.
  assert.equal(closedStageFor(pipelines, "test-unassigned", "lost")?.value, "test-declined");
});
