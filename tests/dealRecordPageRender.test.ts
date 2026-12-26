import { recordSummary, tabs } from "./helpers/layout-tabs.ts";
import assert from "node:assert/strict";
import { recordViewer } from "./helpers/record-viewer.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { act, createContext, createElement, Fragment, useEffect, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import ts from "typescript";
import * as openedRecord from "../src/components/records/opened-record.ts";
import * as recipes from "../recipes/index.ts";
import * as theme from "../recipes/theme.ts";
import * as nav from "../src/components/shell/nav.ts";
import { recipeModules } from "./support/recipeModules.ts";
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
// The page was not opened from search.
const NO_ENTRY = { useFoundEntry: () => ({ entry: null, words: "" }), FoundField: () => null };
runInNewContext(transpile("../src/components/records/page-sections.tsx"), { exports: pageSections, require: (id: string) => (id === "@/components/ui/tabs" ? tabs :
  id === "./record-summary" ? recordSummary :
  id === "@/components/shell/nav" ? nav :
  id === "../../../recipes/theme" ? theme :
  id in recipeModules ? recipeModules[id] :
  id === "./found-entry" ? NO_ENTRY :
  id === "./shape/shape-mode" ? NO_SHAPE : require(id)) });
const NO_PLAY = Object.fromEntries(recipes.PLAY_COMPONENTS.map((c) => [c, empty]));

function render(...args: Parameters<typeof element>) { return renderToStaticMarkup(element(...args)); }

