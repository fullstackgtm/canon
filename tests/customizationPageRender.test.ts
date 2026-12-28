import assert from "node:assert/strict";
import { moduleViewer } from "./support/moduleViewer.ts";
import * as moduleOperations from "../src/lib/module-operations.ts";
import { useCurrentVisit } from "../src/lib/use-current-visit.ts";
import { moduleViewerState } from "../src/lib/module-viewer-state.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { pageRows, personalPageRows, standaloneHref } from "../src/app/dashboard/customization/page-map.ts";

const require = createRequire(import.meta.url);
const empty = () => null;
const on = (recipeId: string, recipeTitle: string, key = "page", enabled = true) => ({ recipeId, recipeTitle, key, title: key, enabled, version: "1", hasPlays: false, install: null });
const POINTS = [
  { id: "deal.page", kind: "page", title: "Deal page", description: "", cardinality: "exclusive" as const, contributions: [on("canon-base", "Canon defaults", "page", false), on("fsgtm-enterprise-deal", "Enterprise multi-touch deal")] },
  { id: "account.page", kind: "page", title: "Account page", description: "", cardinality: "exclusive" as const, contributions: [on("canon-base", "Canon defaults")] },
  { id: "templates.reports", kind: "templates", title: "Reports", description: "", cardinality: "additive" as const, contributions: [on("canon-base", "Canon defaults", "pipeline", false), on("canon-base", "Canon defaults", "won")] },
  { id: "workspace.theme", kind: "theme", title: "Theme", description: "", cardinality: "exclusive" as const, contributions: [on("canon-ledger", "Ledger", "theme")] },
];

const baseMarkdown = "# Account {page=account}\n## History {section=history}\n";
const accountVersion = {
  _id: "account", userId: "riley", name: "Riley", isOwn: true, updatedAt: 1, baseMarkdown,
  markdown: baseMarkdown.replace("History", "Account history"),
  target: { point: "account.page", key: "page" }, pages: [],
};
const openDeals = { slug: "open-deals", title: "Open deals" };
const standaloneVersion = {
  _id: "layer", userId: "riley", name: "Riley", isOwn: true, updatedAt: 2, baseMarkdown,
  markdown: `${baseMarkdown}\n# Open deals {page=open-deals}\n`,
  target: { point: "workspace.pages", key: "open-deals" }, pages: [openDeals],
};

test("pencil records group a decider's visible versions by person and list each page once", () => {
  const { people, own, review } = personalPageRows([
    { ...accountVersion, markdown: `${accountVersion.markdown}\n# Old title {page=open-deals}\n`, pages: [{ ...openDeals, title: "Old title" }] },
    standaloneVersion,
    { ...accountVersion, _id: "other-account", userId: "another-riley", isOwn: false },
  ]);
  const entries = people.map(({ userId, updatedAt, pages }) => [userId, updatedAt, pages.map(({ title, href, changedLines }) => [title, href, changedLines])]);
  assert.deepEqual(entries, [
    ["riley", 2, [["Account page", "/dashboard/accounts", 2], ["Open deals", "/dashboard/p/open-deals", 1]]],
    ["another-riley", 1, [["Account page", "/dashboard/accounts", 2]]],
  ]);
  assert.deepEqual(own, people[0].pages);
  assert.deepEqual(review, people[1].pages);
  assert.deepEqual(["accounts", "contacts", "deals", "open-deals"].map(standaloneHref), [
    "/dashboard/accounts", "/dashboard/contacts", "/dashboard/deals", "/dashboard/p/open-deals",
  ]);
});

test("a page is changed when something other than a new workspace's default runs there", () => {
  const { pages, workspace } = pageRows(POINTS);
  const changed = Object.fromEntries(pages.filter((p) => p.applied.length).map((p) => [p.id, p.applied.map((a) => `${a.title}: ${a.by}`)]));
  assert.deepEqual(changed, { deals: ["Deal page: Enterprise multi-touch deal"], reports: ["Reports: 1 of 2 on"] });
  assert.deepEqual(workspace.applied, []);
  assert.equal(pages.find((p) => p.id === "deals")?.offered, 1);
});

