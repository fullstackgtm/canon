import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, isValidElement, type ReactNode, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { emptySpec } from "../convex/lib/icps.ts";
import { resolveFillPrefill } from "../src/lib/fill-prefill.ts";

const require = createRequire(import.meta.url);
const selected = { key: "icps:chosen", name: "Chosen", active: true, isDefault: false, updatedAt: 2, spec: {
  ...emptySpec(), market: { industries: ["retail"], countries: ["ca"], employeeBands: ["51-200"] },
  persona: { ...emptySpec().persona, titles: ["Operations"], countries: ["us"] },
  exclude: { industries: ["banking"], countries: ["gb"], titles: ["Consultant"] },
} };
const defaultIcp = { ...selected, key: "icps:default", name: "Default", isDefault: true, spec: emptySpec() };
const context = { canRun: true, canChoose: true, configured: true, mayTurnOn: false, icps: [defaultIcp, selected], start: { icpId: defaultIcp.key, spec: defaultIcp.spec } };
const source = { icps: [defaultIcp, selected] };
const transpiled = ts.transpileModule(readFileSync(new URL("../src/components/crm/add-records-dialog.tsx", import.meta.url), "utf8"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
}).outputText;

function render(icpId?: string, results: { source?: unknown; context?: unknown } = { source, context }, open = true) {
  let formKey: string | null = null;
  // The screen the dialog opened on, with what it was given.
  let shown: { screen: "box" | "search" | "key"; start?: unknown } | null = null;
  const stubs: Record<string, unknown> = {
    "convex/react": { useQueries: () => results },
    "../../../convex/_generated/api": { api: { addRecords: {}, icpsInterface: {} } },
    "@/lib/fill-prefill": { resolveFillPrefill },
    "@/components/records/object-labels": { useObjectLabels: () => () => ({ pluralLabel: "Accounts" }) },
    "@/components/records/csv-import": { CsvImportDialog: () => null },
    "@/components/crm/add-records/shell": {
      Head: ({ title }: { title: string }) => title, pad: "",
      ScreenDialog: ({ children }: { children: ReactNode }) => {
        for (const child of [children].flat()) if (isValidElement(child) && child.key !== null) formKey = child.key;
        return children;
      },
    },
    "@/components/crm/add-records/box": { AddBox: () => { shown = { screen: "box" }; return null; } },
    "@/components/crm/turn-on-search": { TurnOnSearch: () => { shown = { screen: "key" }; return null; } },
    "@/components/crm/add-records/market": { MarketView: ({ start }: { start: unknown }) => { shown = { screen: "search", start }; return null; } },
  };
  const exports: { AddRecordsDialog?: ComponentType<{ open: boolean; icpId?: string; onOpenChange: () => void }> } = {};
  runInNewContext(transpiled, { exports, Error, require: (id: string) => {
    if (Object.hasOwn(stubs, id)) return stubs[id];
    assert.ok(["react", "react/jsx-runtime", "lucide-react"].includes(id), id);
    return require(id);
  } });
  const html = renderToStaticMarkup(createElement(exports.AddRecordsDialog!, { open, icpId, onOpenChange: () => {} }));
  return { html, shown: shown as { screen: "box" | "search" | "key"; start?: unknown } | null, formKey };
}

test("Add records opens an ICP link on exactly that ICP's search, and otherwise on the box", () => {
  assert.deepEqual(render(selected.key).shown, { screen: "search", start: selected.spec });
  assert.deepEqual(render().shown, { screen: "box" });
  assert.deepEqual(render(selected.key, { source, context: { ...context, configured: false, mayTurnOn: true } }).shown, { screen: "key" });
});

test("Add records waits for, or refuses, an ICP link without mounting a screen", () => {
  const waiting = render(selected.key, { context });
  assert.match(waiting.html, /role="status"/);
  assert.equal(waiting.shown, null);
  for (const [key, current, ctx] of [
    ["", source, context], ["missing", source, context],
    [selected.key, { icps: [{ ...selected, active: false }] }, context],
    [selected.key, new Error("provider unavailable"), context],
    [selected.key, source, new Error("context unavailable")],
    [selected.key, source, null],
    [selected.key, source, { ...context, configured: false }],
  ] as const) {
    const result = render(key, { source: current, context: ctx });
    assert.match(result.html, /role="alert"/);
    assert.equal(result.shown, null);
  }
});

test("a changed link or ICP replaces the screen, and closing unmounts it", () => {
  const before = render(selected.key);
  assert.notEqual(render(defaultIcp.key).formKey, before.formKey);
  const changed = { ...selected, updatedAt: 3, spec: defaultIcp.spec };
  const after = render(selected.key, { source: { icps: [defaultIcp, changed] }, context });
  assert.notEqual(after.formKey, before.formKey);
  assert.deepEqual(after.shown?.start, changed.spec);
  assert.equal(render(selected.key, { source, context }, false).shown, null);
});
