import assert from "node:assert/strict";
import { recordViewer } from "./helpers/record-viewer.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { anyApi, getFunctionName } from "convex/server";
import ts from "typescript";
import { accessOf } from "../convex/lib/access.ts";
import { describeObject } from "../convex/lib/objects/describe.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import * as peopleList from "../src/lib/people-list.ts";
import { listColumns, registerListDef } from "../convex/lib/objects/listSpec.ts";
import type { ViewFilter } from "../modules/kernel/reportValidators.ts";
import { formatMoney } from "../modules/kernel/text.ts";

const require = createRequire(import.meta.url);
const empty = () => null;
let search = new URLSearchParams();
let hiddenObject = "";
let openMenus = false;
let showRelatedRows = false;
let requestedRelations: unknown;
const person = { id: "p1", object: "contact", title: "Ada", version: 1, status: "active", createdAt: 0, updatedAt: 0, deletedAt: null, values: {} };
const stubs: Record<string, unknown> = {
  react: { ...React, useState: (initial: unknown) => {
    const [state, setState] = React.useState(openMenus && initial === false ? true : initial);
    return [showRelatedRows && state && typeof state === "object" && "columns" in state ? { ...state, columns: ["company.employees", "deal.amount", "company.updatedAt", "deal.createdAt", "deal.updatedAt"] } : state, setState];
  } },
  "next/link": { default: empty },
  "next/navigation": { useSearchParams: () => search },
  "../../../convex/_generated/api": { api: anyApi },
  "convex/react": {
    useAction: () => empty,
    useMutation: () => empty,
    useQuery: (ref: Parameters<typeof getFunctionName>[0], args: { object?: keyof typeof STANDARD_OBJECTS; includeMethods?: boolean } | "skip") => {
      if (args === "skip") return undefined;
      switch (getFunctionName(ref)) {
        case "objects:describe": {
          const object = args.object!;
          const rules = hiddenObject ? [{ object: hiddenObject, read: false }] : [];
          return describeObject({ object, def: resolveObjectDef(STANDARD_OBJECTS[object]), access: accessOf({ role: "rep", userId: "u", rules }), member: { role: "rep" }, agent: null, dealsWrite: false, icpOptions: [], aiSlugs: new Set(), ...(args.includeMethods === undefined ? {} : { includeMethods: args.includeMethods }) });
        }
        case "savedViews:list": return [];
        case "users:list": case "modules:contributions": return [];
        default: return undefined;
      }
    },
  },
  "@/lib/people-list": peopleList,
  "@/lib/url-state": { useUrlState: (defaults: Record<string, string>) => [{ ...defaults, ...Object.fromEntries(search) }, empty] },
  "@/components/shell/viewer-session": recordViewer(),
  "@/lib/viewer-toast": {}, "./list-operations": {}, "./remembered-saves": {},
  "@/lib/utils": { cn: (...values: unknown[]) => values.filter(Boolean).join(" "), getErrorMessage: String },
  "@/components/dashboard": { ViewFrame: ({ controls, children }: { controls: ReactNode; children: ReactNode }) => createElement("main", null, controls, children), EmptyState: empty, LoadingRows: empty, ReadFailure: empty, SelectionBar: empty },
  "@/components/ui/dialog": { Dialog: empty, DialogContent: empty, DialogDescription: empty, DialogFooter: empty, DialogHeader: empty, DialogTitle: empty },
  "@/components/ui/select": { SelectField: ({ options, value, "aria-label": label }: { options: { value: string; label: string; group?: string }[]; value: string; "aria-label": string }) =>
    createElement("div", { "aria-label": label, "data-value": value }, options.map((o) =>
      createElement("span", { key: o.value, "data-group": o.group, "data-value": o.value }, o.label))) },
  "@/components/research/ai-cell": { useContactAiFields: () => [], useContactAnswers: () => ({}), AiCell: empty },
  "./fields": { isEditable: () => false, formatValue: (_field: unknown, value: unknown) => value == null ? "" : String(value) },
  "./board-view": { BoardView: empty },
  "./calendar-view": { CalendarView: empty },
  "./board-move": {},
  "./grouped-list": { GroupedRows: empty },
  "./audience-actions": { ContactAudienceActions: empty },
  "./csv-import-button": { CsvImport: empty },
  "./custom-csv-import": { CustomCsvImport: empty },
  "./list-export": { ExportView: empty },
  "./list-links": {},
  "./use-object-list": { useObjectList: (query: { related?: unknown } | null) => {
    requestedRelations = query?.related;
    return { rows: showRelatedRows ? [{ ...person, related: {
      company: [{ ...person, updatedAt: 1700000000000, values: { employees: 500 } }],
      deal: [{ ...person, createdAt: 1710000000000, updatedAt: 1720000000000, values: { amount: 100, currency: "USD" } }, { ...person, createdAt: 1730000000000, updatedAt: 1740000000000, values: { amount: 200, currency: "CAD" } }],
    } }] : [], total: showRelatedRows ? 1 : 0 };
  } },
  "./deal-create": { DealCreateDialog: empty },
  "./lookup-field": { useLookupTitles: () => ({}) },
  "./record-context": { useRecordInspection: () => ({}), useRecordsSaved: empty, RecordQuickView: empty, RecordLink: ({ children }: { children: ReactNode }) => createElement("a", null, children) },
  "./record-target": { recordHref: () => "/" },
  "./convert-lead": { ConvertLeadDialog: empty },
  "./merge-dialog": { MergeDialog: empty },
};
function loadComponent(name: string, extension = "tsx") {
  const source = readFileSync(new URL(`../src/components/records/${name}.${extension}`, import.meta.url), "utf8");
  const exports: Record<string, (...args: never[]) => ReactNode> = {};
  runInNewContext(ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports,
    require: (id: string) => {
      if (Object.hasOwn(stubs, id)) return stubs[id];
      if (id.startsWith("../../../convex/lib/") || id === "../../../modules/kernel/reportLanguage" || id === "../../../modules/kernel/text") return require(`../${id.slice(9)}.ts`);
      assert.ok(["react", "react/jsx-runtime", "lucide-react"].includes(id), `Unexpected dependency: ${id}`);
      return require(id);
    },
  });
  return exports;
}
stubs["./money"] = loadComponent("money", "ts");
const filterBar = loadComponent("filter-bar");
stubs["./filter-bar"] = {
  ...filterBar,
  FilterBar: (props: Parameters<typeof import("../src/components/records/filter-bar").FilterBar>[0]) =>
    createElement(filterBar.FilterBar as typeof import("../src/components/records/filter-bar").FilterBar, { ...props, filters: [
      { field: "recordTitle", op: "contains", value: "Person" },
      { field: "company.employees", op: "gte", value: 50 },
      { field: "deal.stage", op: "eq", value: "negotiation" },
      { field: "deal.amount", op: "gte", value: 1_000_000 },
    ] }),
};
const { ObjectListView } = loadComponent("list-view") as { ObjectListView: (props: { object: string }) => ReactNode };

