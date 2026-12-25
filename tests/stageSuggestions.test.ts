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

const seller = { _id: "users:vendor", orgId: "organizations:shop", name: "Vendor Bot", role: "admin", isActive: true };
const modules = loadConvex(["deals.ts", "stageSuggestions.ts", "dealGaps.ts", "callSuggestions.ts"], {
  "lib.ts": (real) => ({ ...real, requireUser: async (ctx: { user: typeof seller }) => ctx.user, getCurrentUser: async () => seller }),
});
const S = modules["stageSuggestions.ts"]!;

async function setup(channel: "email" | "linkedin" = "email") {
  const { orgId, _id: userId } = seller;
  const db = memoryDb({ organizations: [{ _id: orgId }], users: [seller], emailAccounts: [{ _id: "emailAccounts:inbox", orgId, userId, status: "ok", ingest: true }] });
  const ctx = { db, user: seller, scheduler: { runAfter: async () => {} } };
  await modules["deals.ts"]!.create!.handler(ctx, { name: "Moon garden lantern rental", stage: "prospecting", closeDate: "2099-05-20" });
  const deal = db.rows("deals")[0]!;
  const streamId = db.rows("canonEntities").find((e) => e.projectionId === deal._id)!._id;
  const conversationId = await db.insert("conversations", {
    orgId, ownerUserId: userId, channel, contactIds: [], lastMessageAt: 100, counterpart: {},
    accountRef: "emailAccounts:inbox", externalThreadId: "lantern-rental", createdAt: 100, updatedAt: 100,
  });
  let latest = 100;
  const message = async (at: number, text: string, direction: "in" | "out" = "in") => {
    const externalMessageId = String(db.rows("conversationMessages").length);
    latest = Math.max(at, latest);
    await db.patch(conversationId, { lastMessageAt: latest });
    return db.insert("conversationMessages", { orgId, conversationId, externalMessageId, at, direction, from: direction === "in" ? "buyer" : "seller", text });
  };
  const source = await message(100, thread[1]!.text);
  const record = () => S.record!.handler(ctx, { orgId, userId, conversationId, channel, dealId: deal._id, outcome: "lost", evidence: lost.outcome.evidence });
  const accept = (id: string, user = seller) => S.accept!.handler({ ...ctx, user }, { id });
  const visible = async () => {
    const page = await modules["dealGaps.ts"]!.forDeal!.handler(ctx, { streamId });
    const inbox = await modules["callSuggestions.ts"]!.mine!.handler(ctx, {});
    return [page.stage?.id, inbox.groups[0]?.suggestions[0]?.id];
  };
  return { db, deal, streamId, source, message, record, accept, visible };
}

test("a seller reply leaves the original loss actionable once through the deal writer", async () => {
  const s = await setup();
  assert.equal(await s.record(), 1);
  assert.equal(await s.record(), 0, "one pending stage change per deal");
  const row = s.db.rows("callSuggestions")[0]!;
  assert.equal(row.kind, "stage");
  assert.equal(row.dealId, s.streamId);
  assert.deepEqual(structuredClone(row.values), { stage: "closed_lost", name: "Closed lost" });
  assert.equal(row.status, "pending");
  await s.message(200, thread[2]!.text, "out");
  assert.deepEqual(structuredClone(await s.accept(row._id)), { moved: true, stage: "Closed lost", dealId: s.streamId, version: (s.deal.closing as { version: number }).version });
  assert.equal(s.deal.stage, "closed_lost");
  assert.equal(s.deal.closeDate, new Date().toISOString().slice(0, 10), "it closed today, not on the day it was expected to");
  assert.equal(row.status, "created");
  const facts = s.db.rows("facts").length;
  await assert.rejects(s.accept(row._id), /gone or already handled/);
  assert.equal(s.db.rows("facts").length, facts);
});

test("a buyer reversal repeated inline cannot close the deal through the old card on either seller view", async () => {
  const s = await setup();
  const facts = s.db.rows("facts").length;
  await s.record();
  const { _id: id } = s.db.rows("callSuggestions")[0]!;
  await s.message(200, "We changed our minds. We signed the rental agreement.");
  await s.message(300, 'Where do we collect the lanterns? We wrote "We signed the rental agreement."');
  assert.deepEqual(await s.visible(), [id, id]);
  assert.equal((await s.accept(id)).moved, false);
  assert.equal(s.deal.stage, "prospecting");
  assert.equal(s.db.rows("facts").length, facts);
  assert.deepEqual(await s.visible(), [undefined, undefined]);
  await assert.rejects(s.accept(id));
});

test("LinkedIn accepts reordered history but rejects ambiguous or newly delivered buyer messages", async () => {
  for (const scenario of ["history", "tie", "backfill", "copy", "newer", "erased"]) {
    const s = await setup("linkedin");
    if (scenario === "history") await s.message(50, "What does this cost?");
    if (scenario === "tie") await s.message(100, "Actually, we signed after all.");
    if (scenario === "copy") await s.message(50, lost.outcome.evidence);
    if (scenario === "newer") await s.message(200, "Actually, we signed after all.");
    await s.record();
    const row = s.db.rows("callSuggestions")[0]!;
    if (scenario === "backfill") await s.message(50, "We signed after all.");
    if (scenario === "erased") await s.db.delete(s.source);
    const accepted = scenario === "history";
    assert.equal((await s.accept(row._id)).moved, accepted, scenario);
    assert.equal(s.deal.stage, accepted ? "closed_lost" : "prospecting", scenario);
  }
});

test("a caller without stage permission cannot consume a stale card", async () => {
  const s = await setup();
  await s.record();
  const row = s.db.rows("callSuggestions")[0]!;
  await s.message(200, "We signed after all.");
  await s.db.insert("rolePermissions", { orgId: seller.orgId, role: "manager", rules: [{ object: "deal", fields: [{ apiName: "stage", level: "readOnly" }] }] });
  await assert.rejects(s.accept(row._id, { ...seller, role: "manager" }), /read-only/);
  await assert.rejects(s.accept(row._id, { ...seller, role: "rep" }));
  await s.db.insert("accessPreviews", { orgId: seller.orgId, userId: seller._id, asUserId: "users:other", expiresAt: Date.now() + 60_000 });
  await assert.rejects(s.accept(row._id), /preview/);
  assert.equal(row.status, "pending");
  assert.equal(s.deal.stage, "prospecting");
});

test("a deal closed or moved meanwhile drops its suggestion instead of moving again; a closed deal gets none", async () => {
  const s = await setup();
  await s.record();
  const row = s.db.rows("callSuggestions")[0]!;
  const facts = s.db.rows("facts").length;
  await s.db.patch(s.deal._id, { isClosed: true, stage: "closed_won" });
  assert.equal((await s.accept(row._id)).moved, false);
  assert.equal(row.status, "dismissed");
  assert.equal(s.db.rows("facts").length, facts);
  const closed = await setup();
  await closed.db.patch(closed.deal._id, { isClosed: true, stage: "closed_won" });
  assert.equal(await closed.record(), 0);
  const archived = await setup();
  await archived.db.patch(archived.deal._id, { archivedAt: 1 });
  assert.equal(await archived.record(), 0);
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
