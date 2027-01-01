import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getFunctionName, makeFunctionReference, type FunctionReference } from "convex/server";
import { parseHTML } from "linkedom";
import { act, createElement as h, StrictMode, useLayoutEffect, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { FULL_PERMISSION } from "../convex/lib/access.ts";
import { useViewerSession, ViewerSessionProvider } from "../src/components/shell/viewer-session.ts";
import { viewerObserver } from "../src/components/shell/viewer-observer.ts";
import { classifyViewer } from "../src/lib/viewer-identity.ts";
import { getErrorMessage } from "../src/lib/utils.ts";
import { createViewerSession, type ViewerSession, type ViewerTransport } from "../src/lib/viewer-session.ts";

const me = { _id: "ada", clerkUserId: "issuer|ada", orgId: "crm", role: "admin", capabilities: ["b", "a"] };
const preview = { asUserId: "sam", asName: "Sam" };
const fields = { amount: "hidden", stage: "readOnly" } as const;
const legacy = { role: "rep", preview, objects: { deal: { ...FULL_PERMISSION, fields } } };
const mine = { ...legacy, orgId: "crm", scope: "team-a" };
const current = { _id: "crm", clerkOrgId: "workspace" };
const auth = { mode: "clerk", userId: "ada", organizationId: "workspace", current } as const;
const source = { me, mine, auth };

test("dashboard operations cannot import a raw Convex dispatcher or send a notice to the global toaster", () => {
  const root = join(import.meta.dirname, "../src");
  const files = ["crm", "modules", "records", "reports", "shell", "tasks"].flatMap(area => {
    const path = "components/" + area;
    return readdirSync(join(root, path), { recursive: true, encoding: "utf8" })
      .filter(file => /\.tsx?$/.test(file)).map(file => path + "/" + file);
  });
  files.push(
    "components/customize/workflow-tray.tsx", "components/proposals/change-set-drawer.tsx",
    "components/ui/confirm-dialog.tsx", "components/field-standards/detail-page.tsx", "components/research/ai-cell.tsx",
  );
  files.push(...[
    "home/today", "home/today-rows", "home/daily-briefs", "accounts/page", "contacts/page", "contacts/bulk-reveal-dialog", "deals/page", "tasks/page",
    "customization/page", "customization/data-model-editor", "customization/recipe-modules", "integrations/chatgpt-card", "settings/team-members", "settings/team-tab",
    "settings/permissions-tab", "dashboard-shell",
  ].map(file => "app/dashboard/" + file + ".tsx"));
  const imports: string[] = [];
  for (const file of files) {
    const tree = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest);
    if (tree.text.includes("clipboard")) {
      // Copy helpers can publish their own global notices even inside a viewer step.
      const check = (node: ts.Node, inStep = false) => {
        if (ts.isCallExpression(node)) {
          const name = node.expression.getText(tree);
          if (name === "copyText" || name.endsWith(".clipboard.writeText")) {
            assert.ok(inStep, file + " must start clipboard work inside a viewer step");
            if (name === "copyText") {
              const options = node.arguments[1];
              assert.ok(options && ts.isObjectLiteralExpression(options), file);
              for (const key of ["success", "failure"]) {
                assert.ok(options.properties.some(p => ts.isPropertyAssignment(p) &&
                  p.name.getText(tree) === key && p.initializer.kind === ts.SyntaxKind.NullKeyword), file + " " + key);
              }
            }
          }
          if (name.endsWith(".step")) inStep = true;
        }
        ts.forEachChild(node, child => check(child, inStep));
      };
      check(tree);
    }
    for (const node of tree.statements) {
      if (!ts.isImportDeclaration(node) || node.importClause?.isTypeOnly || !ts.isStringLiteral(node.moduleSpecifier)) continue;
      const from = node.moduleSpecifier.text;
      if (from === "sonner" || from.endsWith("/lib/toast")) imports.push(file + " " + from);
      if (from !== "convex/react") continue;
      const bindings = node.importClause?.namedBindings;
      if (!bindings || ts.isNamespaceImport(bindings)) imports.push(file + " " + from);
      else for (const binding of bindings.elements) {
        const name = (binding.propertyName ?? binding.name).text;
        if (["useAction", "useMutation", "useConvex", "ConvexReactClient"].includes(name) && !binding.isTypeOnly) imports.push(file + " " + name);
      }
    }
  }
  // These pages only use the viewer client for the destructive confirmation.
  for (const [page, operation] of [["audiences", "api.audiences.remove"], ["imports/[jobId]", "api.staging.discard"]]) {
    const file = `app/dashboard/${page}/page.tsx`;
    const tree = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
    const check = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && node.getText(tree) === operation) {
        const call = node.parent;
        assert.ok(ts.isCallExpression(call) && call.arguments[0] === node && call.expression.getText(tree) === "client.mutation", file);
      }
      ts.forEachChild(node, check);
    };
    check(tree);
  }
  assert.deepEqual(imports.sort(), [
    "components/shell/command-palette-results.tsx useConvex",
    "components/shell/viewer-gate.tsx useConvex",
    "components/shell/viewer-toaster.tsx sonner",
  ]);
});

