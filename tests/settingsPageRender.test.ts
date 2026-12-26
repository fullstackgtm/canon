import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as catalog from "../src/app/dashboard/settings/catalog.ts";

const require = createRequire(import.meta.url);

/** The Settings page as an admin sees it, on a deployment with `features`, in a workspace whose modules call for `needed`. */
function renderSettingsPage(features: Record<string, boolean> = { billing: true, emailLog: true }, needed: string[] = [], selected = "") {
  const stubs: Record<string, unknown> = {
    "next/link": { default: ({ children, ...props }: { children?: ReactNode }) => createElement("a", props, children) },
    "next/navigation": {
      useRouter: () => ({}), usePathname: () => "/dashboard/settings", useSearchParams: () => new URLSearchParams(selected ? { selected } : {}),
    },
    "@/components/dashboard": { ViewFrame: ({ title, secondaryActions, children }: { title: string; secondaryActions?: ReactNode; children: ReactNode }) => createElement("div", null, createElement("h1", null, title), secondaryActions, children) },
    "@/lib/utils": { cn: (...classes: unknown[]) => classes.filter(Boolean).join(" ") },
    "./catalog": catalog,
    "./installed-release": { InstalledReleaseSection: () => null },
    "@/components/shell/install-backups": { InstallBackupsSection: () => null },
    "./settings-ui": {
      useSettingsViewer: () => ({ isAdmin: true, features, needed: (key: string) => needed.includes(key) }),
      useSettingsSummaries: () => Object.fromEntries(catalog.SETTINGS_AREAS.map((area) => [area.key, { value: "Ready", facts: [] }])),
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

const rows = (html: string) => [...html.matchAll(/data-testid="settings-row-(\w+)"/g)].map((m) => m[1]);
const pages = (html: string) => [...html.matchAll(/data-testid="settings-page-(\w+)"/g)].map((m) => m[1]);

test("settings is five areas, each opening its pages from the rail, with nothing tucked in a drawer", () => {
  const html = renderSettingsPage();
  assert.deepEqual(rows(html), ["workspace", "team", "billing", "integrations", "agents"]);
  assert.match(html, /data-testid="settings-rail"/);
  assert.match(html, /href="\/dashboard\/settings\/workspace"/);
  assert.doesNotMatch(html, /More settings|More tools/);
  // Every page keeps the address links to it already use, and belongs to exactly one area.
  assert.deepEqual(catalog.SETTINGS.map((page) => page.key).sort(), [...new Set(catalog.SETTINGS.map((page) => page.key))].sort());
  for (const href of ["/dashboard/settings/team", "/dashboard/settings/targets", "/dashboard/settings/billing", "/dashboard/settings/email-logging", "/dashboard/settings/webhooks", "/dashboard/cli-auth"]) {
    assert.ok(catalog.SETTINGS.some((page) => page.href === href), `${href} is still a settings page`);
  }
});

test("a page only a module needs joins its area when one calls for it, and admin pages stay with admins", () => {
  // A link written when the page was its own row still selects its area.
  assert.deepEqual(pages(renderSettingsPage(undefined, [], "emailLog")), ["connections", "providers", "emailLog"]);
  assert.deepEqual(pages(renderSettingsPage(undefined, ["feeds", "outbound"], "integrations")), ["connections", "providers", "emailLog", "feeds", "outbound"]);
  assert.deepEqual(pages(renderSettingsPage(undefined, [], "workspace")), ["workspace", "data"]);
  assert.deepEqual(pages(renderSettingsPage(undefined, ["targets"], "targets")), ["workspace", "targets", "data"]);
  const rep = { isAdmin: false, features: { billing: true, emailLog: true }, needed: () => false };
  assert.deepEqual(catalog.SETTINGS_AREAS.map((area) => catalog.visibleTabs(area, rep).map((page) => page.key)), [["workspace"], ["team"], ["billing"], ["connections", "providers", "emailLog"], ["approvals"]]);
});

test("settings hides billing when the billing integration is unavailable and shows it when enabled", () => {
  assert.doesNotMatch(renderSettingsPage({ billing: false }), /data-testid="settings-row-billing"/);
  assert.match(renderSettingsPage({ billing: true }), /data-testid="settings-row-billing"/);
});


test("recording is absent from settings and old tabs reach the working Dialer", () => {
  assert.equal(catalog.isSettingsKey("recording"), false);
  assert.equal(catalog.legacyTabHref("recording", new URLSearchParams()), "/dashboard/integrations/dialer");
});
