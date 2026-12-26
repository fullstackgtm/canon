import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { listPageBlocks } from "./support/listToolbar.ts";
import * as contactTable from "../src/lib/contact-table.ts";
import { SAFE_STUBS } from "./support/safeStubs.ts";
import * as actionCache from "../src/lib/action-cache.ts";
import * as hotOverlay from "../src/components/records/hot-overlay.ts";
import * as pendingEdits from "../src/components/records/pending-edits.ts";
import * as bulkReveal from "../src/lib/bulkReveal.ts";

const require = createRequire(import.meta.url);
const empty = () => null;
const legacyNote = "Legacy discovery summary sentinel";
const source = readFileSync(new URL("../src/app/dashboard/contacts/page.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
});
const stubs: Record<string, unknown> = {
  "@/components/crm/reach-person": { useLookForMany: () => ({ button: () => null, panel: null }) },
    "@/components/crm/employment-check": { JobChanges: empty },
    ...SAFE_STUBS,
  "@/components/integration-gate": { CapabilityGate: ({ children }: { children: ReactNode }) => children },
  "next/link": { default: empty },
  "next/navigation": { useSearchParams: () => new URLSearchParams() },
  "@/components/imports/landed-banner": { LandedBanner: empty },
  "convex/react": {
    // As Convex's: a skipped query (the live rows of a list with no worked people) answers nothing.
    useQuery: (ref: unknown, args?: unknown) => args === "skip" ? undefined : ref === "describe" ? { canCreate: false } : { contactsSampled: 25, contactsNote: legacyNote },
  },
  "../../../../convex/_generated/api": {
    api: { objects: { describe: "describe" }, records: {}, usage: {}, researchView: {}, users: {} },
  },
  "@/components/dashboard": {
    ViewFrame: ({ title, actions, controls, children }: { title: string; actions: { id: string; label: string; onClick: () => void }[]; controls: (clearFilters: ReactNode) => ReactNode; children: ReactNode }) => createElement("div", null, createElement("h1", null, title), actions.map((action) => createElement("button", { key: action.id, onClick: action.onClick }, action.label)), controls(null), children),
      ReadFailure: empty,
      SelectionBar: empty,
    EmptyState: empty,
    LoadingRows: () => createElement("div", { "data-loading": true }),
  },
  "@/lib/list-filters": {
    useListFilters: (_list: string, _member: string | undefined, defaults: unknown) => [defaults, empty],
    useVisitFilters: (_visit: string | null, defaults: unknown) => [defaults, empty],
    useDebouncedFilter: (value: string) => value,
  },
  "@/components/shell/viewer-session": { useViewerSession: () => ({ isActive: () => true, run: assert.fail }) },
  "@/components/shell/viewer-snapshot": { useViewerSnapshot: () => ({ me: { _id: "member" } }) },
  "@/lib/action-cache": actionCache,
  "@/lib/viewer-toast": {},
  "@/lib/utils": { getErrorMessage: String },
  "@/components/records/list-page-blocks": listPageBlocks,
  "@/components/research/ai-cell": { AiCell: empty, useContactAiFields: () => [], useContactAnswers: () => ({}) },
  "@/components/research/research-menu": { ContactResearchMenu: empty },
  "@/components/research/ai-field-dialog": { AiFieldDialog: empty },
  "@/lib/contact-table": contactTable,
  "@/components/crm/find-contact-info": { EmailOnFile: ({ email }: { email: string }) => email },
  "@/components/crm/lookup-limit": { useLookupLimitToast: () => empty },
  "./bulk-reveal-dialog": { BulkRevealDialog: empty },
  "@/components/records/archive-records": { ArchiveSelected: empty, ArchivedLink: empty },
  "@/components/crm/add-records-dialog": { useFillTick: () => 0 },
  "@/lib/open-add-person": { openAddPerson: empty },
  "@/components/records/csv-import-button": { CsvImport: empty },
  "@/components/records/list-links": { AllFieldsLink: empty },
  "@/components/crm/call-suggestions": { CallSuggestions: empty },
  "@/components/records/fields": { PhoneLink: empty },
  "@/components/records/record-context": { RecordLink: empty, RecordQuickView: empty, useRecordsSaved: empty },
  "@/components/records/universe-chart": { UniverseChart: empty },
  "../../../../convex/lib/committee": { countsByRank: () => ({}) },
    "@/components/records/object-labels": { useObjectLabels: () => () => ({ label: "Person", pluralLabel: "People" }) },
    "@/components/records/live-rows": { refreshLimit: () => 50, refreshRows: empty, useKeepSettled: (value: unknown) => value },
  "@/components/records/hot-overlay": hotOverlay,
  "@/components/records/pending-edits": pendingEdits,
  "@/components/records/use-due-reads": { useDueReads: empty },
  "@/lib/bulkReveal": bulkReveal,
};
const exports: { default?: () => ReactNode } = {};
runInNewContext(outputText, {
  exports,
  require: (id: string) => {
    if (Object.hasOwn(stubs, id)) return stubs[id];
    assert.ok(["react", "react/jsx-runtime", "lucide-react"].includes(id), `Unexpected contacts dependency: ${id}`);
    return require(id);
  },
});

test("contacts header keeps table controls without legacy discovery and explanatory blocks", () => {
  assert.ok(exports.default);
  const html = renderToStaticMarkup(createElement(exports.default));
  assert.match(html, /<h1>People<\/h1>/);
  assert.match(html, /<button>Add people<\/button>/, "register creation stays available when ledger creation is disabled");
  assert.match(html, /aria-label="Search contacts"/);
  assert.match(html, /aria-label="Sort contacts"/);
  assert.match(html, /aria-label="Filter contacts by"/);
  assert.match(html, /data-loading="true"/);
  assert.ok(!html.includes(legacyNote), "discovery notes must not appear above contacts");

});

test("Job changes reads past 50 inaccessible suggestions to reach a visible move", async () => {
  const source = readFileSync(new URL("../src/components/crm/employment-check.tsx", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const calls: unknown[] = [];
  let completion: Promise<unknown> | undefined;
  const action = async (_ref: unknown, { cursor }: { cursor: unknown }) => {
    calls.push(cursor);
    return cursor ? { rows: [{ contactId: "visible" }], cursor: null } : { rows: [], cursor: "after-50" };
  };
  const session = { run: (work: (c: { action: typeof action }) => Promise<unknown>, publish: () => void) => completion = work({ action }).then(publish) };
  const local = {
    ...stubs,
    react: { useEffect: (f: () => void) => f(), useState: (v: unknown) => [v, empty] },
    "../../../convex/_generated/api": { api: { employmentChecks: {} } },
    "@/components/shell/viewer-session": { useViewerSession: () => session },
    "@/components/records/record-target": {},
  } as Record<string, unknown>;
  const component = {} as { JobChanges: () => void };
  runInNewContext(outputText, { exports: component, require: (key: string) => local[key] ?? require(key) });
  component.JobChanges();
  await completion;
  assert.deepEqual(calls, [null, "after-50"]);
});