test("filter controls build OR alternatives, preserve groups on edits, and allow required conditions", () => {
  const renderReact = stubs.react;
  stubs.react = { ...React, useState: () => [0, () => {}] };
  const { FilterBar } = loadComponent("filter-bar") as { FilterBar: typeof import("../src/components/records/filter-bar").FilterBar };
  stubs.react = renderReact;
  const def = registerListDef("contact", resolveObjectDef(STANDARD_OBJECTS.contact));
  let filters: ViewFilter[] = [{ field: "recordTitle", op: "contains", value: "Alpha" }];
  const elements = (node: ReactNode): ReactElement<Record<string, unknown>>[] => {
    if (Array.isArray(node)) return node.flatMap(elements);
    if (!isValidElement<Record<string, unknown>>(node)) return [];
    return [node, ...elements(node.props.children as ReactNode)];
  };
  const props: Omit<Parameters<typeof FilterBar>[0], "filters"> = {
    columns: listColumns(def),
    fields: [],
    fieldGroups: new Map(),
    team: [],
    dayColumns: new Set(),
    canAdd: true,
    resetKey: 0,
    allowLogic: true,
    onChange: (next) => { filters = next; },
  };
  const draw = () => elements(FilterBar({ ...props, filters }));
  const click = (text: string) => {
    const button = draw().find((e) => e.type === "button" && JSON.stringify(e.props.children).includes(text));
    assert.ok(button, text);
    (button.props.onClick as () => void)();
  };
  click("Add OR group");
  assert.deepEqual(Array.from(filters, (f) => f.orGroup), [1, 2]);
  const operator = draw().find((e) => e.props["aria-label"] === "Filter operator")!;
  (operator.props.onValueChange as (v: string) => void)("startsWith");
  assert.equal(filters[0].orGroup, 1);
  assert.equal(filters[0].value, "Alpha");
  click("Add AND condition to group 2");
  assert.deepEqual(Array.from(filters, (f) => f.orGroup), [1, 2, 2]);
  const select = (label: string, value: string) => {
    const control = draw().find((e) => e.props["aria-label"] === label);
    assert.ok(control, label);
    (control.props.onValueChange as (v: string) => void)(value);
  };
  select("Group 2 logic", "and");
  assert.deepEqual(Array.from(filters, (f) => f.orGroup), [1, -2, -2]);
  click("Add OR group");
  assert.deepEqual(Array.from(filters, (f) => f.orGroup), [1, -2, -2, 3]);
  select("Filter logic group", "required");
  assert.deepEqual(peopleList.parsePeopleFilter(JSON.parse(JSON.stringify(filters.map((f) => ({ ...f, value: "Alpha" })))), def).map((f) => f.orGroup), [undefined, -2, -2, 3]);
  select("Group 2 logic", "or");
  assert.deepEqual(Array.from(filters, (f) => f.orGroup), [undefined, 2, 2, 3]);
  select("Group 2 logic", "any");
  click("Add OR condition to group 2");
  assert.deepEqual(Array.from(filters, (f) => f.anyGroup), [undefined, 2, 2, undefined, 2]);
  const linked = peopleList.parsePeopleFilter(JSON.parse(JSON.stringify(filters.map((f) => ({ ...f, value: "Alpha" })))), def);
  assert.deepEqual(linked.map((f) => f.anyGroup), [undefined, 2, 2, undefined, 2]);
});

