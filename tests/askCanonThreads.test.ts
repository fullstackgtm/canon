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
