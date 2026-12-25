import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { CustomizeAdapter } from "../src/components/customize/customize-mode.tsx";
import type { PageVersions } from "../src/components/customize/page-versions.tsx";
import { scopeTierLabel, scopedAskQuestion, suggestScopeTier } from "../src/components/customize/scope-tier.ts";
import { methodBadge, railHasContent, recordRail } from "../src/components/records/record-actions.ts";
import type { ActionMethod } from "../recipes/methodActions.ts";

const tierOf = (text: string, hasRecord = true) => suggestScopeTier(text, hasRecord)?.tier ?? null;

test("the pencil suggests a workspace or record tier only for requests that reach past the page", () => {
  for (const text of [
    "When a deal moves to Closed Won, create a renewal task", "every time a new lead comes in assign it to Sam",
    "add an automation that pings Slack", "create a field for renewal date", "new field: churn risk",
    "pin the amount for everyone", "change the workspace nav", "make a renewals page and when a deal closes add it there",
  ]) assert.equal(tierOf(text), "workspace", text);
  for (const text of [
    "set Jane Doe as champion", "add Priya as the economic buyer", "remove Bob from the deal", "find email", "find their phone",
    "find people at this company", "log a call with the CFO", "log a note: budget approved", "merge this with Acme Inc", "regenerate deal state",
  ]) assert.equal(tierOf(text), "record", text);
  // Ordinary layout edits stay on the page.
  for (const text of [
    "", "move the amount up", "add the industry field to the summary", "make the rule section bigger", "merge these two sections",
    "show the champion in the header", "hide the stage path",
  ]) assert.equal(tierOf(text), null, text);
  // No record on screen: a record action is not suggested, a workspace one still is.
  assert.equal(tierOf("set Jane as champion", false), null);
  assert.equal(tierOf("when a deal closes, set the champion", false), "workspace");
  assert.equal(tierOf("when a deal closes, set the champion", true), "workspace");
});

test("the scope chip names the record and who must approve, and the handoff carries the scope to Ask Canon", () => {
  const record = { object: "deal", id: "canonEntities:d1", title: "Northstar renewal", label: "Deal" };
  assert.equal(scopeTierLabel("page", {}), "This page · only you");
  assert.equal(scopeTierLabel("record", { record }), "This record · Northstar renewal");
  assert.equal(scopeTierLabel("workspace", { admin: false }), "Workspace · needs admin");
  assert.equal(scopeTierLabel("workspace", { admin: true }), "Workspace");
  assert.match(scopedAskQuestion("record", " set Jane as champion ", { record }), /^On this deal "Northstar renewal" \(object deal, id canonEntities:d1\).*canon_call\): set Jane as champion$/);
  assert.match(scopedAskQuestion("workspace", "add a field", { admin: false }), /not an admin, so propose it/);
});

const method = (over: Partial<ActionMethod>): ActionMethod => ({
  name: "logActivity", label: "Log activity", description: "", target: "record", kind: "write", latency: "sync", risk: "safe", allowed: true, args: {}, source: "core", ...over,
});
const rule = (id: string, object: string, kind: string, status = "active") => ({ id, name: id, object, status, trigger: { kind } });

test("the Actions & rules rail lists runnable methods and manual rules apart from the object's automatic rules", () => {
  const methods = [
    method({ name: "logActivity" }),
    method({ name: "regenerateState", latency: "job" }),
    method({ name: "rule_r1", label: "Hand off", source: "rule" }),
    method({ name: "setRole", allowed: false }),
    method({ name: "roles", kind: "read" }),
    method({ name: "bulkThing", target: "object" }),
    method({ name: "nested", args: { required: ["x"], properties: { x: { type: "object" } } } }),
  ];
  const rules = [rule("r1", "deal", "manual"), rule("r2", "deal", "record_changed"), rule("r3", "deal", "schedule", "paused"), rule("r4", "account", "record_changed"), rule("r5", "deal", "record_created", "draft")];
  const rail = recordRail("deal", methods, rules);
  assert.deepEqual(rail.actions.map((m) => m.name), ["logActivity", "regenerateState", "rule_r1"]);
  assert.deepEqual(rail.actions.map(methodBadge), ["core · sync", "core · job", "manual rule"]);
  assert.deepEqual(rail.automatic?.map((r) => r.id), ["r2", "r3"]);
  // automations.list answers null for anyone but an admin: their rail hides the When… list and still offers actions.
  const member = recordRail("deal", methods, null);
  assert.equal(member.automatic, null);
  assert.ok(railHasContent(member));
  // An archived record runs nothing; nothing to run and no rules hides the rail.
  assert.deepEqual(recordRail("deal", methods, rules, { deleted: true }).actions, []);
  assert.equal(railHasContent(recordRail("deal", [], null)), false);
  assert.equal(railHasContent(recordRail("deal", [], [rule("r2", "deal", "record_changed")])), true);
});

