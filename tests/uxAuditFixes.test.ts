import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { buildStartingPlan } from "../convex/lib/startingPlan.ts";
import { matchPage, moduleSlug, pagesOf, parseModuleManifest } from "../modules/kernel/manifest.ts";
import { emptySpec } from "../convex/lib/icps.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { SAFE_STUBS } from "./support/safeStubs.ts";

const require = createRequire(import.meta.url);
const childrenOnly = ({ children }: { children?: ReactNode }) => children;

function loadTsx<T extends Record<string, unknown>>(relPath: string, stubs: Record<string, unknown>): T {
  const source = readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const exports = {} as T;
  runInNewContext(outputText, {
    exports,
    process: { env: {} },
    require: (id: string) => (Object.hasOwn(stubs, id) ? stubs[id] : Object.hasOwn(SAFE_STUBS, id) ? SAFE_STUBS[id] : require(id)),
  });
  return exports;
}

const linkStub = {
  default: ({ children, ...props }: { children?: ReactNode }) => createElement("a", props, children),
};

test("Integrations -> Dialer links to /dashboard/m/dialer/dialer", () => {
  const mod = loadTsx<{ default: () => ReactNode }>("src/app/dashboard/integrations/dialer/page.tsx", {
    "next/link": linkStub,
    "@/components/salesforce-sync/ui": { Panel: childrenOnly },
    "../integration-ui": { IntegrationPage: childrenOnly },
    "../dialer-card": { DialerControls: () => null },
  });
  const html = renderToStaticMarkup(createElement(mod.default));
  const parsed = parseModuleManifest(JSON.parse(readFileSync("modules/examples/dialer/module.json", "utf8")));
  assert.ok(parsed.ok);
  const hit = matchPage(pagesOf(parsed.manifest), ["dialer"]);
  assert.ok(hit);
  assert.ok(html.includes(`href="/dashboard/m/${moduleSlug(parsed.manifest.id)}/${hit.page.path}"`));
  assert.doesNotMatch(html, /href="\/dashboard\/dialer"/);
});

const env: Record<string, string> = { CANON_AUTH: "local", TOKEN_ENCRYPTION_KEY: "fixture", CANON_SERVICE_JWT_ISSUER: "fixture", CANON_SERVICE_JWKS: "fixture" };
const handlers = loadConvex(["onboarding.ts", "records.ts", "apiIdempotency.ts", "csvImports.ts", "researchAgents.ts", "staging.ts"], {}, {
  process: { env },
});
const onboarding = handlers["onboarding.ts"];
const owner = { _id: "owner", clerkUserId: "owner", isActive: true, orgId: "org", role: "admin", name: "Owner", email: "owner@example.test" };
const startingPlan = buildStartingPlan({ answers: { crm: "salesforce", sellers: "11-49" }, segmentId: "clinics" });

function workspace(role = "admin") {
  const db = memoryDb({ organizations: [{ _id: "org" }], users: [{ ...owner, role }] });
  const invoke = (ref: unknown, args: unknown): Promise<unknown> => {
    const [, file, name] = String(ref).split(".");
    return handlers[file + ".ts"][name].handler(ctx, args);
  };
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) }, runQuery: invoke, runMutation: invoke, scheduler: { runAfter: async () => "job" } };
  return ctx;
}

const { checklistSteps } = loadTsx<Pick<typeof import("../src/hooks/use-onboarding-steps.ts"), "checklistSteps">>("src/hooks/use-onboarding-steps.ts", {
  "@/components/shell/use-nav-sections": {},
  "@/lib/use-optional-query": {},
  "@/lib/authMode": { LOCAL_AUTH: true },
  "../../convex/_generated/api": {},
});

