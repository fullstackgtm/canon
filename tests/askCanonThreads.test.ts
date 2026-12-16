import assert from "node:assert/strict";
import test from "node:test";
import { askThreadsFor, readAskReply, type AskReply } from "../src/lib/ask-canon-threads.ts";

const askThreads = askThreadsFor({ isActive: () => true });

function deferred() {
  let resolve!: (reply: AskReply) => void;
  const promise = new Promise<AskReply>((r) => (resolve = r));
  return { promise, resolve };
}

test("closing Ask Canon keeps a reply running, and reopening shows the latest running thread", async () => {
  askThreads.scope({ orgId: "orgA", scope: "member" });
  const first = askThreads.create();
  const slow = deferred();
  const asked = askThreads.ask(first, "Which deals close this month?", () => slow.promise);
  askThreads.setOpen(false);

  const second = askThreads.create();
  assert.notEqual(second, first);
  await askThreads.ask(second, "Who owns Acme?", async () => ({ status: "ok", answer: "Ada.", sources: [] }));

  askThreads.setOpen(true);
  assert.equal(askThreads.get().activeId, first, "the running thread wins over the newer finished one");
  askThreads.setOpen(false);

  slow.resolve({ status: "ok", answer: "Two deals.", sources: [] });
  await asked;
  const done = askThreads.get().threads.find((t) => t.id === first)!;
  assert.equal(done.busy, false);
  assert.equal(done.turns.at(-1)?.content, "Two deals.");
  assert.equal(done.unseen, true, "an answer that landed while closed is marked new");
});

test("a workspace switch drops every thread and the reply still in flight", async () => {
  askThreads.scope({ orgId: "orgA", scope: "member" });
  const id = askThreads.create();
  const slow = deferred();
  const asked = askThreads.ask(id, "List our accounts", () => slow.promise);
  askThreads.scope({ orgId: "orgB", scope: "member" });
  slow.resolve({ status: "ok", answer: "orgA's accounts", sources: [] });
  await asked;
  assert.deepEqual(askThreads.get().threads, []);
});

test("Approve all keeps separate outcomes and never resubmits an approved call on the next batch", async () => {
  askThreads.scope({ orgId: "batch", scope: "member" });
  const id = askThreads.create({ mode: "act" });
  const held = ["ran", "failed", "retry", "pending"].map(id => ({ id, tool: "canon_delete_record", args: { streamId: id } }));
  await askThreads.ask(id, "Archive", async () => ({ status: "ok", answer: "", sources: [], held }));
  const turn = () => askThreads.get().threads[0].turns[1];
  const calls: string[] = [];
  await askThreads.approveAll(id, turn(), async ({ approve }) => {
    calls.push(approve!);
    if (approve === "retry") return { status: "error", message: "Offline" };
    return { status: "ok", answer: "", sources: [], approval: approve === "failed" ? "failed" : "ran" };
  }, async action => { if (action === "pending") throw new Error("Decision failed"); });
  assert.deepEqual(turn().decisions, { ran: "approved", failed: "failed", retry: "authorized" });
  await askThreads.approveAll(id, turn(), async ({ approve }) => {
    calls.push(approve!);
    return { status: "ok", answer: "", sources: [] };
  }, async () => {});
  assert.deepEqual(calls, ["ran", "failed", "retry", "pending"]);
});

test("briefs are isolated from action drafts and an access change in the same workspace drops a late answer", async () => {
  const session = { orgId: "shared", scope: "seller" };
  askThreads.scope(session);
  const action = askThreads.create({ mode: "act" });
  const focus = { object: "account" as const, id: "a1", title: "Untrusted title" };
  const brief = askThreads.create({ focus, draft: "Summarize the account" });
  assert.notEqual(brief, action);
  const slow = deferred();
  let sent: unknown;
  const asked = askThreads.ask(brief, "Summarize", body => {
    sent = body;
    return slow.promise;
  });
  assert.deepEqual(sent, { ...session, mode: "read", brief: "Summarize", focus: { object: "account", id: "a1" }, history: [] });
  askThreads.scope({ ...session, scope: "preview" });
  slow.resolve({ status: "ok", answer: "Private", sources: [] });
  await asked;
  assert.deepEqual(askThreads.get().threads, []);
});

test("a dropped plan restores the unsent question and a read response cannot supply an approval", async () => {
  askThreads.scope({ orgId: "personal", scope: "one" });
  const id = askThreads.create();
  const call = { id: "held1", tool: "canon_delete_record", args: {} };
  await askThreads.ask(id, "Find next steps", async () => ({ status: "not_connected" }));
  assert.equal(askThreads.get().threads[0].draft, "Find next steps");
  assert.deepEqual(askThreads.get().threads[0].turns, []);
  await askThreads.ask(id, "Find next steps", async () => ({ status: "ok", answer: "See calendar", sources: [], held: [call] }));
  assert.equal(askThreads.get().threads[0].turns[1].held, undefined);
  let decisions = 0;
  await askThreads.approve(id, call, async () => ({ status: "not_connected" }), async () => { decisions++; });
  assert.equal(decisions, 0);
});

test("later action turns never replay an instruction whose result was lost", async () => {
  askThreads.scope({ orgId: "workspace", scope: "writer" });
  const id = askThreads.create({ mode: "act" });
  await askThreads.ask(id, "Log a call", async () => { throw new Error("Lost connection"); });
  askThreads.setDraftMode(id, "read");
  assert.equal(askThreads.get().threads[0].mode, "act");
  let history: unknown;
  await askThreads.ask(id, "Find the last call", async body => {
    history = body.history;
    return { status: "ok", answer: "No call", sources: [] };
  });
  assert.deepEqual(history, []);
});

test("a lost gateway reply cannot confirm a write, even when retrying the same approval", async () => {
  askThreads.scope({ orgId: "gateway", scope: "writer" });
  const id = askThreads.create({ mode: "act" });
  const lost = () => readAskReply(new Response("<html>Timeout</html>", { status: 504 }));
  const turns = () => askThreads.get().threads[0].turns;
  await askThreads.ask(id, "Create a task", lost);
  assert.match(turns().at(-1)!.content, /check the record before retrying/i);
  await assert.rejects(readAskReply(Response.json({ status: 503 }, { status: 503 })));
  assert.deepEqual(await readAskReply(Response.json({ error: "Sign in first." }, { status: 401 })),
    { status: "error", message: "Sign in first." });

  const call = { id: "held", tool: "canon_delete_record", args: {} };
  await askThreads.ask(id, "Archive", async () => ({ status: "ok", answer: "", sources: [], held: [call] }));
  const decision = () => turns().find(t => t.held)?.decisions?.[call.id];
  let approvals = 0;
  const approve = async () => { approvals++; };
  await askThreads.approve(id, call, lost, approve);
  assert.equal(decision(), "unconfirmed");
  await askThreads.approve(id, call, async body => {
    assert.equal(body.approve, call.id);
    return { status: "error", message: "Already spent", held: "spent" };
  }, approve);
  assert.equal(decision(), "unknown");
  assert.equal(approvals, 1);
});
