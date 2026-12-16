import assert from "node:assert/strict";
import { moduleViewer } from "./support/moduleViewer.ts";
import * as moduleOperations from "../src/lib/module-operations.ts";
import { useCurrentVisit } from "../src/lib/use-current-visit.ts";
import { moduleViewerState } from "../src/lib/module-viewer-state.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { act, createElement, StrictMode, Suspense, type ReactNode, type ComponentType } from "react";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as schema from "../modules/kernel/schema.ts";
import * as text from "../modules/kernel/text.ts";
import * as document from "../modules/kernel/document.ts";
import { SAFE_STUBS } from "./support/safeStubs.ts";

const require = createRequire(import.meta.url);
const empty = () => null;
const recipe = createElement("section", { "data-owner": "recipe" }, createElement("h2", null, "Calls"));

function load<T>(file: string, stubs: Record<string, unknown>, expose = ""): T {
  const { outputText } = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8") + expose, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const exports = {};
  const viewer = moduleViewer();
  runInNewContext(outputText, { exports, URLSearchParams, window: stubs.window, require: (id: string) => {
    if (Object.hasOwn(stubs, id)) return stubs[id];
    if (id === "@/components/shell/viewer-session") return viewer;
    if (id === "@/components/shell/viewer-snapshot") return { useViewerSnapshot: () => ({ me: { _id: "ada", orgId: "org" }, mine: { preview: null } }) };
    if (id === "@/lib/use-current-visit") return { useCurrentVisit };
    if (id === "@/lib/module-viewer-state") return { moduleViewerState };
    if (id === "@/lib/module-operations") return moduleOperations;
    if (Object.hasOwn(SAFE_STUBS, id)) return SAFE_STUBS[id];
    if (["react", "react/jsx-runtime", "lucide-react"].includes(id)) return require(id);
    return {};
  } });
  return exports as T;
}

test("one contribution read selects a replacement or retains the recipe while absent or loading", () => {
  type Contribution = { module: string; title: string; panels: Array<{ id: string; title: string; path: string; replaces?: string }> };
  let contributions: Contribution[] | undefined;
  const { ModulePanels } = load<Pick<typeof import("../src/components/modules/module-panels"), "ModulePanels">>("../src/components/modules/module-panels.tsx", {
    "convex/react": { useQuery: (_ref: unknown, args: unknown) => args === "skip" ? undefined : contributions },
    "../../../convex/_generated/api": { api: { modules: { contributions: "contributions" } } },
    "./module-page": { ModulePage: ({ frame }: { frame: (body: ReactNode) => ReactNode }) => frame(createElement("div", { "data-owner": "module" }, "Call controls")) },
  });
  const draw = (enabled = true) => renderToStaticMarkup(createElement(ModulePanels, {
    page: "person", record: "con_a", enabled, fallback: () => recipe,
    renderSections: (replaced) => replaced.has("callPanel") ? null : recipe,
  }));
  for (const state of [undefined, []]) {
    contributions = state;
    assert.equal((draw().match(/<h2[^>]*>Calls<\/h2>/g) ?? []).length, 1);
    assert.match(draw(), /data-owner="recipe"/);
  }
  contributions = [{ module: "custom-phone", title: "Custom phone", panels: [{ id: "calls", title: "Calls", path: "panel/person/calls", replaces: "callPanel" }] }];
  const on = draw();
  assert.equal((on.match(/<h2[^>]*>Calls<\/h2>/g) ?? []).length, 1);
  assert.match(on, /data-owner="module"/);
  assert.doesNotMatch(on, /data-owner="recipe"/);
  assert.match(draw(false), /data-owner="recipe"/);
  contributions.push({ ...contributions[0], module: "another-phone" });
  assert.equal((draw().match(/data-owner="module"/g) ?? []).length, 1, "two claims cannot draw two replacements");
});