async function checklist(ctx: ReturnType<typeof workspace>, hidden: string[] = []) {
  const items = ["accounts", "icps", "fields", "automations", "integrations", "settings", "cli-auth"]
    .filter((id) => !hidden.includes(id)).map((id) => ({ id, href: "/dashboard/" + id }));
  const steps = await onboarding.getSteps.handler(ctx, {});
  const unmarked = steps.some((step: { id: string; done: boolean }) => step.id === "add_records" && !step.done);
  const hasAccounts = unmarked && (await handlers["records.ts"].count.handler(ctx, { filter: {} })).total > 0;
  const offered = checklistSteps({ steps, items, hasAccounts });
  const path = offered.filter((step) => !step.optional);
  assert.ok(path.length <= 3, `setup is three steps at most, not ${path.map((step) => step.id)}`);
  return offered;
}
/** Every step the server knows for this member, also those no page lists. */
const known = (ctx: ReturnType<typeof workspace>): Promise<{ id: string; done: boolean; skippable: boolean }[]> => onboarding.getSteps.handler(ctx, {});

test("checklist writes refuse preview and unauthorized members and mark only the active workspace once", async () => {
  const ctx = workspace();
  const { db } = ctx;
  await db.insert("organizations", { _id: "active", clerkOrgId: "selected", startingPlan });
  await db.insert("orgMemberships", { _id: "membership", orgId: "active", userId: "owner", isActive: true, role: "admin" });
  ctx.auth.getUserIdentity = async () => ({ subject: "owner", org_id: "selected" });
  await db.insert("chatgptAuth", { userId: "owner", status: "connected" });
  const preview = await db.insert("accessPreviews", { orgId: "active", userId: "owner", asUserId: "former", expiresAt: Date.now() + 60_000 });
  const skip = () => onboarding.skipStep.handler(ctx, { stepId: "invite_team" });
  const complete = () => onboarding.completePlanTask.handler(ctx, { stepId: "watch_signals" });
  assert.equal((await checklist(ctx)).length, 0);
  await assert.rejects(skip, /preview/);
  await assert.rejects(complete, /preview/);
  await db.delete(preview);
  await db.patch("membership", { role: "manager" });
  assert.ok(!(await known(ctx)).some((step) => ["invite_team", "watch_signals"].includes(step.id)));
  await assert.rejects(skip);
  await assert.rejects(complete);
  await db.patch("membership", { role: "rep" });
  assert.equal((await checklist(ctx)).length, 0);
  await assert.rejects(() => onboarding.skipStep.handler(ctx, { stepId: "send_email" }));
  await db.patch("membership", { role: "admin" });
  await assert.rejects(onboarding.skipStep.handler(ctx, { stepId: "triage_tam" }));
  await assert.rejects(onboarding.completePlanTask.handler(ctx, { stepId: "add_records" }));
  assert.equal(db.rows("orgOnboardingSteps").length, 0);
  for (let i = 0; i < 10; i++) await db.insert("orgOnboardingSteps", { orgId: "active", stepId: "legacy-" + i });
  for (const write of [skip, complete, skip, complete]) await write();
  assert.deepEqual(db.rows("orgOnboardingSteps").slice(10).map((row) => [row.orgId, row.stepId]), [
    ["active", "invite_team"], ["active", "watch_signals"],
  ]);
  const steps = await known(ctx);
  assert.ok(steps.find((step) => step.id === "watch_signals")?.done);
  assert.ok(steps.find((step) => step.id === "invite_team")?.done);
});

