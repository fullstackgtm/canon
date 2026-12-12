import assert from "node:assert/strict";
import test from "node:test";
import { askThreads, type AskReply } from "../src/lib/ask-canon-threads.ts";

function deferred() {
  let resolve!: (reply: AskReply) => void;
  const promise = new Promise<AskReply>((r) => (resolve = r));
  return { promise, resolve };
}

test("closing Ask Canon keeps a reply running, and reopening shows the latest running thread", async () => {
  askThreads.scope("orgA");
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
  askThreads.scope("orgA");
  const id = askThreads.create();
  const slow = deferred();
  const asked = askThreads.ask(id, "List our accounts", () => slow.promise);
  askThreads.scope("orgB");
  slow.resolve({ status: "ok", answer: "orgA's accounts", sources: [] });
  await asked;
  assert.deepEqual(askThreads.get().threads, []);
});

test("Approve all keeps separate outcomes and never resubmits an approved call on the next batch", async () => {
  askThreads.scope("batch");
  const id = askThreads.create();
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