test("a new Clerk workspace waits for its webhook instead of refusing, and someone who lost access is refused", () => {
  let results: Record<string, unknown> = { "users:me": null, "permissions:mine": null, "shell:organization": null };
  const updates = new Set<() => void>();
  const client = { watchQuery: (ref: FunctionReference<"query">) => ({
    localQueryResult: () => results[getFunctionName(ref)],
    onUpdate: (update: () => void) => { updates.add(update); return () => updates.delete(update); },
  }) };
  const clerk = { addListener: () => () => {} };
  const store = viewerObserver(client as never, { mode: "clerk", userId: "ada", sessionId: "s", organizationId: "workspace", clerk: clerk as never }, () => () => {});
  const off = store.subscribe(() => {});
  const seen = [store.getSnapshot().kind];
  for (const next of [{ "users:me": me, "permissions:mine": mine, "shell:organization": current }, { "users:me": null, "permissions:mine": null, "shell:organization": null }]) {
    results = next;
    for (const update of [...updates]) update();
    seen.push(store.getSnapshot().kind);
  }
  off();
  assert.deepEqual(seen, ["joining", "ready", "unavailable"]);
});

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

test("only a read that writes nothing is asked again when Convex drops it, a bounded number of times, and never once revoked", async () => {
  // What the installed Convex client says of an action in flight when its connection restarts: an upgrade may reword it.
  const convex = "../node_modules/convex/dist/esm/browser/";
  const { RequestManager } = await import(convex + "sync/request_manager.js");
  const { createHybridErrorStacktrace } = await import(convex + "logging.js");
  const requests = new RequestManager({}, () => {});
  const answer = requests.request({ type: "Action", requestId: 0, udfPath: "objects:list" }, true);
  requests.restart();
  const dropped = new Error(createHybridErrorStacktrace("action", "objects:list", await answer));

  const ask = async (name: string, failures: number, cause = dropped, onCall: (revoke: () => void) => void = () => {}) => {
    let calls = 0;
    const said: unknown[] = [];
    const { session, revoke } = createViewerSession({ ...transport, action: async () => {
      calls++;
      onCall(revoke);
      if (calls <= failures) throw cause;
      return "answer";
    } });
    const ref = makeFunctionReference<"action", Record<string, never>, string>(name);
    const outcome = await session.run(client => client.action(ref), value => { said.push(value); }, error => { said.push(getErrorMessage(error)); });
    return { outcome, calls, said };
  };
  assert.deepEqual(await ask("objects:list", 2), { outcome: "published", calls: 3, said: ["answer"] });
  const gaveUp = await ask("objects:list", Infinity);
  assert.deepEqual([gaveUp.outcome, gaveUp.calls], ["failed", 4]);
  // A write, and a read that uses up a day's allowance.
  const once = [await ask("objects:writeScoped", Infinity), await ask("moduleTrials:run", Infinity)];
  assert.deepEqual(once.map(r => [r.outcome, r.calls]), [["failed", 1], ["failed", 1]]);
  for (const words of [...gaveUp.said, ...once.flatMap(r => r.said), getErrorMessage(dropped)]) assert.doesNotMatch(String(words), /CONVEX|in flight/);
  assert.deepEqual(await ask("objects:list", Infinity, new Error("refused")), { outcome: "failed", calls: 1, said: ["refused"] });
  assert.deepEqual(await ask("objects:list", Infinity, dropped, revoke => revoke()), { outcome: "cancelled", calls: 1, said: [] });
});