test("where companies can be searched for, or an admin can turn that on, setup asks who they sell to and then opens that search", async (t) => {
  t.after(() => { delete env.TREG_TOKEN; env.TOKEN_ENCRYPTION_KEY = "fixture"; });
  for (const key of ["fixture", undefined]) {
    if (key) env.TREG_TOKEN = key; else delete env.TREG_TOKEN;
    const ctx = workspace();
    const next = async () => (await checklist(ctx)).find((step) => !step.optional && !step.done);
    assert.deepEqual([(await next())?.label, (await next())?.href], ["Say who you sell to", "/dashboard/icps"]);
    await ctx.db.insert("icps", { _id: "clinics", orgId: "org", name: "Clinics", active: true, spec: emptySpec() });
    assert.deepEqual([(await next())?.label, (await next())?.href], ["Find your first companies and buyers", "/dashboard/accounts?fill=clinics"]);
    // A manager can't save the key but can search on a ChatGPT plan. With neither to be had they start from what they know.
    await ctx.db.patch("owner", { role: "manager" });
    assert.equal((await next())?.href, "/dashboard/accounts?fill=clinics");
    delete env.TOKEN_ENCRYPTION_KEY;
    assert.equal((await next())?.href, key ? "/dashboard/accounts?fill=clinics" : "/dashboard/accounts?fill=new");
    env.TOKEN_ENCRYPTION_KEY = "fixture";
  }
  // Someone leaving a CRM Canon doesn't connect to brings its files in first.
  const moving = workspace();
  await moving.db.insert("icps", { _id: "clinics", orgId: "org", name: "Clinics", active: true, spec: emptySpec() });
  await moving.db.patch("org", { startingPlan: buildStartingPlan({ answers: { crm: "other", sellers: "3-10" } }) });
  const first = (await checklist(moving)).find((step) => !step.skippable && !step.done);
  assert.deepEqual([first?.label, first?.href, first?.completable], ["Bring in your CRM's files", "/dashboard/integrations/move", false]);
  const typed = (await checklist(moving, ["integrations"])).find((step) => step.id === "add_records");
  assert.notEqual(typed?.label, first?.label, "it says so only where the files can be brought in");
  assert.ok(typed?.href?.startsWith("/dashboard/accounts?"));
});

test("a core workspace offers only usable record entry paths and needs no research provider", async (t) => {
  delete env.TOKEN_ENCRYPTION_KEY; // No ChatGPT plan can be connected here.
  t.after(() => { env.TOKEN_ENCRYPTION_KEY = "fixture"; });
  const ctx = workspace();
  await ctx.db.patch("owner", { role: "manager" });
  const next = (await checklist(ctx)).find((step) => !step.skippable && !step.done);
  assert.equal(next?.id, "add_records");
  assert.equal(next?.href, "/dashboard/accounts?fill=new", "it opens the box to add one in");
  await ctx.db.patch("owner", { role: "admin" });
  const steps = await known(ctx);
  assert.ok(!steps.some((step) => step.id === "research_accounts"));
  assert.ok(!next?.completable);
  await assert.rejects(onboarding.skipStep.handler(ctx, { stepId: "research_accounts" }));
  await onboarding.skipStep.handler(ctx, { stepId: "connect_agent" });
  assert.ok((await known(ctx)).find((step) => step.id === "connect_agent")?.done);
  await ctx.db.patch("owner", { role: "manager" });
  const rule = await ctx.db.insert("rolePermissions", { orgId: "org", role: "manager", rules: [{ object: "account", create: false }] });
  const entry = async () => {
    const step = (await onboarding.getSteps.handler(ctx, {})).find((s: { id: string }) => s.id === "add_records");
    return step && { manual: step.entry.manual, csv: step.entry.csv };
  };
  assert.deepEqual(await entry(), { manual: false, csv: true });
  await ctx.db.patch(rule, { rules: [{ object: "account", visibility: "own" }] });
  assert.deepEqual(await entry(), { manual: true, csv: false });
  await ctx.db.patch(rule, { rules: [{ object: "account", visibility: "own", fields: [{ apiName: "domain", level: "readOnly" }] }] });
  assert.equal(await entry(), undefined);
});

