import assert from "node:assert/strict";
import { test } from "node:test";
import { makeFunctionReference } from "convex/server";
import { parseHTML } from "linkedom";
import { act, createElement as h, StrictMode, useLayoutEffect, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FULL_PERMISSION } from "../convex/lib/access.ts";
import { useViewerSession, ViewerSessionProvider } from "../src/components/shell/viewer-session.ts";
import { classifyViewer } from "../src/lib/viewer-identity.ts";
import { createViewerSession, type ViewerSession, type ViewerTransport } from "../src/lib/viewer-session.ts";

const me = { _id: "ada", clerkUserId: "issuer|ada", orgId: "crm", role: "admin", capabilities: ["b", "a"] };
const preview = { asUserId: "sam", asName: "Sam" };
const fields = { amount: "hidden", stage: "readOnly" } as const;
const legacy = { role: "rep", preview, objects: { deal: { ...FULL_PERMISSION, fields } } };
const mine = { ...legacy, orgId: "crm", scope: "team-a" };
const current = { _id: "crm", clerkOrgId: "workspace" };
const auth = { mode: "clerk", userId: "ada", organizationId: "workspace", current } as const;
const source = { me, mine, auth };

test("caller identity survives access changes but a viewer needs a matching user, workspace and grants", () => {
  const original = classifyViewer(source);
  assert.ok(original);
  assert.deepEqual(classifyViewer({ ...source, me: { ...me, clerkUserId: "ada" } }), original);
  for (const change of [
    { me: null }, { mine: undefined }, { me: { ...me, isActive: false } }, { mine: { ...mine, orgId: "other" } },
    { mine: { ...mine, preview: null } }, { mine: { ...mine, scope: "" } }, { me: { ...me, role: "rep" } },
    { auth: { ...auth, userId: "another" } }, { auth: { ...auth, organizationId: null } },
    { auth: { ...auth, organizationId: "new" } }, { auth: { ...auth, current: { ...current, _id: "other" } } },
  ]) assert.equal(classifyViewer({ ...source, ...change }), null);
  for (const mode of ["local", "convex", "dev"] as const) {
    const local = { me, mine: legacy, auth: { mode } };
    const before = classifyViewer(local);
    assert.ok(before);
    const changed = classifyViewer({ ...local, mine: { ...legacy, objects: { deal: FULL_PERMISSION } } });
    assert.ok(changed);
    assert.notEqual(changed.viewerKey, before.viewerKey);
    for (const member of [{ ...me, orgId: "other" }, { ...me, _id: "other" }]) {
      const switched = classifyViewer({ ...local, me: member });
      assert.ok(switched);
      assert.notEqual(switched.callerKey, before.callerKey);
      assert.notEqual(switched.viewerKey, before.viewerKey);
    }
  }
  for (const change of [
    { mine: { ...mine, scope: "team-b" } }, { mine: { ...mine, role: "manager" } },
    { mine: { ...mine, role: "admin", preview: null } },
    { mine: { ...mine, preview: { asUserId: "lee" } } }, { me: { ...me, capabilities: ["a"] } },
  ]) {
    const next = classifyViewer({ ...source, ...change });
    assert.equal(next?.callerKey, original.callerKey);
    assert.notEqual(next?.viewerKey, original.viewerKey);
  }
});

const unexpected = () => assert.fail("Unexpected work or delivery");
const lookup = makeFunctionReference<"query", Record<string, never>, string>("records:lookup");
const previewImport = makeFunctionReference<"action", Record<string, never>, string>("records:preview");
const save = makeFunctionReference<"mutation", { id: string }, string>("records:save");
const transport = {
  async query() { return "deal"; },
  async action() { return "preview"; },
  async mutation() { return "saved"; },
} satisfies ViewerTransport;

test("revocation releases all guarded waits before their replies, cleans up and suppresses late errors and writes", async () => {
  const reply = Promise.withResolvers<string>();
  const events: string[] = [];
  const record = (event: string) => { events.push(event); return reply.promise; };
  const { session, revoke } = createViewerSession({
    query: () => record("lookup"), action: () => record("preview"), mutation: () => record("save"),
  });
  const runs = [
    session.run(async client => {
      try {
        await client.action(previewImport);
        return await client.mutation(save, { id: "next" });
      } catch { return "fallback"; }
      finally { events.push("cleanup"); }
    }, unexpected, unexpected),
    session.run(client => client.query(lookup), unexpected, unexpected),
    session.run(client => client.mutation(save, { id: "first" }), unexpected, unexpected),
    session.run(client => client.step(signal => {
      signal.addEventListener("abort", () => events.push("close tab"));
      return record("file");
    }), unexpected, unexpected),
  ];
  revoke();
  assert.deepEqual(events, ["preview", "lookup", "save", "file", "close tab"]);
  assert.deepEqual(await Promise.all(runs), ["cancelled", "cancelled", "cancelled", "cancelled"]);
  reply.reject(new Error("late failure"));
  assert.deepEqual(events, ["preview", "lookup", "save", "file", "close tab", "cleanup"]);
});