test("the pencil tray's Page versions shelf switches with pills and deletes as its own step, with no raw select", () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.doesNotMatch(source("../src/components/customize/customize-mode.tsx"), /<select|Use the workspace page/);
  const require = createRequire(import.meta.url);
  const { outputText } = ts.transpileModule(source("../src/components/customize/page-versions.tsx"), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } });
  const exports: Partial<typeof import("../src/components/customize/page-versions")> = {};
  const stubs: Record<string, unknown> = { "@/lib/utils": { cn: (...values: unknown[]) => values.filter(Boolean).join(" ") } };
  runInNewContext(outputText, { exports, require: (id: string) => (Object.hasOwn(stubs, id) ? stubs[id] : require(id)) });
  const versionsOf = (overrides: Partial<PageVersions>): PageVersions => ({
    hasPersonal: true, active: "personal", canEditWorkspace: false, switchable: true, selectVersion: () => {}, ...overrides,
  });
  const shelf = (versions?: Partial<PageVersions>, conflict = false) => renderToStaticMarkup(createElement(exports.PageVersionsShelf!, {
    versions: versions && versionsOf(versions), conflict }));
  const radios = (html: string) => [...html.matchAll(/role="radio" aria-checked="(true|false)" data-version="(\w+)"/g)].map((m) => `${m[2]}:${m[1]}`);

  const admin = shelf({ canEditWorkspace: true, promote: () => {}, deletePersonal: () => {} });
  assert.match(admin, /Page versions[\s\S]*Viewing your version/);
  assert.deepEqual(radios(admin), ["personal:true", "workspace:false"]);
  // Deleting sits outside the switcher, apart from choosing Workspace.
  const switcher = /<div role="radiogroup"[^]*?<\/div>/.exec(admin)![0];
  assert.doesNotMatch(switcher, /Delete|Promote/);
  assert.match(admin.slice(admin.indexOf(switcher) + switcher.length), />Promote to workspace<\/button><button[^>]*>Delete my version<\/button>/);

  // A member who set their version aside sees their role's page; theirs waits on the shelf, still deletable.
  const aside = shelf({ active: "workspace", roleLabel: "Rep", deletePersonal: () => {} });
  assert.deepEqual(radios(aside), ["personal:false", "workspace:true"]);
  assert.match(aside, /Viewing Rep version/);
  assert.match(aside, /Your version<span[^>]*>Saved<\/span>/);
  assert.match(aside, />Rep · Workspace<\/button>/);
  assert.match(aside, />Delete my version<\/button>/);
  assert.doesNotMatch(aside, /Promote to workspace|<select/);

  assert.match(shelf({ hasPersonal: false, active: "personal" }, true), /The workspace page changed/);
  assert.equal(shelf({ hasPersonal: false, active: "personal" }), "", "a member with no version of this page sees no shelf");
  assert.equal(shelf(undefined), "");

  const noPersonal = { hasPersonal: false, roleLabel: null, canEditWorkspace: true };
  assert.equal(exports.showVersionShelf!(versionsOf(noPersonal), false), false, "admin access alone does not show the shelf");
  assert.equal(shelf(noPersonal), "");

  const roleOnly = shelf({ ...noPersonal, roleLabel: "Rep" });
  assert.match(roleOnly, /Page versions[\s\S]*Viewing Rep version/);
  assert.deepEqual(radios(roleOnly), []);
});

test("the Pencil save bar offers a first workspace save only for an admin editing the workspace page", () => {
  const source = readFileSync(new URL("../src/components/customize/customize-panel.tsx", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source + "\nexport { SaveBar };", {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const require = createRequire(import.meta.url);
  const imports = new Set(["react", "react/jsx-runtime", "lucide-react"]);
  const exports: { SaveBar?: ComponentType<{ adapter: CustomizeAdapter }> } = {};
  runInNewContext(outputText, {
    exports,
    require: (id: string) => imports.has(id) ? require(id) : id === "@/lib/utils" ? { cn: () => "" } : {},
  });
  const noop = () => {};
  const saveBar = (canEditWorkspace: boolean, roleLabel: string | null) => renderToStaticMarkup(createElement(exports.SaveBar!, {
    adapter: {
      object: "deal", label: "Deal page", kept: 1, pending: false, jobs: [], saved: null, describe: () => null,
      submit: noop, undo: noop, reset: noop, save: noop,
      versions: { canEditWorkspace, roleLabel, hasPersonal: false, active: "personal", switchable: true, selectVersion: noop },
    },
  }));

  assert.match(saveBar(true, null), />For everyone<\/button>/);
  for (const html of [saveBar(true, "Rep"), saveBar(false, null)]) {
    assert.match(html, /Save just for me/);
    assert.doesNotMatch(html, /for everyone/i);
  }
});

test("a direct section edit beside a set-aside version lands on that saved version, not on a copy of the workspace page", async () => {
  const { FIRST_PARTY_MARKDOWN } = await import("../recipes/_bundles.generated.ts");
  const { apply } = await import("../recipes/md/edit.ts");
  const { pageOf } = await import("../recipes/kernel.ts");
  const { parseRecipe } = await import("../recipes/md/parse.ts");
  const { sectionIn } = await import("../src/components/records/shape/edit-base.ts");
  const workspace = FIRST_PARTY_MARKDOWN["canon-base"];
  const shown = pageOf(parseRecipe(workspace).recipe, "account");
  const history = shown.find((s) => s.component === "history")!;
  // The saved version folded another section; the member now folds History from the toolbar.
  const other = shown.find((s) => s.component !== "history" && !s.collapsed)!;
  const mine = apply(workspace, { op: "setCollapsed", object: "account", section: { component: other.component }, collapsed: true });
  assert.ok("markdown" in mine);
  const saved = mine.markdown;
  const ref = sectionIn(saved, "account", history, history.title ?? "History");
  assert.deepEqual(ref, { component: "history", nth: 0 });
  const edited = apply(saved, { op: "setCollapsed", object: "account", section: ref!, collapsed: true });
  assert.ok("markdown" in edited);
  const after = pageOf(parseRecipe(edited.markdown).recipe, "account");
  assert.deepEqual([after.find((s) => s.component === "history")?.collapsed, after.find((s) => s.component === other.component)?.collapsed], [true, true],
    "the edit lands and the saved version's own change survives");
  assert.equal(sectionIn(saved, "account", { ...history, component: "nope" as never }, "Nope"), null);
});
