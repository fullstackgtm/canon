import assert from "node:assert/strict";
import test from "node:test";
import { conversationFactsPrompt, groundedOutcome, threadText, type ConversationFactsContext, type ThreadMessage } from "../convex/lib/conversations/facts.ts";
import { resolvePipelines } from "../convex/lib/pipelines.ts";
import { defaultModel } from "../recipes/index.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

// The shape of a real loss on dev (2026-12-01): our calendar-invite nudge, their reply declining, our acknowledgement.
const thread: ThreadMessage[] = [
  { at: Date.UTC(2026, 10, 30, 18), from: "Ryan", direction: "us", text: "Hey Oliver, Got a few bounces from your email. Let me know if there's a time that works for you to connect in the next week or two! If you decide not to move forward, no worries." },
  { at: Date.UTC(2026, 11, 1, 11), from: "Oliver Jackson", direction: "them", text: "To be transparent, after several conversations we've decided to go a\ndifferent route initially. This comes down to two factors: Access and Cost." },
  { at: Date.UTC(2026, 11, 1, 14), from: "Ryan", direction: "us", text: "Understood, Oliver. Thanks for the transparency and for letting me know." },
];
const context = (o: Partial<ConversationFactsContext> = {}): ConversationFactsContext => ({
  source: { kind: "email", id: "conversations:w" }, title: "Oliver Jackson", day: "2026-12-01", summary: null,
  text: threadText(thread), owner: { name: "Ryan", email: null },
  deal: { name: "Workday - consulting pilot", stage: "prospecting", nextStep: null, closeDate: "2027-01-30" },
  people: [], askOutcome: true, theirText: threadText(thread.filter((m) => m.direction === "them")), ...o,
});
const lost = { outcome: { value: "lost", evidence: "after several conversations we've decided to go a different route initially." } };

test("a loss is kept only when the other company's own message says it, quoted word for word", () => {
  assert.deepEqual(groundedOutcome(lost, context()), { value: "lost", evidence: lost.outcome.evidence });
  // Our own words never close a deal, though they are in the thread.
  assert.equal(groundedOutcome({ outcome: { value: "lost", evidence: "If you decide not to move forward, no worries." } }, context()), null);
  // A paraphrase is not a quote; an unknown value is not an outcome.
  assert.equal(groundedOutcome({ outcome: { value: "lost", evidence: "They decided to go with another vendor." } }, context()), null);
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
  assert.doesNotMatch(conversationFactsPrompt(context({ source: { kind: "call", id: "c" }, askOutcome: undefined }), define), /outcome/);
});

const S = loadConvex(["stageSuggestions.ts"], {
  "lib.ts": (real) => ({ ...real, requireUser: async () => ({ _id: "users:ryan", orgId: "organizations:o", role: "admin", isActive: true }) }),
  "permissions.ts": (real) => ({ ...real, requireWriteAccess: async () => ({ userId: "users:ryan", role: "admin", rules: [] }), accessFor: async () => ({ userId: "users:ryan", role: "admin", rules: [] }) }),
  "objects.ts": (real) => ({ ...real, requireWritable: async () => undefined, saveDealAsCaller: async (_ctx: unknown, _user: unknown, streamId: string, values: unknown) => (saved.push({ streamId, values }), { status: "applied" }) }),
})["stageSuggestions.ts"]!;
const saved: unknown[] = [];

function setup(deal: Record<string, unknown> = {}) {
  saved.length = 0;
  const db = memoryDb({
    deals: [{ _id: "deals:w", orgId: "organizations:o", name: "Workday - consulting pilot", stage: "prospecting", isClosed: false, primaryRepId: "users:ryan", ...deal }],
    canonEntities: [{ _id: "canonEntities:w", orgId: "organizations:o", projectionTable: "deals", projectionId: "deals:w", entityType: "opportunity" }],
    callSuggestions: [],
  });
  const ctx = { db };
  const record = () => S.record!.handler(ctx, { orgId: "organizations:o", userId: "users:ryan", conversationId: "conversations:w", channel: "email", dealId: "deals:w", outcome: "lost", evidence: lost.outcome.evidence });
  const rows = () => db.rows("callSuggestions");
  return { db, ctx, record, rows };
}

test("a loss suggests the deal's pipeline's closed-lost stage once, and accepting it is the person's own deal edit", async () => {
  const s = setup();
  assert.equal(await s.record(), 1);
  assert.equal(await s.record(), 0, "one pending stage change per deal");
  const [row] = s.rows();
  assert.equal(row!.kind, "stage");
  assert.equal(row!.dealId, "canonEntities:w");
  assert.deepEqual(JSON.parse(JSON.stringify(row!.values)), { stage: "closed_lost", name: "Closed lost" });
  assert.equal(row!.status, "pending");

  assert.deepEqual(JSON.parse(JSON.stringify(await S.accept!.handler(s.ctx, { id: row!._id }))), { moved: true, stage: "Closed lost" });
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [{ streamId: "canonEntities:w", values: { stage: "closed_lost" } }]);
  assert.equal(s.rows()[0]!.status, "created");
  // Handled: a second accept changes nothing.
  await assert.rejects(S.accept!.handler(s.ctx, { id: row!._id }), /gone or already handled/);
  assert.equal(saved.length, 1);
});

test("a deal closed or moved meanwhile drops its suggestion instead of moving again; a closed deal gets none", async () => {
  const s = setup();
  await s.record();
  const [row] = s.rows();
  await s.db.patch("deals:w", { isClosed: true, stage: "closed_won" });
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
    { value: "new", label: "New", active: true }, { value: "won", label: "Won", active: true }, { value: "lost", label: "Lost", active: true },
    { value: "r_open", label: "Renewal open", active: true }, { value: "r_lost", label: "Renewal lost", active: true },
  ];
  const pipelines = resolvePipelines(options as never, [
    { id: "p1", name: "New business", createdAt: 1, stages: [{ value: "new", probability: 10, forecastCategory: "pipeline" }, { value: "won", probability: 100, forecastCategory: "closed_won" }, { value: "lost", probability: 0, forecastCategory: "closed_lost" }] },
    { id: "p2", name: "Renewals", createdAt: 2, stages: [{ value: "r_open", probability: 50, forecastCategory: "pipeline" }, { value: "r_lost", probability: 0, forecastCategory: "closed_lost" }] },
  ]);
  assert.equal(closedStageFor(pipelines, "r_open", "lost")?.value, "r_lost");
  assert.equal(closedStageFor(pipelines, "new", "lost")?.value, "lost");
  assert.equal(closedStageFor(pipelines, "new", "won")?.value, "won");
  // A renewal pipeline with no won stage suggests nothing rather than another pipeline's stage.
  assert.equal(closedStageFor(pipelines, "r_open", "won"), null);
  // A stage no pipeline holds falls back to the default pipeline.
  assert.equal(closedStageFor(pipelines, "gone", "lost")?.value, "lost");
});
