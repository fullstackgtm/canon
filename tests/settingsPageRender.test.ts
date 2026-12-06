import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as catalog from "../src/app/dashboard/settings/catalog.ts";
import { MORE_TOOLS } from "../src/components/shell/nav.ts";

const require = createRequire(import.meta.url);

function renderSettingsPage(features?: Record<string, boolean>, inUse: string[] = []) {
  const stubs: Record<string, unknown> = {
    "next/link": { default: ({ children, ...props }: { children?: ReactNode }) => createElement("a", props, children) },
    "next/navigation": {
      useRouter: () => ({}), usePathname: () => "/dashboard/settings", useSearchParams: () => new URLSearchParams(),
    },
    "@/components/dashboard": { ViewFrame: ({ title, secondaryActions, children }: { title: string; secondaryActions?: ReactNode; children: ReactNode }) => createElement("div", null, createElement("h1", null, title), secondaryActions, children) },
    "@/lib/utils": { cn: (...classes: unknown[]) => classes.filter(Boolean).join(" ") },
    "./catalog": catalog,
    "@/components/shell/use-nav-sections": { useNav: () => ({ tools: { label: "More tools", items: MORE_TOOLS } }) },
    "./settings-ui": {
      useSettingsAccess: () => ({ isAdmin: true, features }),
      useSettingsSummaries: () => Object.fromEntries(catalog.SETTINGS_GROUPS.flatMap((group) =>
        group.items.map((item) => [item.key, { value: "Ready", facts: [], inUse: inUse.includes(item.key) }]),
      )),
    },
  };
  const source = readFileSync(new URL("../src/app/dashboard/settings/page.tsx", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const exports: { default?: () => ReactNode } = {};
  runInNewContext(outputText, {
    exports,
    require: (id: string) => {
      if (Object.hasOwn(stubs, id)) return stubs[id];
      assert.ok(["react", "react/jsx-runtime", "lucide-react"].includes(id), `Unexpected settings dependency: ${id}`);
      return require(id);
    },
  });
  assert.ok(exports.default);
  return renderToStaticMarkup(createElement(exports.default));
}

test("settings renders its areas and detail rail without the relocated-area footer", () => {
  const html = renderSettingsPage();
  assert.match(html, /data-testid="settings-row-workspace"/);
  assert.match(html, /data-testid="settings-rail"/);
  assert.match(html, /href="\/dashboard\/settings\/workspace"/);
  // The tools off the fixed sidebar (2026-12-05) are listed in their own More tools block; the areas and rail stay clear of them.
  const more = html.match(/<nav aria-label="More tools"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(more, "More tools renders");
  for (const item of MORE_TOOLS) assert.ok(more.includes(`href="${item.href}"`), `${item.label} opens from Settings`);
  assert.doesNotMatch(html.replace(more, ""), /href="\/dashboard\/(?:integrations|recipes|agents)(?:[?"#])/);
});

test("a new workspace sees only the essentials; an area joins the list once the workspace uses it", () => {
  const all = { billing: true, emailLog: true };
  const fresh = renderSettingsPage(all);
  const rows = [...fresh.matchAll(/data-testid="settings-row-(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(rows, ["workspace", "team", "billing"]);
  const tucked = catalog.SETTINGS.length - rows.length;
  assert.match(fresh, new RegExp(`More settings \\(${tucked}\\)`));
  assert.doesNotMatch(fresh, /settings-row-pipelines/, "pipelines live on Customization");
  const used = renderSettingsPage(all, ["webhooks"]);
  assert.match(used, /data-testid="settings-row-webhooks"/);
  assert.match(used, new RegExp(`More settings \\(${tucked - 1}\\)`));
});

test("settings hides billing when the billing integration is unavailable and shows it when enabled", () => {
  assert.doesNotMatch(renderSettingsPage({ billing: false }), /data-testid="settings-row-billing"/);
  assert.match(renderSettingsPage({ billing: true }), /data-testid="settings-row-billing"/);
});


test("recording is absent from settings and old tabs reach the working Dialer", () => {
  assert.equal(catalog.isSettingsKey("recording"), false);
  assert.equal(catalog.legacyTabHref("recording", new URLSearchParams()), "/dashboard/integrations/dialer");
});