test("Your workspace stacks its layers and lets a rep open, edit and delete their personal pages", () => {
  const view = { canEdit: false, available: [], points: [...POINTS, { id: "workspace.pages", contributions: [on("team", "Team views", "renewals"), on("team", "Team views", "hidden", false)] }] };
  const versions = [standaloneVersion];
  const stubs: Record<string, unknown> = {
    "next/link": { default: ({ children, href }: { children: ReactNode; href: string }) => createElement("a", { href }, children) },
    "next/navigation": { useRouter: () => ({ push: empty }), usePathname: () => "/dashboard/customization", useSearchParams: () => new URLSearchParams("tab=applied") },
    "convex/react": { useQuery: (q: string, args?: { all: boolean }) => q === "recipes.forOrg" ? view : q === "versions" && args?.all === false ? versions : q === "modules.installed" ? { canEdit: true, modules: [{ moduleId: "@canon/work", enabled: true, nav: null, pages: 0 }, { moduleId: "@fixture/visits", enabled: false, nav: { href: "/dashboard/m/visits", label: "Visits" }, pages: 1 }] } : undefined, useMutation: () => empty, useAction: () => empty },
    "../../../../convex/_generated/api": { api: { recipes: { forOrg: "recipes.forOrg" }, modules: { installed: "modules.installed" }, modulePages: {}, workspaceRecipes: { personalVersions: "versions" }, pipelines: {}, dataModel: {} } },
    "@/components/dashboard": { ViewFrame: ({ title, children }: { title: string; children: ReactNode }) => createElement("div", null, createElement("h1", null, title), children), LoadingRows: empty },
    "@/components/ui/dropdown-menu": { DropdownMenu: empty, DropdownMenuContent: empty, DropdownMenuItem: empty, DropdownMenuTrigger: empty },
    "@/components/ui/confirm-dialog": { ConfirmDialog: empty },
    "@/components/ui/sheet": { Sheet: empty, SheetContent: empty, SheetDescription: empty, SheetTitle: empty },
    "@/components/shell/viewer-session": moduleViewer(),
    "@/lib/use-current-visit": { useCurrentVisit },
    "@/lib/viewer-toast": { viewerToast: () => ({}) },
    "@/lib/utils": { cn: (...values: unknown[]) => values.filter(Boolean).join(" "), getErrorMessage: String },
    "./page-map": { pageRows, personalPageRows, standaloneHref },
    "./built-in-pages": { AddablePages: empty, AddedPages: empty },
    "./point-row": { PointRow: empty },
    "./recipe-github": { GithubConnections: empty },
    "./recipe-modules": { CanonModules: empty, InstallModuleSheet: empty, InstalledModules: empty },
    "./recipe-packages": { InstallSheet: empty, UpgradeSheet: empty, permissionLines: () => [] },
    "./personal-versions": { VersionPromotion: empty },
    "./module-page-versions": { ModuleVersionPromotion: empty },
    "./change-sets": { ChangeSets: empty },
    "./recipe-settings": { RecipeSettingsSheet: empty },
  };
  const { outputText } = ts.transpileModule(readFileSync(new URL("../src/app/dashboard/customization/page.tsx", import.meta.url), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const exports: { default?: () => ReactNode } = {};
  // Browse is the default tab; the Applied tab opens from ?tab=applied.
  runInNewContext(outputText, { exports, URLSearchParams, window: { location: { search: "?tab=applied" } }, require: (id: string) => (Object.hasOwn(stubs, id) ? stubs[id] : require(id)) });
  const html = renderToStaticMarkup(createElement(exports.default!));
  assert.match(html, /<h1>Customization<\/h1>/);
  assert.match(html, /role="tab" aria-selected="true"[^>]*>Your workspace</);
  // The layers stack from the person's own changes down to Canon's defaults; a rep sees no teammates' layer.
  assert.match(html, /aria-label="Your changes"[\s\S]*aria-label="Modules"[\s\S]*aria-label="Workspace changes"[\s\S]*aria-label="Canon&#x27;s defaults"/);
  assert.doesNotMatch(html, /Teammates&#x27; changes/);
  assert.match(html, /<a href="\/dashboard\/deals">Opportunities<\/a><span[^>]*><span[^>]*>Deal page: Enterprise multi-touch deal<\/span>/);
  assert.match(html, /12 pages as Canon ships them/);
  assert.match(html, /href="\/dashboard\/p\/open-deals"[^>]*>Open deals/);
  assert.match(html, /href="\/dashboard\/p\/open-deals\?customize=1"[^>]*>Edit/);
  assert.match(html, />Delete<\/button>/);
  assert.match(html, /Workspace page · Team views/);
  assert.doesNotMatch(html, /\/dashboard\/p\/hidden|>Remove<\/button>/);
});

test("module rows and install previews render responses from before Canon imports shipped", () => {
  const installed = { moduleId: "@canon/legacy", title: "Legacy module", version: "0.1.0", source: "canon:legacy", enabled: false, nav: null, links: [], pages: 0, upgrade: null, jobs: null };
  const preview = { id: installed.moduleId, title: installed.title, version: installed.version, source: installed.source, author: "Canon", description: "Legacy preview", pinned: { sha: "a".repeat(64) }, nav: null, links: [], collections: [], reads: [], ops: [], calls: [], server: null, installed: null, upgrade: null, canInstall: true };
  let sheet = false, state = 0;
  const children = ({ children }: { children: ReactNode }) => createElement("div", null, children);
  const queries: Record<string, unknown> = {
    me: { _id: "admin", orgId: "org" },
    installed: { canEdit: true, modules: [installed] },
    examples: { examples: [] },
  };
  const stubs: Record<string, unknown> = {
    react: { ...require("react"), useState: (initial: unknown) => [sheet && state++ === 2 ? preview : initial, empty] },
    "next/link": { default: children },
    "convex/react": { useQuery: (q: string) => queries[q] ?? null },
    "@/components/shell/viewer-session": moduleViewer(),
    "@/components/shell/viewer-snapshot": { useViewerSnapshot: () => ({ me: queries.me, mine: {} }) },
    "@/lib/viewer-toast": { viewerToast: () => ({}) },
    "@/lib/module-operations": moduleOperations,
    "./try-on-your-data": { TryOnYourData: empty },
    "@/lib/module-viewer-state": { moduleViewerState },
    "../../../../convex/_generated/api": { api: { modules: { installed: "installed", examples: "examples" }, moduleGrants: {}, moduleDrafts: {}, users: { me: "me" } } },
    "@/components/ui/sheet": { Sheet: children, SheetContent: children, SheetDescription: children, SheetTitle: children },
    "@/lib/utils": { cn: (...values: unknown[]) => values.filter(Boolean).join(" "), getErrorMessage: String },
  };
  const { outputText } = ts.transpileModule(readFileSync(new URL("../src/app/dashboard/customization/recipe-modules.tsx", import.meta.url), "utf8"), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } });
  const exports: Partial<Pick<typeof import("../src/app/dashboard/customization/recipe-modules"), "InstalledModules" | "InstallModuleSheet">> = {};
  runInNewContext(outputText, { exports, require: (id: string) => Object.hasOwn(stubs, id) ? stubs[id] : require(id) });
  const row = renderToStaticMarkup(createElement(exports.InstalledModules!, { onInstall: empty, onBrowse: empty }));
  assert.match(row, /Legacy module/);
  assert.match(row, /Turn on/);
  sheet = true;
  const install = renderToStaticMarkup(createElement(exports.InstallModuleSheet!, { initial: "canon:legacy", onClose: empty }));
  assert.match(install, /Legacy preview/);
  assert.match(install, />Install<\/button>/);
});