function element(object: string, status = "active", inDialog = false, recipe: recipes.RecipeId = recipes.POINTS["deal.page"].defaults.unset, reads: { get?: null; dealPage?: undefined } = {}, viewer = recordViewer(), replaced: (load: (text: string) => object, stubs: Record<string, unknown>) => Record<string, unknown> = () => ({})) {
  const dealPage = { id: recipe, hasPlays: recipes.RECIPES[recipe].data !== null, sections: recipes.RECIPES[recipe].dealPage, oldFrame: false };
  const stubs: Record<string, unknown> = {
    "next/link": { default: ({ children }: { children: ReactNode }) => children },
    "next/navigation": {},
    "convex/react": {
      useAction: () => empty, useMutation: () => empty,
      usePaginatedQuery: () => ({ results: [], status: "Exhausted" }),
      useQuery: (q: string) => q in reads ? reads[q as keyof typeof reads] : q === "describe" ? { label: object, fields: [], readOnlyFields: [] }
        : q === "dealPage" ? dealPage : [],
    },
    "../../../convex/_generated/api": { api: { objects: { describe: "describe", get: "get" }, crmDeals: {}, dealPlays: {}, recipeViews: { dealPage: "dealPage" }, workspaceRecipes: {}, users: {}, automations: {}, fieldClaims: {}, crmDisagreements: {}, pipelines: { list: "pipelines:list" } } },
    ...recipeModules,
    "./record-summary": recordSummary,
    "./record-blocks": { RecordBlocks: ({ children }: { children: (renderers: object) => ReactNode }) => children({}) },
    "./dropdown-menu": {},
    "@/components/dashboard": { LoadingCards: empty }, "./opened-record": openedRecord, "@/components/ui/dialog": {}, "@/lib/viewer-toast": {},
    "@/components/shell/viewer-session": viewer, "./list-operations": {},
    "@/lib/utils": { cn: (...v: unknown[]) => v.filter(Boolean).join(" "), getErrorMessage: String },
    "./fields": {}, "@/components/research/ai-cell": {},
    "@/components/crm/signals-ui": { DealFollowUp: () => createElement("section", null, "Follow up sentinel"), DealTimeline: empty, LeadTimeline: empty },
    "@/components/crm/deal-gaps": { DealGaps: empty },
    "@/components/crm/lost-buyers": { LostDealAgain: empty },
    "@/components/crm/deal-in-crm": { DealCrmStatus: empty, isDealField: () => false },
    "@/lib/use-optional-query": { useOptionalQuery: () => null },
    "@/components/crm/enquiries": { RecordEnquiries: empty },
    "@/components/crm/meeting-brief-part": { MeetingPageBrief: empty },
    // The play draws the record's sections where the page puts them, here a deal building the case.
    "@/components/crm/deal-play-frame": { NO_PLAY, playPart: { usePart: empty }, DealPlay: ({ page, record }: { page: recipes.PageSpec; record: Record<string, (section: unknown, inner: object) => ReactNode> }) =>
      createElement(Fragment, null, record.header(page.find((s) => s.component === "header"), { loading: true }), createElement("section", null, "Deal play sentinel"), createElement(pageSections.PageSections!, { object: "deal", page, stage: "case", renderers: { ...NO_PLAY, ...record } })) },
    "./data-section": { dataRenderers: () => ({ table: () => null, list: () => null, metric: () => null, chart: () => null }) },
    "./page-sections": pageSections,
    "./use-record": { useRecord: () => "get" in reads ? reads.get : ({ object, title: "Example record", complete: true, lifecycle: { status }, values: {}, version: 1 }) },
    "../../../convex/lib/meetingWords": { MEETING_WORDS: [] },
    "./found-entry": NO_ENTRY,
    "./shape/shape-mode": NO_SHAPE,
    "@/components/customize/customize-mode": { useCustomizeEngaged: () => false },
    "./convert-lead": { ConvertLeadDialog: empty },
    "./deal-products": { DealProducts: empty },
    "./deal-pipeline-rail": { DealPipelineRail: empty },
    "./deal-stage-path": { dealStagePath: () => ({ pipelineName: undefined, steps: [] }) },
    "./board-move": {},
    "./record-target": recordTarget,
    "./lookup-field": { useLookupTitles: empty },
    "./record-edits": { useEditedRow: (_o: string, _id: string, row: unknown) => ({ shown: row }) },
    "./money": { useWorkspaceMoney: () => ({ currency: "USD", decimals: 2 }) },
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
  stubs["./record-opening"] = load(transpile("../src/components/records/record-opening.tsx"));
  stubs["@/components/ui/record-action-control"] = load(transpile("../src/components/ui/record-action-control.tsx"));
  Object.assign(stubs, replaced(load, stubs));
  const exports = load(outputText) as { RecordPage?: ComponentType<Record<string, unknown>> };
  return createElement(exports.RecordPage!, { object, id: "record", ...(inDialog ? { inDialog: { onSaved: empty } } : {}) });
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

test("a deal's sections are drawn once, whichever of the play's data and code comes last or fails", async (t) => {
  const { window, document } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  t.after(() => { for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) Reflect.deleteProperty(globalThis, key); });
  const { createRoot } = await import("react-dom/client");
  for (const [first, ending] of [["data", "arrives"], ["code", "arrives"], ["data", "fails"]] as const) {
    const code = Promise.withResolvers<unknown>(), data = Promise.withResolvers<unknown>();
    let drawn = 0;
    const Field = () => { useEffect(() => { drawn++; }, []); return createElement("input", { "aria-label": "Next step" }); };
    const page = element("deal", "active", false, undefined, {}, recordViewer(() => data.promise), (load, stubs) => {
      stubs["@/lib/report-error"] = { reportError: empty };
      const lazy = load(transpile("../src/lib/lazy-part.tsx")) as typeof import("../src/lib/lazy-part");
      Object.assign(stubs, { "@/lib/lazy-part": { ...lazy, lazyPart: () => lazy.lazyPart(() => code.promise) }, "@/components/records/page-sections": pageSections });
      return { "@/components/crm/deal-play-frame": load(transpile("../src/components/crm/deal-play-frame.tsx")), "./related-lists": { DealRelations: Field },
        "@/components/crm/deal-gaps": { DealGaps: () => createElement("input", { "aria-label": "Company website" }) } };
    });
    const root = createRoot(document.body);
    // What a person could start now: the header is drawn again with the play, so until then its fields are off.
    const input = () => Array.from(document.querySelectorAll("input")).find((field) => !field.closest("fieldset[disabled]"));
    await act(async () => { root.render(page); });
    assert.match(document.body.textContent!, /Example record[\s\S]*Loading the play/);
    const settle = { data: () => data.resolve({ streamId: "record", stage: "case", people: [], deal: {} }), code: () => ending === "fails" ? code.reject(new Error("gone")) : code.resolve({
      Plane: ({ page, record }: { page: recipes.PageSpec; record: object }) => createElement(pageSections.PageSections!, { object: "deal", page, stage: "case", renderers: { ...NO_PLAY, ...record } }),
    }) };
    await act(async () => { settle[first](); });
    assert.ok(!input(), `${first} first: nothing to type in yet`);
    assert.match(document.body.textContent!, /Example record[\s\S]*Loading the play/);
    await act(async () => { settle[first === "data" ? "code" : "data"](); });
    assert.ok(input());
    assert.ok(!document.querySelector("fieldset"));
    assert.equal(drawn, 1);
    assert.doesNotMatch(document.body.textContent!, /Loading the play/);
    assert.equal(/The play didn't load/.test(document.body.textContent!), ending === "fails");
    await act(async () => { root.unmount(); });
  }
});

test("a refused record stops showing its clicked name, even while its layout loads, and is not named again", async (t) => {
  const { window, document } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  t.after(() => { for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) Reflect.deleteProperty(globalThis, key); });
  const { createRoot } = await import("react-dom/client");
  const viewer = recordViewer();
  const open = async (reads: { get?: null; dealPage?: undefined }) => {
    const root = createRoot(document.body);
    await act(async () => { root.render(element("deal", "active", false, undefined, reads, viewer)); });
    const text = document.body.textContent;
    await act(async () => { root.unmount(); });
    return text;
  };
  const click = () => openedRecord.rememberOpened(viewer.session, "deal", "record", "Clicked name");
  click();
  assert.match(await open({ dealPage: undefined }), /Clicked name/);
  click();
  assert.match(await open({ get: null, dealPage: undefined }), /^This record doesn't exist in this workspace/);
  // Reopened by Forward, then from the row a list that has not caught up still shows.
  assert.doesNotMatch(await open({ dealPage: undefined }), /Clicked name/);
  click();
  assert.doesNotMatch(await open({ dealPage: undefined }), /Clicked name/);
});
