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
  const effects: Array<() => void> = [];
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
      useQuery: (ref: string) => ref === "status" ? { status: connected ? "connected" : "signed-out" } : null,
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
  const api = { chatgptAuth: { status: "status" }, chatgptAuthActions: { start: "start" }, askCanon: {}, users: {}, mcpApprovals: { decide: "decide" } };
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
  effects.forEach(effect => effect());
  listeners.get("fsgtm:open-ask-canon")!({ detail: { question: "Archive this deal" } });
  const { askThreads } = stubs["@/lib/ask-canon-threads"] as typeof import("../src/lib/ask-canon-threads.ts");
  const state = askThreads.get();
  assert.equal(state.open, true);
  const active = state.threads.find(thread => thread.id === state.activeId)!;
  assert.equal(active.draft, "Archive this deal");
  assert.equal(active.turns.length, 0);
  assert.equal(submitted, 0);
  askThreads.setDraft(active.id, "Keep this deal");
  assert.equal(askThreads.get().threads[0].draft, "Keep this deal");
});