test("an embedded module page restores its recipe while unavailable", () => {
  let view: unknown;
  const { ModulePage } = load<Pick<typeof import("../src/components/modules/module-page"), "ModulePage">>("../src/components/modules/module-page.tsx", {
    "convex/react": { useQuery: () => view, useAction: () => empty },
    "../../../convex/_generated/api": { api: { modules: { page: "page", records: "records" } } },
    "next/navigation": { useSearchParams: () => new URLSearchParams(), usePathname: () => "/dashboard/records/contact/con_a", useRouter: () => ({ replace: empty }) },
    "@/lib/utils": { cn: (...values: string[]) => values.join(" "), getErrorMessage: String },
  });
  for (view of [undefined, null, { upgrading: { title: "Dialer", version: "0.2.0" } }, { module: { slug: "dialer", title: "Dialer" }, page: null }, { failed: { message: "Unavailable" } }, { missing: { text: "Unavailable" } }]) {
    const html = renderToStaticMarkup(createElement(ModulePage, { module: "dialer", path: ["panel", "person", "calls"], query: { record: "con_a" }, embedded: true, fallback: recipe }));
    assert.match(html, /data-owner="recipe"/);
    assert.equal((html.match(/<h2[^>]*>Calls<\/h2>/g) ?? []).length, 1);
  }
});


test("preview and abandoned module renders cannot consume or overwrite a member's filters", async (t) => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(window.document.createElement("div") as never);
  t.after(() => act(async () => { root.unmount(); }));
  const key = "canon.module.page:org:ada:billing:members";
  const saved = JSON.stringify({ year: "2024" });
  const store = new Map([[key, saved]]);
  const pathname = "/dashboard/m/billing/members";
  const routes: string[] = [];
  let search = new URLSearchParams("year=2026");
  const page = { module: { slug: "billing", title: "Billing" }, userId: "ada", orgId: "org", params: {},
    page: { path: "members", persist: ["year"] }, lists: {}, data: {} };
  let preview = true;
  let view = { ...page, preview: "Viewing as Ada" };
  let setQuery!: (changes: Record<string, string>) => void;
  const runtime = require("react/jsx-runtime");
  const { ModulePage } = load<Pick<typeof import("../src/components/modules/module-page"), "ModulePage">>("../src/components/modules/module-page.tsx", {
    window: { localStorage: { getItem: store.get.bind(store), setItem: store.set.bind(store) } },
    "@/lib/utils": { cn: require("clsx").clsx, getErrorMessage: String },
    "react/jsx-runtime": { ...runtime, jsx: (type: ComponentType, props: { setQuery?: typeof setQuery }, key: unknown) => {
      if (props.setQuery) { setQuery = props.setQuery; return null; }
      return runtime.jsx(type, props, key);
    } },
    "next/navigation": { usePathname: () => pathname, useSearchParams: () => search, useRouter: () => ({ replace: (url: string) => routes.push(url) }) },
    "convex/react": { useQuery: () => view },
    "../../../convex/_generated/api": { api: { modules: { page: "page" } } },
    "@/components/dashboard": { LoadingRows: empty },
    "@/components/shell/viewer-snapshot": { useViewerSnapshot: () => ({
      me: { _id: preview ? "admin" : "ada", orgId: "org" }, mine: { preview: preview ? { asUserId: "ada" } : null },
    }) },
  });
  const pending = new Promise<never>(() => {});
  function Block(): never { throw pending; }
  const draw = (visit: string, block = false) => act(async () => {
    root.render(createElement(StrictMode, null, createElement(Suspense, { key: visit, fallback: null },
      createElement(ModulePage, { module: "billing", path: ["members"] }), block && createElement(Block))));
  });
  await draw("preview");
  assert.equal(store.get(key), saved);
  preview = false;
  view = { ...page, preview: "" };
  await draw("abandoned", true);
  search = new URLSearchParams();
  await draw("committed");
  assert.deepEqual(routes, [pathname + "?year=2024"]);
  search = new URLSearchParams("year=2024");
  await draw("committed");
  const previous = setQuery;
  search = new URLSearchParams("year=2025");
  await draw("committed");
  previous({ report: "stale" });
  setQuery({ report: "current" });
  assert.equal(store.get(key), JSON.stringify({ year: "2025" }));
  assert.deepEqual(routes.slice(1), [pathname + "?year=2025&report=current"]);
});

