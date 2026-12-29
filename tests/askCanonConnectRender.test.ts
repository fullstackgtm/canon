import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { moduleViewer } from "./support/moduleViewer.ts";
import { createViewerSession, type ViewerSession, type ViewerTransport } from "../src/lib/viewer-session.ts";

const require = createRequire(import.meta.url);

test("Ask Canon waits for a click to connect and opens palette questions as editable drafts", async () => {
  let starts = 0;
  let connected = false;
  let submitted = 0;
  const listeners = new Map<string, (event: unknown) => void>();
  let connect: (() => void) | undefined;
  const effects: Array<() => void | (() => void)> = [];
  const runtime = require("react/jsx-runtime");
  const capture = (factory: typeof runtime.jsx) => (type: unknown, props: { onClick?: () => void }, key: unknown) => {
    if (type === "button" && props.onClick) connect = props.onClick;
    return factory(type, props, key);
  };
  const passthrough = ({ children }: { children: ReactNode }) => children;
  const noop = () => {};
  const lifetime = new AbortController();
  const started = Promise.withResolvers<{ userCode: string }>();
  const pending: Promise<unknown>[] = [];
  let copies = 0;
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected request"); };
  const { session } = createViewerSession({
    query: unexpected,
    mutation: unexpected,
    action: ((ref: unknown) => { assert.equal(ref, "start"); starts++; return started.promise; }) as ViewerTransport["action"],
  }, lifetime.signal);
  const viewer: ViewerSession = {
    ...session,
    run(...args) {
      const operation = session.run(...args);
      pending.push(operation);
      return operation;
    },
  };
  const stubs: Record<string, unknown> = {
    react: { ...require("react"), useEffect: (effect: () => void) => effects.push(effect) },
    "react/jsx-runtime": { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) },
    "next/navigation": { usePathname: () => "/dashboard/accounts" },
    "convex/react": {
      useQuery: (ref: string) => ref === "status" ? { status: connected ? "connected" : "signed-out" } : null,
    },
    "@/lib/use-optional-query": { useOptionalQuery: (ref: string) => ref === "status" ? { status: connected ? "connected" : "signed-out" } : null },
    "./viewer-session": { useViewerSession: () => viewer },
    "./viewer-snapshot": { useViewerSnapshot: () => ({ signal: lifetime.signal, mine: { orgId: "org", scope: "viewer", preview: null } }) },
    "@/lib/viewer-toast": { viewerToast: () => ({ error: assert.fail }) },
    "@/lib/utils": { cn: require("clsx").clsx },
    "@/lib/use-click-plan": { useClickPlan: () => ({ chatgpt: { status: connected ? "connected" : "signed-out" }, loading: false, plan: connected ? "chatgpt" : null, name: "ChatGPT", useClaude: false, click: {}, offersClaude: false, offersKey: false, keySaved: false, pressOnly: false, runsOn: "your ChatGPT plan" }) },
    "@/lib/clipboard": { copyText: async () => { copies++; return true; } },
    "@/components/dashboard": { LoadingRows: noop },
    "@/components/integration-gate": { IntegrationGate: passthrough },
    "@/components/ui/sheet": Object.fromEntries(
      ["Sheet", "SheetContent", "SheetDescription", "SheetHeader", "SheetTitle"].map((name) => [name, passthrough]),
    ),
  };
  const api = { chatgptAuth: { status: "status" }, chatgptAuthActions: { start: "start" }, askCanon: {}, permissions: { mine: "view" }, users: {}, mcpApprovals: { decide: "decide" } };
  function load(path: string) {
    const exports: Record<string, ComponentType> = {};
    const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
    });
    runInNewContext(outputText, {
      exports,
      CustomEvent,
      window: {
        addEventListener: listeners.set.bind(listeners), removeEventListener: noop, setTimeout: noop,
        dispatchEvent: (event: Event) => listeners.get(event.type)?.(event),
      },
      fetch: () => { submitted++; },
      require: (id: string) => id.endsWith("/_generated/api") ? { api } : stubs[id] ?? require(id),
    });
    return exports;
  }

  // Only a held approval's card reads these, and none is held here.
  for (const id of ["../../convex/lib/addRecords", "../../convex/lib/email/deal", "../../convex/lib/staging", "@/components/crm/add-records/phrases", "@/components/shell/viewer-session", "@/lib/plural"]) stubs[id] = {};
  stubs["@/components/approval-review"] = load("../src/components/approval-review.tsx");
  stubs["@/lib/background-activity"] = { formatRelativeTime: () => "" };
  stubs["../../convex/lib/ask/askLoop.ts"] = require("../convex/lib/ask/askLoop.ts");
  stubs["@/lib/ask-canon-threads"] = load("../src/lib/ask-canon-threads.ts");
  stubs["@/lib/open-ask-canon"] = load("../src/lib/open-ask-canon.ts");
  stubs["@/components/shell/use-viewer-task"] = load("../src/components/shell/use-viewer-task.ts");
  stubs["@/app/dashboard/integrations/chatgpt-card"] = load("../src/app/dashboard/integrations/chatgpt-card.tsx");
  stubs["@/app/dashboard/integrations/claude-card"] = {};
  stubs["@/app/dashboard/integrations/ai-key-card"] = {};
  stubs["@/components/connect-plan"] = load("../src/components/connect-plan.tsx");
  stubs["./ask-answer"] = { Answer: noop };
  // The panel is a file of its own that imports the sheet's helpers back.
  let panel: object | null = null;
  stubs["@/lib/lazy-part"] = { lazyPart: () => ({ warm: noop, usePart: () => ({ part: panel, failed: false }) }) };
  const { AskCanon } = stubs["./ask-canon"] = load("../src/components/shell/ask-canon.tsx");
  panel = load("../src/components/shell/ask-canon-panel.tsx");
  renderToStaticMarkup(createElement(AskCanon));
  effects.forEach((effect) => effect());
  assert.equal(starts, 0);
  assert.ok(connect);
  connect();
  assert.equal(starts, 1);

  connected = true;
  effects.length = 0;
  renderToStaticMarkup(createElement(AskCanon));
  const cleanups = effects.map(effect => effect());
  const { openAskCanon, openRecordBrief } = stubs["@/lib/open-ask-canon"] as typeof import("../src/lib/open-ask-canon.ts");
  openAskCanon(viewer, { question: "Archive this deal" });
  const other = moduleViewer();
  openRecordBrief(other.session, { object: "deal", id: "other", title: "Private" });
  const { askThreadsFor } = stubs["@/lib/ask-canon-threads"] as typeof import("../src/lib/ask-canon-threads.ts");
  const askThreads = askThreadsFor(viewer);
  const state = askThreads.get();
  assert.equal(state.open, true);
  assert.equal(state.threads.length, 1);
  const active = state.threads.find(thread => thread.id === state.activeId)!;
  assert.equal(active.mode, "read");
  assert.equal(active.draft, "Archive this deal");
  assert.equal(active.turns.length, 0);
  assert.equal(submitted, 0);
  askThreads.setDraft(active.id, "Keep this deal");
  assert.equal(askThreads.get().threads[0].draft, "Keep this deal");
  lifetime.abort();
  assert.equal(askThreads.get().threads.length, 0);
  const replacement = askThreadsFor({ isActive: () => true });
  replacement.scope({ orgId: "org", scope: "viewer" });
  askThreads.create({ draft: active.draft, focus: active.focus });
  assert.deepEqual([askThreads.get().threads.length, replacement.get().threads.length], [0, 0]);
  started.resolve({ userCode: "TEST" });
  await Promise.all(pending);
  assert.equal(copies, 0);
  for (const cleanup of cleanups) cleanup?.();
  assert.equal(askThreads.get().session, null);
  assert.equal(askThreads.get().threads.length, 0);
});
