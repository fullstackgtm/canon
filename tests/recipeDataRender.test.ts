import assert from "node:assert/strict";
import { recordViewer } from "./helpers/record-viewer.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { dealMoney } from "../convex/lib/pipelines.ts";
import { formatMoney } from "../modules/kernel/text.ts";
import { present } from "../src/components/reports/present.ts";
import { validateDataQuery } from "../recipes/data.ts";
const require = createRequire(import.meta.url);
const tag = (name: string) => function Tag({ children, ...props }: { children?: ReactNode }) { return createElement(name, props, children); };
type Exports = { DataResult?: ComponentType<Record<string, unknown>>; formatValue?: unknown };
const load = (path: string, stubs: Record<string, unknown>) => {
  const exports: Exports = {};
  runInNewContext(ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText, { exports, require: (id: string) => id in stubs ? stubs[id] : require(id) });
  return exports;
};
const moneyText = (cents: number, money: { currency: string; decimals: number }) => formatMoney(cents, money.currency, money.decimals);
const fields = load("src/components/records/fields.tsx", {
  "@/components/shell/viewer-session": {}, "./record-context": {}, "@/lib/utils": {}, "@/components/ui/select": {}, "../../../modules/kernel/splits": {}, "@/lib/contact-href": {}, "./lookup-field": {}, "./money": { moneyText }, "../../../convex/lib/objects/cellFormats": {},
});
const stubs: Record<string, unknown> = {
  "./money": { useWorkspaceMoney: () => ({ currency: "EUR", decimals: 2 }) }, "./fields": fields, "../../../convex/lib/pipelines": { dealMoney },
  "@/components/shell/viewer-session": recordViewer(), "./list-operations": {},
  "@/lib/utils": { cn: (...classes: unknown[]) => classes.filter(Boolean).join(" ") },
  "../../../convex/lib/objects/views": {}, "./data-write-section": {}, "convex/react": {}, "../../../convex/_generated/api": {}, "../../../recipes/dataQuery": {}, "../../../recipes/relationData": {}, "../../../convex/lib/objects/registry": {},
  "@/components/ui/table": Object.fromEntries(Object.entries({ Table: "table", TableHeader: "thead", TableHead: "th", TableBody: "tbody", TableRow: "tr", TableCell: "td" }).map(([k, v]) => [k, tag(v)])),
  "./record-context": { RecordLink: ({ id, children }: { id: string; children: ReactNode }) => createElement("a", { href: `/record/${id}` }, children), RecordQuickView: () => null },
  "../reports/report-chart": {}, "../reports/present": { present },
};
const exports = load("src/components/records/data-section.tsx", stubs);
test("table and metric render viewer results, including empty values and zero counts", () => {
  const q = validateDataQuery("table", { object: "deal", columns: ["recordTitle", "amount"] }, "account");
  const html = renderToStaticMarkup(createElement(exports.DataResult!, { kind: "table", query: { ...q, columns: ["recordTitle", "amount", "seats"] }, answer: { fields: [{ fieldId: "amount", apiName: "amount", label: "Amount", type: "currency" }, { fieldId: "seats", apiName: "seats", label: "Seats", type: "number" }], rows: { rows: [{ id: "deal1", title: "First deal", values: { amount: 12500, currency: " ", seats: 1234.5 } }, { id: "deal2", title: "Second deal", values: { amount: 15000, currency: "GBP" } }] } } }));
  assert.match(html, /<th class="record-label">Amount<\/th>/); assert.match(html, /<td class="record-value">/); assert.match(html, /First deal/); assert.match(html, /href="\/record\/deal1"/); assert.match(html, /overflow-x-auto/);
  // The viewer's locale decides the separators, so run with LC_ALL=de_DE to see 125,00 €.
  for (const text of [formatMoney(12500, "EUR", 2), formatMoney(15000, "GBP", 2), (1234.5).toLocaleString()]) assert.ok(html.includes(`>${text}</td>`), text);
  const metric = validateDataQuery("metric", { object: "deal", aggregate: { fn: "count" } }, "account");
  const number = renderToStaticMarkup(createElement(exports.DataResult!, { kind: "metric", query: metric, answer: { fields: [], aggregate: { groups: [], subtotals: [], total: [0], rows: 0, truncated: false } } }));
  assert.match(number, />0<\/p>/);
});