test("a computed binding prefills the rendered wizard and waits for post-save reads before navigation", async () => {
  let submitted: ((event: { preventDefault: () => void }) => Promise<void>) | undefined;
  let writes = 0;
  const navigations: string[] = [];
  const notices: string[] = [];
  const runtime = require("react/jsx-runtime") as { jsx: (type: unknown, props: Record<string, unknown>, key?: unknown) => ReactNode; jsxs: (type: unknown, props: Record<string, unknown>, key?: unknown) => ReactNode };
  const capture = (render: typeof runtime.jsx) => (type: unknown, props: Record<string, unknown>, key?: unknown) => {
    if (type === "form") submitted = props.onSubmit as typeof submitted;
    return render(type, props, key);
  };
  const common = {
    "convex/react": { useAction: () => empty, useConvex: () => ({}), useQuery: () => undefined },
    "../../../convex/_generated/api": { api: { modules: { call: "call" } } },
    "../../../modules/kernel/schema": schema,
    "../../../modules/kernel/text": text,
    "../../../modules/kernel/document": document,
    "@/lib/utils": { cn: (...values: string[]) => values.join(" "), getErrorMessage: String },
  };
  const form = load<typeof import("../src/components/modules/module-form")>("../src/components/modules/module-form.tsx", {
    ...common,
    "@/components/ui/select": { SelectField: ({ value, options, onValueChange: _change, ...props }: { value: string; options: Array<{ value: string; label: string }>; onValueChange: unknown }) => createElement("select", { ...props, value, onChange: empty }, options.map((o) => createElement("option", { key: o.value, value: o.value }, o.label))) },
  });
  type Resolve = (data: Record<string, unknown>, loaded: Record<string, unknown>, value: () => undefined) => (expr: unknown) => unknown;
  const wizardViewer = moduleViewer({ action: () => { writes++; return { value: { key: "mine" } }; } });
  const { Wizard, formValueOf } = load<{ Wizard: ComponentType<Record<string, unknown>>; formValueOf: Resolve }>("../src/components/modules/module-page.tsx", {
    ...common,
    "react/jsx-runtime": { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) },
    "@/components/shell/viewer-session": wizardViewer,
    "@/lib/viewer-toast": { viewerToast: () => ({ success: (message: string) => notices.push(message) }) },
    "./module-form": form,
  }, "\nexports.Wizard = Wizard; exports.formValueOf = formValueOf;");
  const manifest = JSON.parse(readFileSync("modules/examples/notetaker/module.json", "utf8"));
  const wizard = manifest.pages.find((p: { path: string }) => p.path === "rules/edit").body.find((n: { c: string }) => n.c === "wizard");
  const specs: Record<string, schema.FieldSpec> = manifest.calls.savePreferences.args.value;
  const fields = Object.entries(specs).map(([field, spec]) => ({ field, spec, required: !spec.optional, widget: schema.widgetOf(spec), choices: schema.literalChoices(spec.fieldType), labels: schema.choiceLabels(spec.fieldType) }));
  const doc = (data: Record<string, unknown>) => ({ key: "mine", version: 1, owner: "rep1", data });
  const list = { field: "domains", label: "Domains", widget: "list" as const, required: true, spec: specs.includeDomains };
  assert.deepEqual(form.fromDraft(list, []), []);
  assert.equal(form.fromDraft({ ...list, required: false }, []), undefined);
  const defaults = { mode: "off", includeDomains: [], excludeDomains: [], skipKeywords: [] };
  const saved = { ...defaults, mode: "manual", includeDomains: ["example.test"], botName: "My meeting helper" };
  const draw = (data: Record<string, unknown>, loaded: Record<string, unknown>, reloadAll = async () => true) => renderToStaticMarkup(createElement(Wizard, { n: wizard, ctx: {
    view: { module: { slug: "notetaker" }, calls: { savePreferences: { fields, allowed: true } } },
    text: { binds: { ...data, ...loaded }, members: new Map(), currency: "USD" }, query: {},
    go: (href: string) => navigations.push(href), formValue: formValueOf(data, loaded, () => undefined), base: "/dashboard/m/notetaker", reloadAll,
  } }));
  for (const [data, loaded, mode, name] of [
    [{}, { prefs: doc(defaults) }, "off", undefined],
    [{ prefs: doc(defaults) }, { prefs: doc(saved) }, "manual", "My meeting helper"],
    [{ prefs: doc(saved) }, {}, "manual", "My meeting helper"],
  ] as const) {
    const html = draw(data, loaded);
    assert.match(html, new RegExp(`<option value="${mode}" selected=""`));
    assert.match(html, /<button type="submit"[^>]*>Save my preferences<\/button>/);
    assert.doesNotMatch(html, /<button type="submit"[^>]* disabled=/);
    if (name) {
      assert.ok(html.includes(`value="${name}"`));
      assert.ok(html.includes('value="example.test"'));
    }
  }
  const missing = draw({}, {});
  assert.match(missing, /<button type="submit"[^>]* disabled=/);
  let release: (ok: boolean) => void = empty;
  const refresh = new Promise<boolean>((resolve) => { release = resolve; });
  draw({}, { prefs: doc(defaults) }, () => refresh);
  const saving = submitted!({ preventDefault: empty });
  await Promise.resolve();
  assert.equal(writes, 1);
  assert.deepEqual(navigations, []);
  assert.deepEqual(notices, []);
  release(true);
  await saving;
  assert.deepEqual(navigations, ["/dashboard/m/notetaker/rules"]);
  assert.equal(notices.length, 1);
  navigations.length = 0; notices.length = 0;
  draw({}, { prefs: doc(defaults) }, async () => false);
  await submitted!({ preventDefault: empty });
  await submitted!({ preventDefault: empty });
  assert.equal(writes, 2);
  draw({}, { prefs: doc(defaults) }, async () => { throw new Error("refresh lost"); });
  await submitted!({ preventDefault: empty });
  await submitted!({ preventDefault: empty });
  assert.equal(writes, 3);
  const refreshing = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<void>();
  draw({}, { prefs: doc(defaults) }, () => { started.resolve(); return refreshing.promise; });
  const pending = submitted!({ preventDefault: empty });
  await started.promise;
  wizardViewer.revoke();
  refreshing.resolve(true);
  await pending;
  await submitted!({ preventDefault: empty });
  assert.equal(writes, 4);
  assert.deepEqual(navigations, []);
  assert.deepEqual(notices, []);
});

