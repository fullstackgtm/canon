import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createViewerSession, type ViewerTransport } from "../src/lib/viewer-session.ts";
import { SAFE_STUBS } from "./support/safeStubs.ts";

type Props = {
  children?: unknown; "aria-label"?: string; "aria-expanded"?: boolean;
  type?: string; checked?: boolean; disabled?: boolean;
  onClick?: () => void; onChange?: () => void; ref?: (input: { indeterminate: boolean }) => void;
};
const compiled = (path: string) => ts.transpileModule(readFileSync(path, "utf8"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const source = compiled("src/components/crm/call-suggestions.tsx"), pickList = compiled("src/components/ui/pick-list.tsx");

function harness() {
  const states: unknown[] = [];
  let index = 0;
  const controls: Props[] = [];
  const jsx = (type: string | ((props: Props) => unknown), props: Props) => {
    if (typeof type === "function") return type(props);
    if (type === "input" || type === "button") controls.push(props);
    return props.children;
  };
  const person = (name: string) => ({ id: name, kind: "contact", values: { name, domain: "example.com" } });
  const company = { id: "company", kind: "account", values: { name: "Example", domain: "other.example" } };
  const group = (title: string, deal: boolean, suggestions: unknown[]) => ({
    key: title, title, at: 1, source: deal ? "deal" : "email", dealStreamId: deal ? title : null, suggestions,
  });
  const people = Array.from({ length: 40 }, (_, i) => person(`Person ${i}`));
  const groups = [
    group("Single", true, [person("Other person"), company]),
    group("Email", false, [person("Email person"), person("Another email person")]),
    group("Main", true, people),
  ];
  const empty = () => null;
  const dismissed: string[][] = [];
  const unexpected = async (): Promise<never> => assert.fail("Unexpected request");
  const { session } = createViewerSession({
    action: unexpected, query: unexpected,
    mutation: (async (_ref: unknown, { ids }: { ids: string[] }) => { dismissed.push(Array.from(ids)); }) as ViewerTransport["mutation"],
  });
  const modules: Record<string, unknown> = {
    ...SAFE_STUBS,
    react: {
      useMemo: (fn: () => unknown) => fn(),
      useState: (initial: unknown) => {
        const i = index++;
        if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
        return [states[i], (next: unknown) => { states[i] = typeof next === "function" ? next(states[i]) : next; }];
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "convex/react": {
      useQuery: () => ({ groups }),
    },
    "../../../convex/_generated/api": { api: { callSuggestions: {}, stageSuggestions: {} } },
    "@/components/integration-gate": { IntegrationGate: empty },
    "next/link": { default: empty },
    "../../../convex/lib/objects/cellFormats": {}, "./conversations": {}, "./deal-gaps": { ProposalEvidence: empty },
    "@/components/records/record-target": { recordHref: empty },
    "@/components/records/record-context": { announceDealStage: empty },
    "@/components/shell/viewer-session": { useViewerSession: () => session },
    "@/lib/viewer-toast": { viewerToast: () => ({ success: empty, error: assert.fail }) }, "@/lib/utils": { cn: empty },
    "lucide-react": new Proxy({}, { get: () => empty }),
  };
  const exports = {} as { CallSuggestions: (props: { kind: string }) => unknown };
  const load = (name: string) => {
    assert.ok(Object.hasOwn(modules, name), name);
    return modules[name];
  };
  runInNewContext(pickList, { exports: modules["@/components/ui/pick-list"] = {}, require: load });
  runInNewContext(source, { exports, require: load });
  const render = () => { index = 0; controls.length = 0; exports.CallSuggestions({ kind: "contact" }); };
  const find = (pattern: RegExp) => controls.find((p) => pattern.test(p["aria-label"] ?? ""));
  const checkbox = (pattern: RegExp) => { const control = find(pattern); assert.ok(control, String(pattern)); return control; };
  render();
  controls.find((p) => p["aria-expanded"] === false)!.onClick!();
  render();
  return { render, controls, find, checkbox, dismissed, people };
}

test("the People review checkbox selects and clears only its deal's filtered recommendations", () => {
  const { render, find, checkbox } = harness();
  const deal = /select all.*main/i;
  assert.equal(checkbox(deal).checked, false);
  assert.equal(find(/select all.*single/i), undefined, "only one suggestion in the People filter");
  assert.equal(find(/select all.*email/i), undefined, "not a deal group");
  checkbox(/^Select Other person$/).onChange!();
  checkbox(/^Select Person 0$/).onChange!();
  render();
  const input = { indeterminate: false };
  checkbox(deal).ref!(input);
  assert.equal(input.indeterminate, true);
  checkbox(deal).onChange!();
  render();
  assert.equal(checkbox(deal).checked, true);
  assert.equal(checkbox(/^Select Person 1$/).checked, true);
  assert.equal(checkbox(/^Select Email person$/).checked, false);
  checkbox(deal).onChange!();
  render();
  assert.equal(checkbox(deal).checked, false);
  assert.equal(checkbox(/^Select Person 0$/).checked, false);
  assert.equal(checkbox(/^Select Other person$/).checked, true);
});

test("deal select-all picks only rows on screen, never rows behind Show more", () => {
  const { render, controls, find, checkbox, dismissed, people } = harness();
  assert.equal(find(/^Select Person 39$/), undefined, "last row is beyond the display limit");
  checkbox(/select all.*main/i).onChange!();
  render();
  const dismiss = controls.find((p) => Array.isArray(p.children) && p.children.includes(" Dismiss selected"));
  assert.ok(dismiss && !dismiss.disabled);
  dismiss.onClick!();
  assert.equal(checkbox(/select all.*main/i).checked, true);
  const visible = people.filter((p) => find(new RegExp(`^Select ${p.id}$`)));
  assert.ok(visible.length > 0 && visible.length < people.length);
  assert.deepEqual(dismissed, [visible.map((p) => p.id)]);
  render();
  assert.equal(checkbox(/select all.*main/i).disabled, true, "while dismissal is in flight");
});

test("rows ticked before a filter reset hides them are not dismissed", () => {
  const { render, controls, find, checkbox, dismissed, people } = harness();
  controls.find((p) => Array.isArray(p.children) && String(p.children[0]).startsWith("Show "))!.onClick!();
  render();
  checkbox(/^Select Person 39$/).onChange!();
  checkbox(/^Select Person 0$/).onChange!();
  render();
  controls.find((p) => (p as { "aria-pressed"?: boolean })["aria-pressed"] === true && p !== undefined)!.onClick!();
  render();
  assert.equal(find(/^Select Person 39$/), undefined, "reset paging hides it again");
  controls.find((p) => Array.isArray(p.children) && p.children.includes(" Dismiss selected"))!.onClick!();
  assert.deepEqual(dismissed, [[people[0].id]]);
});
