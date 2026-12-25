import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { AUDIENCE_MAX } from "../convex/lib/outbound/audience.ts";
import * as sequencers from "../convex/lib/outbound/sequencers.ts";
import * as backgroundActivity from "../src/lib/background-activity.ts";
import { moduleViewer } from "./support/moduleViewer.ts";

const require = createRequire(import.meta.url);
const empty = () => null;

async function render(summary?: { total: number; withEmail: number; customVariables: string[]; computedAt: number }, uses = { inForce: [] as { label: string }[], history: [] as { label: string }[], incomplete: false, historyTruncated: false }, definedAt = 0) {
  const effects: Array<() => void> = [];
  const actions: string[] = [];
  const stubs: Record<string, unknown> = {
    react: { ...require("react"), useEffect: (effect: () => void) => effects.push(effect) },
    "next/link": { default: empty },
    "convex/react": {
      useQuery: (ref: string) => ref === "list" ? [{ _id: "audience-1", name: "Buyers", summary, definedAt }] : ref === "history" ? [] : ref === "uses" ? uses : {},
      useAction: (ref: string) => async () => { actions.push(ref); return { push: null }; },
      useMutation: () => empty,
    },
    "../../../../convex/_generated/api": { api: {
      audiences: { list: "list", usedIn: "uses", history: "history", sequencerStatus: "status" },
      audienceActions: { preview: "preview", exportCsv: "export", campaigns: "campaigns", push: "push" },
    } },
    "../../../../convex/lib/outbound/sequencers": sequencers,
    "@/components/dashboard": { ViewFrame: ({ children }: { children?: ReactNode }) => children, EmptyState: empty, LoadingRows: () => createElement("div", null, "Loading rows") },
    "@/components/records/audience-related": { AudienceRelated: empty },
    "@/components/icps/suggested-icp": { SuggestedIcp: empty },
    "@/components/records/suggested-audiences": { SuggestedAudiences: empty },
    "@/components/records/audience-actions": { downloadCsv: empty },
    "@/lib/toast": { toast: { error: empty } },
    "@/components/shell/viewer-session": moduleViewer({ action: (args) => { actions.push(`count ${(args as { audienceId: string }).audienceId}`); return summary; } }),
    "@/components/shell/viewer-snapshot": { useViewerSnapshot: () => ({ mine: {} }) },
    "@/lib/background-activity": backgroundActivity,
    "../../../../convex/lib/outbound/audience": { AUDIENCE_MAX },
    "@/lib/viewer-toast": { viewerToast: () => ({ success: assert.fail }) },
    "@/lib/url-state": { useUrlState: () => [{ audience: "" }, empty] },
    "@/lib/utils": { cn: (...values: string[]) => values.join(" "), getErrorMessage: String },
    "@/components/ui/confirm-dialog": { ConfirmDialog: empty },
    "@/components/ui/select": { SelectField: ({ options, value, disabled, "aria-label": label }: { options: { value: string; label: ReactNode }[]; value: string; disabled?: boolean; "aria-label"?: string }) => createElement("button", { type: "button", role: "combobox", "aria-label": label, disabled }, options.find((o) => o.value === value)?.label) },
  };
  const { outputText } = ts.transpileModule(readFileSync(new URL("../src/app/dashboard/audiences/page.tsx", import.meta.url), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const exports: { default?: () => ReactNode } = {};
  runInNewContext(outputText, { exports, setInterval: empty, clearInterval: empty, setTimeout: empty, clearTimeout: empty, require: (id: string) => Object.hasOwn(stubs, id) ? stubs[id] : require(id) });
  const html = renderToStaticMarkup(createElement(exports.default!));
  for (const effect of effects) effect();
  await new Promise((done) => setImmediate(done));
  return { html, actions };
}

test("opening an audience shows its kept count with its age, and counts again only once that is over a minute old", async () => {
  const kept = { total: 1234, withEmail: 1200, customVariables: ["region"] };
  const old = await render({ ...kept, computedAt: Date.now() - 3 * 3_600_000 });
  assert.match(old.html, /1,234 contacts, 1,200 with an email/);
  assert.match(old.html, /region/);
  assert.match(old.html, /Counted 3 h ago/);
  assert.match(old.html, /Counting again/);
  assert.deepEqual(old.actions, ["count audience-1"]);
  const recent = await render({ ...kept, computedAt: Date.now() - 5_000 });
  assert.match(recent.html, /Counted just now.*Count again/);
  assert.deepEqual(recent.actions, []);
});

test("an audience never counted says it is counting and stays usable", async () => {
  const { html, actions } = await render();
  assert.deepEqual(actions, ["count audience-1"]);
  assert.match(html, /Counting…/);
  assert.match(html, /Export CSV/);
  assert.doesNotMatch(html, /Loading rows/);
});

test("a new or edited audience waits for the count its save started, instead of making a second one", async () => {
  const { html, actions } = await render(undefined, undefined, Date.now() - 1_000);
  assert.match(html, /Counting…/);
  assert.deepEqual(actions, []);
});

test("audience usage puts blockers before preserved history", async () => {
  const { html } = await render(undefined, { inForce: [{ label: "An agent route" }], history: [{ label: "CSV export" }], incomplete: false, historyTruncated: true });
  assert.ok(html.indexOf("An agent route") < html.indexOf("CSV export"));
  assert.match(html, /remove these uses before deleting/);
  assert.match(html, /History:/);
  assert.match(html, /Only the most recent uses are shown/);
  assert.ok(html.indexOf("Rename") < html.indexOf(">Delete</button>"));
  assert.ok(html.indexOf("Export CSV") < html.indexOf(">Delete</button>"));
});