test("single account and CSV writes earn durable workspace progress only after an account is saved", async () => {
  const values = { name: "Atlas", domain: "atlas.example" };
  for (const source of ["manual", "csv"]) {
    const ctx = workspace();
    const saved = async () => (await checklist(ctx)).find((step) => step.id === "add_records")?.done;
    const write = (empty: boolean) => source === "manual"
      ? handlers["records.ts"].upsert.handler(ctx, { object: "account", accounts: empty ? [] : [values], idempotencyKey: "first" })
      : handlers["csvImports.ts"].writeBatch.handler(ctx, {
        orgId: "org", userId: "owner", object: "account", importId: "first",
        rows: empty ? [] : [{ row: 2, kind: "create", key: values.domain, values }],
      });
    if (source === "manual") await assert.rejects(write(true));
    else await write(true);
    assert.equal(await saved(), false);
    await write(false);
    await write(false);
    const table = source === "manual" ? "fakeRecordAccounts" : "canonEntities";
    assert.equal(ctx.db.rows(table).length, 1);
    if (source === "manual") {
      // A register-only account from before onboarding tracked writes.
      await ctx.db.delete(ctx.db.rows("orgOnboardingSteps")[0]._id);
      assert.equal(await saved(), true);
      assert.equal(ctx.db.rows("orgOnboardingSteps").length, 0);
      await write(false);
    }
    await ctx.db.delete(ctx.db.rows(table)[0]._id);
    assert.equal(await saved(), true);
    assert.equal(ctx.db.rows("orgOnboardingSteps").length, 1);
  }
});

test("a saved plan still offers the first account until an import actually saves one", async (t) => {
  delete env.TOKEN_ENCRYPTION_KEY; // No ChatGPT plan can be connected here.
  t.after(() => { env.TOKEN_ENCRYPTION_KEY = "fixture"; });
  const ctx = workspace();
  await ctx.db.patch("org", { startingPlan });
  const session = await ctx.db.insert("researchSessions", { claimedByOrgId: "org", importStatus: "failed", importedAccounts: 0 });
  await ctx.db.insert("researchSessions", { claimedByOrgId: "other", importStatus: "done", importedAccounts: 12 });
  await ctx.db.patch("owner", { role: "manager" });
  const next = async () => (await checklist(ctx)).find((step) => !step.done && !step.optional);
  assert.equal((await next())?.id, "add_records");
  await ctx.db.patch(session, { importStatus: "done" });
  assert.equal((await next())?.id, "add_records");
  await ctx.db.patch(session, { importedAccounts: 1 });
  assert.deepEqual([(await next())?.id, (await next())?.href], ["send_email", "/dashboard/accounts?segment=clinics"]);
  assert.ok((await checklist(ctx)).find((step) => step.id === "add_records")?.done, "a finished step stays, ticked");
  assert.deepEqual((await ctx.db.get("org"))?.startingPlan, startingPlan);
});

test("a planned CRM opens and counts only the selected provider and never forwards an arbitrary URL", async () => {
  const ctx = workspace();
  await ctx.db.insert("integrations", { orgId: "org", provider: "hubspot", isActive: true });
  const crm = async (href: string) => {
    const tasks = startingPlan.tasks.map((task) => task.id === "connect_crm" ? { ...task, href } : task);
    await ctx.db.patch("org", { startingPlan: { ...startingPlan, tasks } });
    return (await checklist(ctx)).find((step) => step.id === "connect_crm");
  };
  const salesforce = "/dashboard/integrations?selected=salesforce";
  const hubspot = "/dashboard/integrations?selected=hubspot";
  assert.equal((await crm("/dashboard/integrations"))?.done, false, "an older Salesforce plan still needs Salesforce");
  const selected = await crm(salesforce);
  assert.equal(selected?.href, salesforce);
  assert.equal(selected?.done, false);
  assert.ok(!(await checklist(ctx, ["integrations"])).some((step) => step.id === "connect_crm"));
  const connected = await crm(hubspot);
  assert.equal(connected?.href, hubspot);
  assert.equal(connected?.done, true);
  // Synced companies count as the first accounts. Skipping the CRM instead brings back saying who they sell to.
  const path = async () => (await checklist(ctx)).filter((step) => !step.optional).map((step) => step.id + (step.done ? " done" : "")).join(", ");
  assert.equal(await path(), "connect_crm done, add_records, send_email");
  const synced = await ctx.db.insert("crmAccounts", { orgId: "org", crmId: "1", name: "Atlas", lastSyncAt: 0 });
  assert.equal(await path(), "connect_crm done, add_records, send_email", "a sync that stopped before writing it brought nothing in");
  await ctx.db.patch(synced, { lastSyncAt: 1 });
  assert.equal(await path(), "connect_crm done, add_records done, send_email");
  await ctx.db.delete(synced);
  await crm(salesforce);
  await onboarding.skipStep.handler(ctx, { stepId: "connect_crm" });
  assert.equal(await path(), "review_icp, add_records, send_email");
  await ctx.db.delete(ctx.db.rows("orgOnboardingSteps")[0]._id);
  assert.equal((await crm(salesforce + "&redirect=https://example.test"))?.href, "/dashboard/integrations");
  assert.equal((await crm("https://example.test" + salesforce))?.href, "/dashboard/integrations");
});

