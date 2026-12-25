import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { timezoneOptions } from "../src/lib/timezones.ts";
import ts from "typescript";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../src/app/dashboard/settings/workspace-form.tsx", import.meta.url), "utf8");

function workspace(role = "admin", timezone = "US/Pacific") {
  const org = { name: "Demo", defaultCurrency: "USD", timezone, currentUserRole: role };
  let picker: any;
  let form: any;
  let stateIndex = 0;
  const states: any[] = [];
  const writes: unknown[] = [];
  const stubs: Record<string, unknown> = {
    react: { ...React, useEffect: () => {}, useState: (initial: unknown) => {
      const index = stateIndex++;
      if (!(index in states)) states[index] = index === 0 ? { ...org, currentUserRole: undefined, industry: "", fiscalYearStartMonth: 1, currencyDecimals: 2, syncSchedule: "daily", hierarchySource: "hubspot" } : initial;
      return [states[index], (next: any) => { states[index] = typeof next === "function" ? next(states[index]) : next; }];
    } },
    "convex/react": { useQuery: (ref: string) => ref === "org" ? { organization: org } : {}, useMutation: () => async (draft: unknown) => { writes.push(draft); } },
    "../../../../convex/_generated/api": { api: { organizations: {}, shell: { organizationContext: "org" }, integrations: {} } },
    "@/lib/currencies": { currencyOptions: () => [] },
    "@/lib/timezones": { timezoneOptions },
    "@/lib/toast": { toast: { success() {}, error() {} } },
    "@/components/dashboard": { LoadingRows: () => null, StatusBadge: () => null },
    "@/lib/utils": { cn: (...values: unknown[]) => values.filter(Boolean).join(" ") },
    "@/components/ui/select": { SelectField: () => React.createElement("button", { type: "button" }) },
    "@/components/ui/searchable-select": {
      SearchableSelectField: (props: any) => { picker = props; return React.createElement("button", { type: "button", role: "combobox", disabled: props.disabled }, props.options.find((o: any) => o.value === props.value)?.label); },
    },
    "./fiscal-labels": { fiscalYearLabel: () => "FY26", fiscalQuarterLabel: () => "Q1" },
    "../../../../modules/kernel/text": { currencyCode: (code: string) => code, moneyDecimals: () => 2, formatMoney: () => "$1,234,567.89" },
  };
  const { outputText } = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } });
  const exports: any = {};
  runInNewContext(outputText, { exports, require: (id: string) => Object.hasOwn(stubs, id) ? stubs[id] : require(id) });
  function render() {
    stateIndex = 0;
    function Harness() {
      const tree = exports.WorkspaceForm();
      form = tree.props.children;
      return tree;
    }
    return renderToStaticMarkup(React.createElement(Harness));
  }
  return { render, picker: () => picker, writes, save: () => form.props.onSubmit({ preventDefault() {} }) };
}

test("workspace labels its timezone search and shows the saved zone", () => {
  const page = workspace();
  const html = page.render();
  assert.match(html, /<label[^>]*>Timezone<button[^>]*role="combobox"[^>]*>US \/ Pacific<\/button><\/label>/);
  assert.equal(page.picker().searchLabel, "Search timezones");
});

test("timezone selection preserves IANA values, saves the draft, and honors read-only access", async () => {
  const page = workspace();
  page.render();
  assert.equal(page.picker().options.find((o: any) => o.value === "America/New_York")?.label, "America / New York");
  assert.ok(page.picker().options.find((o: any) => o.value === "America/Los_Angeles")?.keywords.includes("PDT"));
  page.picker().onValueChange("America/New_York");
  page.render();
  await page.save();
  assert.deepEqual({ ...(page.writes[0] as object) }, { timezone: "America/New_York" }, "only what was edited is saved");
  const reader = workspace("member");
  const html = reader.render();
  assert.equal(reader.picker().disabled, true);
  assert.match(html, /<button[^>]*role="combobox"[^>]*disabled=""/);
});
