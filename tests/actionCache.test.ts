// src/lib/action-cache.ts: the last answers of a viewer's read-only actions, drawn while they are read again.
import assert from "node:assert/strict";
import test from "node:test";
import { ActionCache, actionCacheFor, actionKey, invalidateActionCache, viewerHasUnrestrictedRecords } from "../src/lib/action-cache.ts";
import { createViewerSession, type ViewerTransport } from "../src/lib/viewer-session.ts";

test("the least recently used answer leaves first", () => {
  const cache = new ActionCache({ max: 2 });
  cache.set("a", 1, cache.begin());
  cache.set("b", 2, cache.begin());
  assert.equal(cache.get("a"), 1);
  cache.set("c", 3, cache.begin());
  assert.equal(cache.get("b"), undefined, "b was used least recently");
  assert.deepEqual([cache.get("a"), cache.get("c"), cache.size], [1, 3, 2]);
});

test("an answer older than the fresh window is not drawn", () => {
  let now = 0;
  const cache = new ActionCache({ freshMs: 20_000, now: () => now });
  cache.set("k", "v", cache.begin());
  now = 20_000;
  assert.equal(cache.get("k"), "v");
  now = 20_001;
  assert.equal(cache.get("k"), undefined);
  assert.equal(cache.size, 0, "an expired answer is dropped");
});

test("invalidating forgets answers and refuses reads that started before it", () => {
  const cache = new ActionCache();
  cache.set(actionKey("objects:list", ["deal"]), 1, cache.begin());
  cache.set(actionKey("reports:run", { reportId: "r" }), 2, cache.begin());
  const before = cache.begin();
  cache.invalidate((key) => key.startsWith("objects:list:"));
  assert.equal(cache.get(actionKey("objects:list", ["deal"])), undefined);
  assert.equal(cache.get(actionKey("reports:run", { reportId: "r" })), 2);
  cache.set("late", "stale", before);
  assert.equal(cache.get("late"), undefined, "a read begun before the write cannot store its answer");
  cache.set("late", "fresh", cache.begin());
  assert.equal(cache.get("late"), "fresh");
  cache.invalidate();
  assert.equal(cache.size, 0);
});

const transport = (): ViewerTransport => ({
  query: (async () => null) as ViewerTransport["query"],
  action: (async () => null) as ViewerTransport["action"],
  mutation: (async () => null) as ViewerTransport["mutation"],
});

test("each viewer session has its own cache, emptied by its writes and gone when it is revoked", async () => {
  // Two viewers (another user, org, or an admin's View As): two sessions, nothing shared.
  const alice = createViewerSession(transport(), new AbortController().signal);
  const previewing = createViewerSession(transport(), new AbortController().signal);
  const key = actionKey("reports:run", { reportId: "r" });
  const cache = actionCacheFor(alice.session);
  assert.equal(actionCacheFor(alice.session), cache, "one cache per session");
  cache.set(key, "alice's", cache.begin());
  assert.equal(actionCacheFor(previewing.session).get(key), undefined);

  // A mutation the session runs empties its cache, and only its own.
  actionCacheFor(previewing.session).set(key, "preview's", actionCacheFor(previewing.session).begin());
  const token = cache.begin();
  await alice.session.run((client) => client.mutation("reports:update" as never), () => undefined, () => undefined);
  assert.equal(cache.get(key), undefined);
  cache.set(key, "from before the write", token);
  assert.equal(cache.get(key), undefined);
  assert.equal(actionCacheFor(previewing.session).get(key), "preview's");

  // A read-only action leaves cached entries intact, while a mutating action empties them and rejects pre-write reads.
  cache.set(key, "alice's", cache.begin());
  const siblingToken = cache.begin();
  await alice.session.run((client) => client.action("objects:list" as never), () => undefined, () => undefined);
  assert.equal(cache.get(key), "alice's");
  cache.delete(key);
  assert.equal(cache.get(key), undefined);
  cache.set("sibling", "ok", siblingToken);
  assert.equal(cache.get("sibling"), "ok", "key-scoped delete preserves sibling tokens");
  const preWrite = cache.begin();
  await alice.session.run((client) => client.action("objects:writeScoped" as never), () => undefined, () => undefined);
  assert.equal(cache.get("sibling"), undefined);
  cache.set("sibling", "stale", preWrite);
  assert.equal(cache.get("sibling"), undefined);

  invalidateActionCache(previewing.session);
  assert.equal(actionCacheFor(previewing.session).get(key), undefined);

  // A revoked session eagerly empties its existing cache even before actionCacheFor is called again.
  cache.set(key, "alice's", cache.begin());
  alice.revoke();
  assert.equal(cache.get(key), undefined, "revoke eagerly empties the old cache");
  const after = actionCacheFor(alice.session);
  after.set(key, "late", after.begin());
  assert.equal(after.get(key), undefined);

  // Constructing a session with an already-aborted signal returns an inactive session without throwing.
  const aborted = createViewerSession(transport(), AbortSignal.abort());
  assert.equal(aborted.session.isActive(), false);
  assert.equal(actionCacheFor(aborted.session).get(key), undefined);

  // Caching CP14-scoped list/report answers fails closed unless permissions.mine confirms unrestricted records.
  assert.equal(viewerHasUnrestrictedRecords(undefined), false);
  assert.equal(viewerHasUnrestrictedRecords({}), false);
  assert.equal(viewerHasUnrestrictedRecords({ unrestricted: false }), false);
  assert.equal(viewerHasUnrestrictedRecords({ unrestricted: true }), true);
});