test("plan links follow available pages, preserve the segment and count only completed account research and real CRM connections", async () => {
  const ctx = workspace();
  const { db } = ctx;
  await db.patch("org", { startingPlan });
  await db.insert("researchSessions", { claimedByOrgId: "org", importStatus: "done", importedAccounts: 1 });
  await db.insert("integrations", { orgId: "org", provider: "stripe", isActive: true });
  await db.insert("users", { ...owner, _id: "synced", clerkUserId: "salesforce:123" });
  const server = await known(ctx);
  assert.ok(!server.some((step) => step.id === "watch_signals" || step.id === "research_accounts"));
  assert.equal(server.find((step) => step.id === "invite_team")?.done, false);
  const before = await checklist(ctx);
  assert.equal(before.find((step) => !step.optional)?.id, "connect_crm", "the CRM they named comes first");
  assert.equal(before.find((step) => step.id === "send_email")?.href, "/dashboard/accounts?segment=clinics");
  assert.equal(before.find((step) => step.id === "connect_crm")?.done, false);
  await db.insert("integrations", { orgId: "org", provider: "salesforce", isActive: true });
  await db.insert("chatgptAuth", { userId: "owner", status: "connected" });
  const run = { orgId: "org", scope: { entity: "account", filter: {} }, done: 1, answered: 1, status: "running" };
  for (const status of ["failed", "cancelled", "running"]) await db.insert("researchRuns", { ...run, status });
  const contactRun = await db.insert("researchRuns", { ...run, scope: { entity: "contact", scope: { ids: ["person"] } } });
  await handlers["researchAgents.ts"].progressRun.handler(ctx, { runId: contactRun, set: { status: "done" } });
  const unanswered = await db.insert("researchRuns", { ...run, answered: 0, unknown: 1 });
  await handlers["researchAgents.ts"].stopForCredits.handler(ctx, { runId: unanswered, reason: "cap" });
  const steps = await known(ctx);
  const research = steps.find((step) => step.id === "research_accounts");
  assert.equal(research?.skippable, true);
  assert.equal(research?.done, false);
  assert.ok(steps.find((step) => step.id === "connect_crm")?.done);
  assert.ok(!(await checklist(ctx, ["accounts", "fields", "automations", "integrations"])).some((step) => startingPlan.tasks.some((t) => t.id === step.id)));
  const runId = await db.insert("researchRuns", run);
  await handlers["researchAgents.ts"].progressRun.handler(ctx, { runId, set: { status: "done" } });
  await db.delete(runId);
  assert.ok((await known(ctx)).find((step) => step.id === "research_accounts")?.done);
  assert.deepEqual((await db.get("org"))?.startingPlan, startingPlan);
});