test("a raw await cannot let an obsolete operation start another request", async () => {
  const resumed = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<string[]>();
  const dispatched: string[] = [];
  const send = async () => { dispatched.push("sent"); return "sent"; };
  const { session, revoke } = createViewerSession({ query: send, action: send, mutation: send });
  const run = session.run(async client => {
    await resumed.promise;
    const calls = await Promise.allSettled([
      client.query(lookup), client.action(previewImport), client.mutation(save, { id: "late" }),
      client.step(send),
    ]);
    finished.resolve(calls.map(call => call.status));
  }, unexpected, unexpected);
  revoke();
  assert.equal(await run, "cancelled");
  resumed.resolve();
  assert.deepEqual(await finished.promise, ["rejected", "rejected", "rejected", "rejected"]);
  assert.deepEqual(dispatched, []);
});

test("nested operations deliver independently and a throwing publisher never reports a failed write", async () => {
  const { session } = createViewerSession(transport);
  const delivered: unknown[] = [];
  const deliver = (value: unknown): undefined => { delivered.push(value); };
  const result = await session.run(async client => {
    const id = await client.query(lookup);
    await session.run(inner => inner.action(previewImport), deliver, unexpected);
    return client.mutation(save, { id });
  }, deliver, unexpected);
  assert.equal(result, "published");
  assert.equal(await session.run(() => Promise.reject("refused"), unexpected, deliver), "failed");
  const error = new Error("publish");
  await assert.rejects(session.run(client => client.mutation(save, { id: "saved" }), () => { throw error; }, deliver), error);
  assert.deepEqual(delivered, ["preview", "saved", "refused"]);
});

test("a failed parallel request releases a stalled sibling before reporting the failure", async () => {
  const events: string[] = [];
  const { session } = createViewerSession({ ...transport, action: async () => { throw new Error("refused"); } });
  const result = await session.run(client => Promise.all([
    client.step(signal => new Promise<void>(() => {
      signal.addEventListener("abort", () => events.push("closed"));
    })),
    client.action(previewImport),
  ]), unexpected, error => { events.push(String(error)); });
  assert.equal(result, "failed");
  assert.deepEqual(events, ["closed", "Error: refused"]);
});

test("Strict Mode preserves equivalent drafts and permanently revokes callbacks through A to B to A and unmount", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  const root = createRoot(container);
  let currentSession!: ViewerSession;
  let edit!: (text: string) => void;
  function Editor() {
    const session = useViewerSession();
    const [draft, setDraft] = useState("");
    useLayoutEffect(() => { currentSession = session; edit = setDraft; }, [session]);
    return h("span", null, draft);
  }
  assert.throws(() => renderToStaticMarkup(h(Editor)));
  const lifetime = new AbortController();
  let activeDuringAbort: boolean | undefined;
  lifetime.signal.addEventListener("abort", () => { activeDuringAbort = currentSession.isActive(); });
  const show = (viewerKey: string, client: ViewerTransport = transport, signal = lifetime.signal) => act(async () => {
    root.render(h(StrictMode, null, h(ViewerSessionProvider, { viewerKey, client, signal, children: h(Editor) })));
  });
  const first = classifyViewer({ ...source, mine: legacy })!;
  await show(first.viewerKey);
  const a = currentSession;
  const pending = Promise.withResolvers<string>();
  const late = a.run(client => client.step(() => pending.promise), unexpected, unexpected);
  await act(async () => { edit("unsaved"); });
  const renamed = { ...preview, asName: "New name" };
  const reordered = { ...FULL_PERMISSION, fields: { stage: fields.stage, amount: fields.amount } };
  await show(classifyViewer({ auth, me: { ...me, capabilities: ["a", "b", "a"] },
    mine: { ...legacy, preview: renamed, objects: { deal: reordered } } })!.viewerKey);
  assert.equal(container.textContent, "unsaved");
  assert.equal(currentSession, a);
  assert.equal(a.isActive(), true);
  await show(classifyViewer(source)!.viewerKey);
  const b = currentSession;
  assert.equal(container.textContent, "");
  assert.equal(a.isActive(), false);
  assert.equal(b.isActive(), true);
  await show(first.viewerKey);
  pending.resolve("late");
  assert.equal(await late, "cancelled");
  assert.equal(await a.run(unexpected, unexpected, unexpected), "cancelled");
  assert.equal(b.isActive(), false);
  const again = currentSession;
  assert.equal(await again.run(client => client.query(lookup), value => { assert.equal(value, "deal"); }, unexpected), "published");
  const replacement = { ...transport };
  await show(first.viewerKey, replacement);
  assert.equal(again.isActive(), false);
  assert.equal(currentSession.isActive(), true);
  const batched = currentSession;
  await act(async () => { edit("private"); });
  await act(async () => {
    const justResolved = batched.run(client => client.query(lookup), unexpected, unexpected);
    lifetime.abort();
    assert.equal(activeDuringAbort, false);
    assert.equal(batched.isActive(), false);
    assert.equal(await justResolved, "cancelled");
  });
  assert.equal(container.textContent, "");
  await show(first.viewerKey, replacement);
  assert.equal(currentSession, batched);
  await show(first.viewerKey, replacement, new AbortController().signal);
  assert.equal(currentSession.isActive(), true);
  assert.equal(batched.isActive(), false);
  await act(async () => { root.unmount(); });
  assert.equal(currentSession.isActive(), false);
});
