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
    "@/lib/use-click-plan": { useClickPlan: () => ({ chatgpt: { status: "signed-out" }, loading: false, useClaude: false }) },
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

  stubs["@/components/approval-review"] = load("../src/components/approval-review.tsx");
  stubs["@/lib/background-activity"] = { formatRelativeTime: () => "" };
  stubs["../../convex/lib/ask/askLoop.ts"] = require("../convex/lib/ask/askLoop.ts");
  stubs["@/lib/ask-canon-threads"] = load("../src/lib/ask-canon-threads.ts");
  stubs["@/lib/open-ask-canon"] = load("../src/lib/open-ask-canon.ts");
  stubs["@/components/shell/use-viewer-task"] = load("../src/components/shell/use-viewer-task.ts");
  stubs["@/app/dashboard/integrations/chatgpt-card"] = load("../src/app/dashboard/integrations/chatgpt-card.tsx");
  const { AskCanon } = load("../src/components/shell/ask-canon.tsx");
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

test("Home distinguishes same-name deals without querying or exposing a restricted company", () => {
  const companies = { buyerA: "Birch Dune", buyerB: "Talewood" };
  const rows = Object.keys(companies).map(companyId => ({
    id: `deal-${companyId}-123456`, title: "Expansion", status: "active", values: { companyId, isClosed: false, amount: 12345, currency: "JPY" },
  }));
  const account = { read: true, visibility: "all", fields: {} };
  const viewer = { scope: "viewer", objects: { account, deal: { read: true, fields: {} } } };
  const description = { readable: true, pluralLabel: "Deals", fields: ["companyId", "isClosed", "closeDate", "amount", "currency"].map(apiName => ({ apiName })) };
  const plan = { status: "connected" };
  const api = { chatgptAuth: { status: "plan" }, objects: { describe: "describe" }, permissions: { mine: "mine" } };
  const stubs: Record<string, unknown> = {
    "convex/react": { useQuery: (query: string) => query === "mine" ? viewer : query === "plan" ? plan : description },
    "next/link": { default: "a" },
    "@/components/tasks/use-local-day": { useLocalDay: () => "2026-01-01" },
    "@/components/dashboard": {},
    "@/components/integration-gate": { IntegrationGate: ({ children }: { children: ReactNode }) => children },
    "@/components/records/use-object-list": { useObjectList: () => ({ rows }) },
    "@/components/records/record-target": require("../src/components/records/record-target.ts"),
    "@/components/records/lookup-field": { useLookupTitles: (fields: unknown[]) => {
      assert.equal(fields.length, account.read ? 1 : 0);
      return companies;
    } },
    "@/lib/open-ask-canon": {},
    "@/components/shell/viewer-session": moduleViewer(),
    "@/lib/deal-money": require("../src/lib/deal-money.ts"),
  };
  const { outputText } = ts.transpileModule(readFileSync(new URL("../src/app/dashboard/home/pipeline.tsx", import.meta.url), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports: Record<string, ComponentType<{ href: string }>> = {};
  runInNewContext(outputText, { exports, require: (id: string) => id.endsWith("/_generated/api") ? { api } : stubs[id] ?? require(id) });
  const render = () => renderToStaticMarkup(createElement(exports.Pipeline, { href: "/dashboard/deals" }));
  const full = render();
  assert.match(full, /JPY\s123\.45/);
  rows[0].values.amount = -9000000000000001;
  assert.match(render(), /-JPY\s90,000,000,000,000\.01/);
  description.fields = description.fields.filter(f => f.apiName !== "currency");
  assert.doesNotMatch(render(), /JPY|90,000,000/);
  for (const buyer of Object.values(companies)) assert.ok(full.includes(`aria-label="Brief me on ${buyer} · Expansion"`));
  plan.status = "disconnected";
  assert.doesNotMatch(render(), /Brief me/);
  plan.status = "connected";
  account.read = false;
  const restricted = render();
  assert.doesNotMatch(restricted, /Birch Dune|Talewood/);
  assert.equal(new Set(restricted.match(/aria-label="Brief me on [^"]+"/g)).size, 2);
});