test("adding a list row with one available choice submits the value shown", () => {
  let add: (() => void) | undefined;
  let draft: unknown;
  const runtime = require("react/jsx-runtime") as { jsx: (type: unknown, props: Record<string, unknown>, key?: unknown) => ReactNode; jsxs: (type: unknown, props: Record<string, unknown>, key?: unknown) => ReactNode };
  const capture = (render: typeof runtime.jsx) => (type: unknown, props: Record<string, unknown>, key?: unknown) => {
    if (type === "button" && typeof props.onClick === "function") add = props.onClick as () => void;
    return render(type, props, key);
  };
  const form = load<typeof import("../src/components/modules/module-form")>("../src/components/modules/module-form.tsx", {
    "convex/react": { useQuery: () => undefined },
    "../../../convex/_generated/api": { api: { modules: { suggest: "suggest" } } },
    "../../../modules/kernel/schema": schema,
    "../../../modules/kernel/text": text,
    "react/jsx-runtime": { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) },
    "@/lib/utils": { cn: (...values: string[]) => values.join(" "), getErrorMessage: String },
  });
  const field = { field: "fields", label: "Account fields", widget: "list" as const, required: true, spec: schema.withFieldChoices({ optional: false, fieldType: { type: "array", value: { type: "string" } } }, ["fit"], { fit: "Account fit" }) };
  renderToStaticMarkup(createElement(form.FieldsEditor, { fields: [field], values: { fields: [] }, onChange: (_field, next) => { draft = next; }, idPrefix: "choices" }));
  assert.ok(add);
  add();
  assert.deepEqual(JSON.parse(JSON.stringify(form.fromDraft(field, draft))), ["fit"]);
});