test("the Companies list offers an enabled OR group control after a filter is added", () => {
  search = new URLSearchParams();
  hiddenObject = "";
  const html = renderToStaticMarkup(createElement(ObjectListView, { object: "account" }));
  const addGroup = html.match(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*Add OR group<\/button>/);
  assert.ok(addGroup, "the Companies filter bar should offer an OR group");
  assert.doesNotMatch(addGroup[0], /\bdisabled=/);
});

test("People offers filterable company and opportunity fields as columns, except unreadable relations", () => {
  openMenus = true;
  search = new URLSearchParams();
  try {
    for (const hidden of ["", "account", "deal"]) {
      hiddenObject = hidden;
      const html = renderToStaticMarkup(createElement(ObjectListView, { object: "contact" }));
      assert.equal(/<input type="checkbox"\/>Company › Employees/.test(html), hidden !== "account");
      assert.equal(/<input type="checkbox"\/>Opportunity › Amount/.test(html), hidden !== "deal");
    }
  } finally { openMenus = false; hiddenObject = ""; }
});

test("selected related columns request their rows and render company and multiple opportunity values", () => {
  search = new URLSearchParams();
  showRelatedRows = true;
  try {
    const html = renderToStaticMarkup(createElement(ObjectListView, { object: "contact" }));
    assert.deepEqual(Array.from(requestedRelations as string[]), ["company", "deal"]);
    assert.match(html, />Company › Employees<\/th>/);
    assert.match(html, />500<\/td>/);
    assert.ok(html.includes(`>${formatMoney(100, "USD", 2)}; ${formatMoney(200, "CAD", 2)}</td>`));
    for (const timestamps of [[1700000000000], [1710000000000, 1730000000000], [1720000000000, 1740000000000]]) {
      const expected = timestamps.map((ms) => new Date(ms).toLocaleString()).join("; ");
      assert.ok(html.includes(`>${expected}</td>`), `Related timestamp cell missing: ${expected}`);
    }
  } finally { showRelatedRows = false; }
});

test("the People FilterBar renders related field groups and typed value controls", () => {
  const cases = [
    { object: "contact", query: "", hidden: "", company: true, deal: true },
    { object: "contact", query: "filter=%5B%5D", hidden: "deal", company: true, deal: false },
    { object: "contact", query: "", hidden: "account", company: false, deal: true },
    { object: "account", query: "", hidden: "", company: false, deal: false },
    { object: "contact", query: "audience=aud_1", hidden: "", company: false, deal: false },
  ];
  for (const scenario of cases) {
    search = new URLSearchParams(scenario.query);
    hiddenObject = scenario.hidden;
    const html = renderToStaticMarkup(createElement(ObjectListView, { object: scenario.object }));
    assert.equal(html.includes('data-group="Company" data-value="company.industry"'), scenario.company, JSON.stringify(scenario));
    assert.equal(html.includes('aria-label="company.employees value"'), scenario.company, JSON.stringify(scenario));
    assert.equal(html.includes('data-group="Opportunity" data-value="deal.stage"'), scenario.deal, JSON.stringify(scenario));
    assert.equal(html.includes('data-value="negotiation">Negotiation'), scenario.deal, JSON.stringify(scenario));
    assert.equal(html.includes('placeholder="$" value="10000"'), scenario.deal, JSON.stringify(scenario));
  }
});
