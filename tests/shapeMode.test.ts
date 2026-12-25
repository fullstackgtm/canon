import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as layoutTree from "../recipes/layoutTree.ts";
import { apply } from "../recipes/md/edit.ts";
import { parseRecipe } from "../recipes/md/parse.ts";
import * as page from "../recipes/page.ts";
import * as lens from "../src/components/records/shape/lens.ts";

const require = createRequire(import.meta.url);

test("hovering the pencil keeps the page's own sections, so a field someone is typing in stays mounted", () => {
  // What the server hands the editor for a custom object with no saved layout: a page the record doesn't draw at rest.
  const object = "custom_project";
  const added = apply(readFileSync("recipes/canon-base/recipe.md", "utf8"), { op: "addPage", slug: object, title: "Record", record: true });
  assert.ok(!("error" in added));
  const filled = apply(added.markdown, { op: "addSection", object, component: "fields", title: "Details", fields: ["rest"], before: null });
  assert.ok(!("error" in filled));
  let customizing = false;
  const exports: { useShapeMode?: (options: object) => { page: { component: string }[] } } = {};
  const stubs: Record<string, unknown> = {
    "convex/react": { useQuery: () => ({ markdown: filled.markdown, workspaceMarkdown: filled.markdown, hasPersonal: false, layerRevision: 0 }) },
    "../../../../convex/_generated/api": { api: { workspaceRecipes: {} } },
    "../../../../recipes/layoutTree": layoutTree, "../../../../recipes/page": page, "./lens": lens,
    "@/components/shell/viewer-session": { useViewerSession: () => ({}) },
    "@/components/customize/customize-mode": { useCustomizeAdapter: () => {}, useCustomizeEngaged: () => true, useCustomizeMode: () => ({ customizing, workflow: null }), useRecipeEditor: () => ({ parseRecipe }) },
    "@/lib/utils": { cn: String, getErrorMessage: String },
  };
  runInNewContext(ts.transpileModule(readFileSync("src/components/records/shape/shape-mode.tsx", "utf8"), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports, require: (id: string) => stubs[id] ?? require(id) });
  const Page = () => React.createElement(React.Fragment, null, exports.useShapeMode!({ object, base: [{ component: "fieldGrid" }], markdown: null, recipeId: "canon-base", revision: null }).page.map((s) => s.component).join());
  const drawn = () => renderToStaticMarkup(React.createElement(Page));
  assert.equal(drawn(), "fieldGrid");
  customizing = true;
  assert.equal(drawn(), "fields");
});
