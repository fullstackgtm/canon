import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);

test("Ask Canon waits for a click to connect and opens palette questions as editable drafts", () => {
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
  const stubs: Record<string, unknown> = {
    react: { ...require("react"), useEffect: (effect: () => void) => effects.push(effect) },
    "react/jsx-runtime": { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) },
    "next/navigation": { usePathname: () => "/dashboard/accounts" },
    "convex/react": {
      useAction: (ref: string) => ref === "start" ? async () => { starts++; return { userCode: "TEST" }; } : noop,
      useMutation: () => noop,
      useQuery: (ref: string) => ref === "status" ? { status: connected ? "connected" : "signed-out" } : ref === "view" ? { orgId: "org", scope: "viewer", preview: null } : null,
    },
    "@/lib/utils": { cn: require("clsx").clsx },
    "@/lib/use-click-plan": { useClickPlan: () => ({ chatgpt: { status: "signed-out" }, loading: false, useClaude: false }) },
    "@/lib/toast": {},
    "@/lib/clipboard": { copyText: noop },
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
      window: { addEventListener: listeners.set.bind(listeners), removeEventListener: noop, setTimeout: noop },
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
  listeners.get("fsgtm:open-ask-canon")!({ detail: { question: "Archive this deal" } });
  const { askThreads } = stubs["@/lib/ask-canon-threads"] as typeof import("../src/lib/ask-canon-threads.ts");
  const state = askThreads.get();
  assert.equal(state.open, true);
  const active = state.threads.find(thread => thread.id === state.activeId)!;
  assert.equal(active.mode, "read");
  assert.equal(active.draft, "Archive this deal");
  assert.equal(active.turns.length, 0);
  assert.equal(submitted, 0);
  askThreads.setDraft(active.id, "Keep this deal");
  assert.equal(askThreads.get().threads[0].draft, "Keep this deal");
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
  const api = { objects: { describe: "describe" }, permissions: { mine: "mine" } };
  const stubs: Record<string, unknown> = {
    "convex/react": { useQuery: (query: string) => query === "mine" ? viewer : description },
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
  account.read = false;
  const restricted = render();
  assert.doesNotMatch(restricted, /Birch Dune|Talewood/);
  assert.equal(new Set(restricted.match(/aria-label="Brief me on [^"]+"/g)).size, 2);
});
