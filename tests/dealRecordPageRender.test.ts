import { recordSummary, tabs } from "./helpers/layout-tabs.ts";
import assert from "node:assert/strict";
import { recordViewer } from "./helpers/record-viewer.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createContext, createElement, Fragment, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as recipes from "../recipes/index.ts";
import * as theme from "../recipes/theme.ts";
import * as nav from "../src/components/shell/nav.ts";
import { pageKind } from "../recipes/blocks.ts";
import * as recordTarget from "../src/components/records/record-target.ts";

const require = createRequire(import.meta.url);
const empty = () => null;
const transpile = (path: string) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
}).outputText;
const outputText = transpile("../src/components/records/record-page.tsx");
const recordParts = transpile("../src/components/records/record-parts.tsx");
const pageSections: { PageSections?: ComponentType<Record<string, unknown>> } = {};
// Customize mode is off: no shape context, and the page is the recipe's own sections.
const NO_SHAPE = { LayoutTreeContext: createContext(undefined), useShape: () => null, ShapeSection: ({ children }: { children: ReactNode }) => children,
  useShapeMode: ({ base }: { base: recipes.PageSpec }) => ({ page: base, provider: (children: ReactNode) => children }) };
runInNewContext(transpile("../src/components/records/page-sections.tsx"), { exports: pageSections, require: (id: string) => (id === "@/components/ui/tabs" ? tabs :
  id === "./record-summary" ? recordSummary :
  id === "@/components/shell/nav" ? nav :
  id === "../../../recipes/theme" ? theme :
  id === "../../../recipes" ? recipes :
  id === "./shape/shape-mode" ? NO_SHAPE : require(id)) });
const NO_PLAY = Object.fromEntries(recipes.PLAY_COMPONENTS.map((c) => [c, empty]));

