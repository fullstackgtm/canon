import assert from "node:assert/strict";
import { recordViewer } from "./helpers/record-viewer.ts";
import { LOOKUP_BATCH, readRegisterRow } from "../src/components/records/list-operations.ts";
import { useVisibleRefresh } from "../src/components/records/use-visible-refresh.ts";
import { viewerHasUnrestrictedRecords } from "../src/lib/action-cache.ts";
import * as remembered from "../src/components/records/remembered-saves.ts";
import { getFunctionName } from "convex/server";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import * as React from "react";
import ts from "typescript";
import { parseHTML } from "linkedom";
import * as recordSearch from "../src/components/shell/record-search.ts";
import type { PickedRecord, RecordPicker as Picker } from "../src/components/records/lookup-field.tsx";
import { inspectionHref, inspectionTarget, recordHref, recordListOf } from "../src/components/records/record-target.ts";
import { overlaid } from "../src/components/records/hot-overlay.ts";
import * as pendingEdits from "../src/components/records/pending-edits.ts";
import { editParty } from "../src/components/records/party-edit.ts";

const require = createRequire(import.meta.url);
const noop = () => undefined;
type Element = React.ReactElement<Record<string, unknown>>;

function load(file: string, stubs: Record<string, unknown>) {
  const source = readFileSync(new URL(`../src/components/records/${file}.tsx`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports: Record<string, (...args: never[]) => Element> = {};
  runInNewContext(outputText, { exports, setTimeout, clearTimeout, crypto: { randomUUID }, require: (id: string) => {
    if (id === "react/jsx-runtime") return require(id);
    return stubs[id] ?? {};
  } });
  return exports;
}

test("inspection preserves drafts in the same lifetime and clears them on a workspace switch and return", () => {
  let viewer = recordViewer();
  let owner: unknown;
  const children = React.createElement("main");
  const { RecordInspection } = load("record-inspection", {
    react: { ...React, useCallback: (fn: unknown) => fn, useMemo: (fn: () => unknown) => fn(), useRef: () => ({ current: null }), useEffect: noop,
      useState: (initial: () => unknown) => [owner ??= initial(), (next: unknown) => { owner = next; }] },
    "@/components/shell/viewer-session": { useViewerSession: () => viewer.session },
    "next/navigation": { usePathname: () => "/dashboard/accounts", useSearchParams: () => new URLSearchParams("peekObject=account&peekId=acc_1"), useRouter: () => ({}) },
    "./record-target": { inspectionHref, inspectionTarget },
    "@/lib/lazy-part": { lazyPart: () => ({ usePart: () => ({ part: { RecordDialog: "dialog" }, failed: false }) }) },
    "./record-context": { RecordInspectionContext: React.createContext(null), RecordDraftContext: React.createContext(null) },
  });
  function render() {
    const tree = RecordInspection({ children } as never);
    const [page, provider] = tree.props.children as [React.ReactNode, Element];
    assert.equal(page, children);
    return { drafts: provider.props.value as Map<string, unknown>, key: (provider.props.children as Element).key };
  }
  const loading = render();
  loading.drafts.set("note", "unsaved");
  const loaded = render();
  assert.equal(loaded.drafts, loading.drafts);
  assert.equal(loaded.key, loading.key);
  viewer.revoke();
  viewer = recordViewer();
  const moved = render();
  assert.notEqual(moved.drafts, loaded.drafts);
  moved.drafts.set("note", "another draft");
  viewer.revoke();
  viewer = recordViewer();
  const signedOut = render();
  assert.notEqual(signedOut.drafts, moved.drafts);
  assert.equal(signedOut.drafts.size, 0);
  assert.notEqual(signedOut.key, moved.key);
  viewer.revoke();
  viewer = recordViewer();
  assert.notEqual(render().drafts, signedOut.drafts);
});

test("company and person field saves send the version they started from, and a stale one writes nothing", async () => {
  for (const object of ["account", "contact"]) {
    const row = { id: "party_1", version: 1, title: "Example", values: {}, stream: null };
    let current = 2, writes = 0, stateIndex = 0;
    const errors: string[] = [];
    const stale = (args: { expectedVersion?: number }) => args.expectedVersion !== current;
    const answer = async (ref: unknown, args: { expectedVersion?: number }) => {
      if (ref === "writeScoped") return stale(args)
        ? { status: "conflict", id: row.id, streamId: "s", version: current, expectedVersion: args.expectedVersion }
        : (writes++, { status: "applied", id: row.id, streamId: "s", version: current + 1, shard: 0, seq: 1 });
      assert.equal(getFunctionName(ref as Parameters<typeof getFunctionName>[0]), "objects:list");
      return { rows: [{ ...row, version: current }] };
    };
    const { RegisterRecordPage } = load("register-page", {
      react: { ...React, useCallback: (fn: unknown) => fn, useMemo: (fn: () => unknown) => fn(), useEffect: noop, useRef: (current: unknown) => ({ current }), useState: (initial: unknown) => [stateIndex++ === 0 ? row : initial, noop] },
      "../../../convex/_generated/api": { api: { objects: { describe: "describe", list: "list", writeScoped: "writeScoped", hotRows: "hotRows" }, records: { edit: "edit" }, recipeViews: { recordPage: "page" }, workspaceRecipes: { markdown: "markdown" }, users: { list: "team" }, permissions: { mine: "perms" }, fieldClaims: { forRecord: "claims" }, crmDisagreements: { follows: "follows" } } },
      "convex/react": {
        useQuery: (name: string) => ({ describe: { fields: [], writable: true }, page: { sections: [] }, team: [], perms: { objects: { [object]: { visibility: "all" } } } } as Record<string, unknown>)[name],
      },
      "@/components/shell/viewer-session": recordViewer(answer),
      "@/components/shell/viewer-snapshot": { useViewerSnapshot: () => ({ mine: { objects: { [object]: { visibility: "all" } } } }) },
      "./list-operations": { readRegisterRow },
      "./remembered-saves": remembered,
      "./record-parts": { Frame: "main" },
      "./shape/shape-mode": { useShapeMode: ({ base }: { base: unknown }) => ({ page: base, provider: (children: React.ReactNode) => children }) },
      "@/components/customize/customize-mode": { useCustomizeEngaged: () => false },
      "./record-target": { recordHref, recordListOf },
      "./record-context": { useRecordInspection: () => null, useRecordsSaved: noop },
      "./hot-overlay": { overlaid },
      "./pending-edits": pendingEdits,
      // Its queue is tests/recordEdits.test.ts; here each save goes out as the page hands it over.
      "./record-edits": { useRecordEdits: () => ({ edits: [], confirmed: [], setEdits: noop, draw: (row: unknown) => row, save: (edit: { startedAt?: number }, send: (client: { action: typeof answer }, version?: number) => unknown) => send({ action: answer }, edit.startedAt) }) },
      // Its timer is an effect, and this page runs without effects.
      "./use-due-reads": { useDueReads: noop },
      "./use-settled-read": { useSettledRead: () => ({ applyRead: noop, settling: false }) },
      "./party-edit": { editParty },
      "./fields": { fieldPatch: (_: string, field: { apiName: string }, value: unknown) => ({ [field.apiName]: value }), typedValue: (_: unknown, value: unknown) => value },
      "@/lib/viewer-toast": { viewerToast: () => ({ error: (message: string) => { errors.push(message); } }) },
      "@/lib/utils": { getErrorMessage: String },
    });
    const tree = RegisterRecordPage({ object, id: row.id } as never);
    const panels = (tree.props.children as Element[])[1];
    const sections = (panels.props.renderSections as (replaced: ReadonlySet<string>) => Element)(new Set());
    const section = sections.props.children as Element;
    const save = section.props.saveField as (field: { apiName: string; label: string }, value: string, version: number) => Promise<{ problem: string | null }>;
    const field = { apiName: "name", label: "Name" };
    assert.match((await save(field, "Draft", 1)).problem ?? "", /someone else changed/);
    assert.equal(writes, 0);
    assert.equal(errors.length, 1);
    current = 1;
    assert.equal((await save(field, "Draft", 1)).problem, null);
    assert.equal(writes, 1);
  }
});

test("a lookup never links a previous answer and Enter picks the active same-name company", async (t) => {
  const { window, document } = parseHTML("<html><body></body></html>");
  Object.assign(document, { oninput: null });
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const replies: Array<(ids: string[]) => void> = [];
  const search = async ({ q, objects }: { q: string; objects: string[] }) => {
    const ids = await new Promise<string[]>((resolve) => replies.push(resolve));
    return { hits: ids.map((id) => objects[0] === "deal"
      ? { id, object: "deal", title: q + " " + id, detail: { stage: id === "named" ? "7001001" : "7001002" } }
      : { id, object: objects[0], title: q + " Street", detail: { domain: id + ".test" } }) };
  };
  const { RecordPicker } = load("lookup-field", {
    react: React, "@/components/shell/viewer-session": recordViewer((_ref, args: Parameters<typeof search>[0]) => search(args)), "../../../convex/_generated/api": { api: { objects: { search } } },
    "../shell/record-search": recordSearch,
    "../shell/use-deal-stages": {
      useDealStages: (enabled: boolean) => enabled ? [
        { value: "7001001", label: "Renewal due" },
        { value: "7001002", label: "7001002" },
      ] : undefined,
    },
  }) as { RecordPicker: typeof Picker };
  const picked: PickedRecord[] = [];
  const root = createRoot(document.body);
  t.after(async () => {
    await React.act(async () => { root.unmount(); });
    for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) Reflect.deleteProperty(globalThis, key);
  });
  const render = (object: "account" | "contact" | "deal") => React.act(async () => {
    const picker = React.createElement(RecordPicker, { object, label: "Find a record", onPick: (hit) => picked.push({ ...hit }) });
    root.render(React.createElement("label", null, picker));
  });
  await render("account");
  const input = document.querySelector("input")!;
  const type = (term: string) => React.act(async () => {
    // Linkedom returns null for an input without an explicit type. React checks it on each event.
    input.type = "text";
    input.setAttribute("value", term);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  const key = (key: string) => React.act(async () => {
    const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key });
    input.dispatchEvent(event);
    if (key === "Enter") assert.ok(event.defaultPrevented);
  });
  const startSearch = async () => {
    await React.act(async () => { t.mock.timers.runAll(); });
    const respond = replies.shift()!;
    return (...ids: string[]) => React.act(async () => respond(ids));
  };

  await type("Lake");
  const lake = await startSearch();
  await lake("lake");
  assert.match(document.body.textContent!, /Lake Street/);
  await type("Market");
  await key("Enter");
  assert.deepEqual(picked, []);
  assert.doesNotMatch(document.body.textContent!, /Lake Street/);

  const oldMarket = await startSearch();
  await render("contact");
  const contact = await startSearch();
  await render("account");
  const market = await startSearch();
  await oldMarket("stale");
  await key("Enter");
  assert.deepEqual(picked, []);
  await market("market", "other");
  await contact("late");
  await key("ArrowDown");
  const active = document.getElementById(input.getAttribute("aria-activedescendant")!);
  assert.match(active?.textContent ?? "", /other\.test/);
  await key("Enter");
  assert.deepEqual(picked, [{ id: "other", title: "Market Street" }]);

  await type("Lake");
  const again = await startSearch();
  await again("lake", "second");
  const click = new window.Event("click", { bubbles: true, cancelable: true });
  await React.act(async () => { document.querySelectorAll('[role="option"]')[1].dispatchEvent(click); });
  assert.deepEqual(picked.at(-1), { id: "second", title: "Lake Street" });
  assert.ok(click.defaultPrevented, "the enclosing label must not activate Change after the pick");

  await render("deal");
  await type("Renewal");
  const deals = await startSearch();
  await deals("named", "pending");
  const options = document.querySelectorAll('[role="option"]');
  assert.match(options[0].textContent!, /Renewal due/);
  assert.equal(options[1].textContent, "Renewal pending");
});

test("linked titles go when a deal moves to someone else, and stay past 200 records", async (t) => {
  const { window, document } = parseHTML("<html><body></body></html>");
  Object.assign(document, { visibilityState: "visible" });
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  t.mock.timers.enable({ apis: ["setInterval"] });
  const readable = new Set(Array.from({ length: 201 }, (_, i) => `deal_${String(i).padStart(3, "0")}`));
  const rows = [...readable].map((id) => ({ values: { f_deal: id } }));
  const viewer = recordViewer(async (_ref, { filter, limit }: { filter: [{ value: string[] }]; limit: number }) => {
    assert.ok(filter[0].value.length <= limit && limit <= 200);
    return { rows: filter[0].value.filter((id) => readable.has(id)).map((id) => ({ id, title: `Title ${id}` })) };
  });
  const { useLookupTitles } = load("lookup-field", {
    react: React, "@/components/shell/viewer-session": viewer,
    "@/components/shell/viewer-snapshot": { useViewerSnapshot: () => ({ mine: { unrestricted: false } }) },
    "@/lib/action-cache": { viewerHasUnrestrictedRecords }, "./list-operations": { LOOKUP_BATCH }, "./use-visible-refresh": { useVisibleRefresh },
    "../../../convex/_generated/api": { api: { objects: { list: "list" } } },
  }) as unknown as { useLookupTitles: (fields: unknown[], rows: unknown[]) => Record<string, string> };
  let titles: Record<string, string> = {};
  function Probe({ out }: { out: (read: typeof titles) => void }) {
    out(useLookupTitles([{ apiName: "dealId", fieldId: "f_deal", lookupTo: "deal" }], rows));
    return null;
  }
  const settle = () => React.act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
  const root = createRoot(document.body);
  t.after(async () => {
    await React.act(async () => { root.unmount(); });
    for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) Reflect.deleteProperty(globalThis, key);
  });
  await React.act(async () => { root.render(React.createElement(Probe, { out: (read) => { titles = read; } })); });
  await settle();
  assert.deepEqual(Object.keys(titles).sort(), [...readable]);
  readable.delete("deal_007");
  await React.act(async () => { t.mock.timers.tick(30_000); });
  await settle();
  assert.deepEqual(Object.keys(titles).sort(), [...readable]);
});
