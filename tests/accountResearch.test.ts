import { TITLE_EVIDENCE } from "../convex/lib/tam/investigation.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { anyApi, getFunctionName, type FunctionReference } from "convex/server";
import { parseHTML } from "linkedom";
import ts from "typescript";
import { createViewerSession, type ViewerTransport } from "../src/lib/viewer-session.ts";

const { window, document } = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { act, createElement, StrictMode } = await import("react");
const deadline = await import("../src/lib/use-deadline.ts");
const require = createRequire(import.meta.url);

test("account panels use only cache actions on mount, after a failed load and while polling", async (t) => {
  const accountId = "acc_1", domain = "works.example";
  const research: unknown[] = [];
  let oldBackend = true, reading = false;
  const cache = async () => {
    if (oldBackend) throw new Error("Function missing");
    return { domain, canResearch: !reading, reading, facts: null, systems: null };
  };
  const readWebsite = async (args: unknown) => {
    research.push(["website", structuredClone(args)]);
    reading = true;
    return cache();
  };
  const checkSystems = async (args: unknown) => {
    research.push(["systems", structuredClone(args)]);
    throw new Error("Request interrupted");
  };
  const resolveAction = (ref: FunctionReference<"action">) => {
    const name = getFunctionName(ref);
    if (name.endsWith(":cachedForAccount")) return cache;
    if (name === "companyWebFacts:researchForAccount") return readWebsite;
    if (name === "companySystems:researchForAccount") return checkSystems;
    return async () => { research.push(name); throw new Error("Legacy action starts research"); };
  };
  const unexpected = async (): Promise<never> => assert.fail("Unexpected request");
  const { session } = createViewerSession({
    query: unexpected, mutation: unexpected,
    action: ((ref, args) => resolveAction(ref)(args)) as ViewerTransport["action"],
  });
  const timers = new Set<() => void>();
  function load(file: string) {
    const path = new URL(`../src/components/crm/${file}`, import.meta.url);
    const source = readFileSync(path, "utf8");
    const { outputText } = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports: Record<string, React.ComponentType<{ accountId: string }>> = {};
    runInNewContext(outputText, { exports, URL, setTimeout: (fn: () => void) => { timers.add(fn); return fn; }, clearTimeout: (fn: () => void) => timers.delete(fn), require: (id: string) => {
      if (id === "react" || id === "react/jsx-runtime") return require(id);
      if (id === "@/components/shell/viewer-session") return { useViewerSession: () => session };
      if (id === "@/lib/use-deadline") return deadline;
      if (id === "../../../convex/_generated/api") return { api: anyApi };
      if (id === "../../../convex/lib/tam/investigation") return { TITLE_EVIDENCE };
      if (id === "./company-people") return { CompanyPeople: () => null };
      if (id.startsWith("./")) return load(id + (existsSync(new URL(id + ".ts", path)) ? ".ts" : ".tsx"));
      return assert.fail(`Unexpected import ${id}`);
    } });
    return exports;
  }
  const container = document.createElement("div");
  const root = createRoot(container as never);
  t.after(() => act(async () => { root.unmount(); }));
  const web = load("company-web-facts.tsx").CompanyWebFacts;
  const crm = load("company-systems.tsx").CompanySystems;
  await act(async () => { root.render(createElement(StrictMode, null, createElement(web, { accountId }), createElement(crm, { accountId }))); });
  assert.deepEqual(research, []);
  oldBackend = false;
  const retries = container.querySelectorAll("button");
  assert.equal(retries.length, 2);
  await act(async () => { for (const retry of retries) retry.click(); });
  assert.deepEqual(research, []);
  const buttons = container.querySelectorAll("button");
  assert.equal(buttons.length, 2);
  await act(async () => { buttons[0].click(); buttons[0].click(); });
  const request = { accountId, expectedDomain: domain };
  assert.deepEqual(research, [["website", request]]);
  assert.equal(timers.size, 1);
  reading = false;
  await act(async () => { for (const timer of [...timers]) { timers.delete(timer); timer(); } });
  assert.equal(timers.size, 0);
  assert.equal(research.length, 1);
  await act(async () => { buttons[1].click(); buttons[1].click(); });
  assert.deepEqual(research, [["website", request], ["systems", request]]);
  await act(async () => { container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(); });
  assert.equal(research.length, 2);
});