function render(object: string, status = "active", inDialog = false, recipe: recipes.RecipeId = recipes.POINTS["deal.page"].defaults.unset) {
  const dealPage = { id: recipe, hasPlays: recipes.RECIPES[recipe].data !== null, sections: recipes.RECIPES[recipe].dealPage, oldFrame: false };
  const stubs: Record<string, unknown> = {
    "next/link": { default: ({ children }: { children: ReactNode }) => children },
    "next/navigation": {},
    "convex/react": {
      useAction: () => empty, useMutation: () => empty,
      usePaginatedQuery: () => ({ results: [], status: "Exhausted" }),
      useQuery: (q: string) => q === "describe" ? { label: object, fields: [], readOnlyFields: [] }
        : q === "get" ? { object, title: "Example record", complete: true, lifecycle: { status }, values: {}, version: 1 }
        : q === "dealPage" ? dealPage : [],
    },
    "../../../convex/_generated/api": { api: { objects: { describe: "describe", get: "get" }, recipeViews: { dealPage: "dealPage" }, workspaceRecipes: {}, users: {}, automations: {}, fieldClaims: {}, crmDisagreements: {}, pipelines: { list: "pipelines:list" } } },
    "../../../recipes": recipes,
    "../../../recipes/blocks": { pageKind },
    "./record-summary": recordSummary,
    "./record-blocks": { RecordBlocks: ({ children }: { children: (renderers: object) => ReactNode }) => children({}) },
    "./dropdown-menu": {},
    "@/components/dashboard": {}, "@/components/ui/dialog": {}, "@/lib/viewer-toast": {},
    "@/components/shell/viewer-session": recordViewer(), "./list-operations": {},
    "@/lib/utils": { cn: (...v: unknown[]) => v.filter(Boolean).join(" ") },
    "./fields": {}, "@/components/research/ai-cell": {},
    "@/components/crm/signals-ui": { DealFollowUp: () => createElement("section", null, "Follow up sentinel"), DealTimeline: empty, LeadTimeline: empty },
    "@/components/crm/deal-gaps": { DealGaps: empty },
    // The play draws the record's sections where the page puts them, here a deal building the case.
    "@/components/crm/deal-play": { NO_PLAY, DealPlay: ({ page, record }: { page: recipes.PageSpec; record: Record<string, (section: unknown, inner: object) => ReactNode> }) =>
      createElement(Fragment, null, record.header(page.find((s) => s.component === "header"), { loading: true }), createElement("section", null, "Deal play sentinel"), createElement(pageSections.PageSections!, { object: "deal", page, stage: "case", renderers: { ...NO_PLAY, ...record } })) },
    "./data-section": { dataRenderers: () => ({ table: () => null, list: () => null, metric: () => null, chart: () => null }) },
    "./page-sections": pageSections,
    "./shape/shape-mode": NO_SHAPE,
    "@/components/customize/customize-mode": { useCustomizeEngaged: () => false },
    "./convert-lead": { ConvertLeadDialog: empty },
    "./deal-products": { DealProducts: empty },
    "./deal-pipeline-rail": { DealPipelineRail: empty },
    "./deal-stage-path": { dealStagePath: () => ({ pipelineName: undefined, steps: [] }) },
    "./list-view": {},
    "./record-target": recordTarget,
    "./lookup-field": { useLookupTitles: empty },
    "./record-edits": { useEditedRow: (_o: string, _id: string, row: unknown) => ({ shown: row }) },
    "./money": { useWorkspaceMoney: () => ({ currency: "USD", decimals: 2 }) },
    "./record-opening": {},
    "./related-lists": { DealRelations: () => createElement("section", null, "Committee sentinel") },
    "./register-page": {},
    "../modules/module-panels": { ModulePanels: empty },
    "./record-boundary": { RecordBoundary: ({ children }: { children: ReactNode }) => children },
    "./record-context": { RecordLink: ({ children }: { children: ReactNode }) => children },
    "./crm-note": { CrmFieldNote: empty, CRM_NAME: {} },
    "./run-rule": { RunRule: empty },
    "../../../convex/lib/canon/personHold": { groupOf: (_o: string, f: string) => f },
  };
  const load = (text: string) => {
    const exports: Record<string, unknown> = {};
    runInNewContext(text, { exports, require: (id: string) => {
      if (Object.hasOwn(stubs, id)) return stubs[id];
      assert.ok(["react", "react/jsx-runtime", "lucide-react"].includes(id), id);
      return require(id);
    } });
    return exports;
  };
  stubs["./record-parts"] = load(recordParts);
  stubs["@/components/ui/record-action-control"] = load(transpile("../src/components/ui/record-action-control.tsx"));
  const exports = load(outputText) as { RecordPage?: ComponentType<Record<string, unknown>> };
  return renderToStaticMarkup(createElement(exports.RecordPage!, { object, id: "record", ...(inDialog ? { inDialog: { onSaved: empty } } : {}) }));
}

test("only full active deals collapse record fields, history and committee below the play; the base recipe shows them open with no play", () => {
  const html = render("deal");
  assert.match(html, /Deal play sentinel[\s\S]*<details><summary[\s\S]*History[\s\S]*Committee sentinel[\s\S]*<\/details>/);
  assert.doesNotMatch(html, /<details[^>]*open/);
  // Only the loaded play's header holds the follow-up form, so the play loading can't replace one being saved.
  assert.match(html, /^(?:(?!Follow up sentinel)[\s\S])*Deal play sentinel(?:(?!Follow up sentinel)[\s\S])*Follow up sentinel(?:(?!Follow up sentinel)[\s\S])*$/);
  for (const other of [render("deal", "deleted"), render("deal", "merged"), render("deal", "active", true), render("lead")]) {
    assert.doesNotMatch(other, /<details/);
    assert.match(other, /History/);
  }
  const base = render("deal", "active", false, "canon-base");
  assert.doesNotMatch(base, /Deal play sentinel|<details/);
  assert.match(base, /History[\s\S]*Committee sentinel/);
});