test("money charts format full and compact amounts in the workspace currency", () => {
  const { shapeChart } = load<Pick<typeof import("../src/components/modules/module-report"), "shapeChart">>("../src/components/modules/module-report.tsx", {});
  const p = { keyLabels: [], measureLabels: [], groups: [], subtotals: [], total: [], rows: 0, truncated: false, additive: true, whole: false, format: () => "fallback", formatCompact: () => "fallback" };
  const shaped = shapeChart(p, { format: "money" }, "EUR");
  assert.equal(shaped.format(0, 120000), new Intl.NumberFormat("en-US", { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(1200));
  assert.equal(shaped.formatCompact(0, 120000), new Intl.NumberFormat("en-US", { style: "currency", currency: "EUR", notation: "compact", maximumFractionDigits: 1 }).format(1200));
});

test("inbound submission answers render as inert dashboard text", () => {
  const { detail } = load<{ detail: (node: unknown, ctx: unknown) => ReactNode }>("../src/components/modules/module-page.tsx", {
    "../../../modules/kernel/text": text,
    "@/lib/utils": { cn: (...values: string[]) => values.join(" ") },
  }, "\nexports.detail = RENDERERS.detail;");
  const manifest = JSON.parse(readFileSync("modules/examples/inbound/module.json", "utf8"));
  const node = manifest.pages.find((p: { path: string }) => p.path === "submissions/:key").body.find((n: { c: string }) => n.c === "detail");
  const html = renderToStaticMarkup(detail(node, { view: { data: {}, collections: {}, formats: {}, files: {}, fields: {} }, text: { binds: { submission: { key: "submission", version: 1, data: { answers: '<img src=x onerror="alert(1)">' } } }, members: new Map(), currency: "USD" } }));
  assert.ok(html.includes("&lt;img"));
  assert.doesNotMatch(html, /<img|<script/);
});


test("a hosted form cannot put answers into a native GET before hydration", () => {
  const { HostedForm } = load<typeof import("../src/app/f/[publicId]/public-form")>("../src/app/f/[publicId]/public-form.tsx", {});
  const html = renderToStaticMarkup(createElement(HostedForm, { fields: [{ key: "email", label: "Email", kind: "email", required: true }], publicId: "abcdefghijklmnopqrstuv", token: "signed", params: {} }));
  assert.match(html, /method="post"/);
  assert.match(html, /action="\/api\/forms\/submit"/);
  assert.match(html, /<button[^>]*disabled=""/);
});

test('Inbound candidate arrays render record links from the retained submission',async()=>{
  const rows=await import('../modules/kernel/rows.ts');
  const {Table}=load<{Table:ComponentType<Record<string,unknown>>}>('../src/components/modules/module-page.tsx',{
    'convex/react':{useQuery:()=>undefined,useAction:()=>empty},
    '../../../convex/_generated/api':{api:{modules:{judge:'judge',call:'call'}}},
    '../../../modules/kernel/schema':schema,'../../../modules/kernel/text':text,'../../../modules/kernel/document':document,'../../../modules/kernel/rows':rows,
    'next/link':{default:({children,...props}:{children:ReactNode})=>createElement('a',props,children)},
    '@/lib/utils':{cn:(...values:string[])=>values.filter(Boolean).join(' '),getErrorMessage:String},
  },'\nexports.Table = Table;');
  const manifest=JSON.parse(readFileSync('modules/examples/inbound/module.json','utf8'));
  const table=manifest.pages.find((p:any)=>p.path==='submissions/:key').body.find((n:any)=>n.c==='table');
  const candidates=[{object:'person',reason:'email',id:'person',url:'/dashboard/records/contact/person'},{object:'lead',reason:'email',id:'lead',url:'/dashboard/records/lead/lead'},{object:'company',reason:'domain',id:'company',url:'/dashboard/accounts/company'}];
  const ctx={view:{module:{id:'@canon/inbound',slug:'inbound'},loads:{},data:{submission:{key:'submission',version:1,data:{candidates}}},labels:{},formats:{},kinds:{},collections:{},files:{},refLabels:{},userId:'manager',currency:'USD'},loaded:{},text:{binds:{},members:new Map(),currency:'USD'},query:{},results:{}};
  const html=renderToStaticMarkup(createElement(Table,{n:table,ctx}));
  for(const candidate of candidates)assert.ok(html.includes(`href="${candidate.url}"`));
  assert.ok(html.includes('domain'));assert.ok(html.includes('email'));
});


test("the Inbound link block explains a paused old install and restores the link after updating", () => {
  const { formLink } = load<{ formLink: (node: unknown, ctx: unknown) => ReactNode }>("../src/components/modules/module-page.tsx", { "@/lib/utils": { cn: (...values: string[]) => values.join(" ") } }, "\nexports.formLink = RENDERERS.formLink;");
  const ctx = { view: { module: { id: "@canon/inbound" }, members: [{ id: "admin", role: "admin" }], ops: { "submissions.receive": { fields: [] as Array<{ field: string }> } }, data: { form: { data: { status: "live", publishedBy: "admin", publicId: "abcdefghijklmnopqrstuv" } } } } };
  const draw = () => renderToStaticMarkup(formLink({ from: "form" }, ctx));
  assert.match(draw(), /Intake is paused/);
  assert.doesNotMatch(draw(), /href=/);
  ctx.view.ops["submissions.receive"].fields = [{ field: "assignee" }, { field: "candidates" }];
  assert.match(draw(), /href="\/f\/abcdefghijklmnopqrstuv"/);
  assert.doesNotMatch(draw(), /Intake is paused/);
});
