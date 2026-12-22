import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { MICRO } from "../convex/lib/creditPacks.ts";
import { acceptable, onTarget, paidProvider } from "../convex/lib/paidProviders.ts";

const market = { industries: ["software development"], employeeBands: ["51-200"], countries: ["us"] };
const persona = { levels: ["vp"], departments: ["Sales"], titles: [] };

test("each paid source's rows read into one shape; the bar wants a full last name, a LinkedIn URL and a domain", () => {
  const icy = paidProvider("icypeas")!.rows({ leads: [
    { firstname: "Brad", lastname: "Justus", profileUrl: "https://www.linkedin.com/in/bradmjustus", lastJobTitle: "VP of Sales", lastCompanyName: "CodaMetrix", lastCompanyWebsite: "http://www.codametrix.com" },
    { firstname: "Tomi", lastname: "P.", profileUrl: "https://www.linkedin.com/in/tomi", lastCompanyWebsite: "tempo.io" },
  ] });
  assert.deepEqual(icy[0], { firstName: "Brad", lastName: "Justus", title: "VP of Sales", linkedinUrl: "https://www.linkedin.com/in/bradmjustus", companyName: "CodaMetrix", companyDomain: "codametrix.com" });
  assert.deepEqual(icy.map(acceptable), [true, false], "an abbreviated last name fails");
  const pro = paidProvider("prospeo")!.rows({ results: [{ person: { first_name: "Justus", last_name: "Jaramillo", linkedin_url: "https://www.linkedin.com/in/jj", current_job_title: "VP of Sales" }, company: { name: "Acme", domain: "acme.com" } }] });
  assert.equal(acceptable(pro[0]), true);
  const body = paidProvider("prospeo")!.body(market, persona, 25) as { filters: { company_headcount_range?: string[] } };
  assert.deepEqual(body.filters.company_headcount_range, ["51-100", "101-200"], "company size reaches Prospeo");
  const crust = paidProvider("crustdata")!.rows({ profiles: [{
    basic_profile: { name: "Peter Lawley", current_title: "VP of Sales" },
    social_handles: { professional_network_identifier: { profile_url: "https://www.linkedin.com/in/peterlawley" } },
    experience: { employment_details: { current: [{ name: "Tomorrow's Office", company_website: "" }] } },
  }] });
  assert.equal(acceptable(crust[0]), false, "no company domain fails");
});

test("on target: a persona title phrase's words all appear in the person's title", () => {
  const person = (title: string) => ({ firstName: "A", lastName: "Bee", title });
  assert.equal(onTarget(person("VP of Sales"), market, persona), true);
  assert.equal(onTarget(person("Vice President, Sales and Business Development"), market, persona), true);
  assert.equal(onTarget(person("Sales Development Representative"), market, persona), false);
});

test("a run pages through each source: its total and the next page's cursor", () => {
  assert.deepEqual(paidProvider("icypeas")!.page({ total: 303, leads: [{}], pagination: { token: "t2" } }), { total: 303, next: "t2" });
  assert.deepEqual(paidProvider("icypeas")!.page({ total: 303, leads: [], pagination: { token: "t9" } }), { total: 303, next: null }, "an empty page ends the run");
  assert.deepEqual(paidProvider("prospeo")!.page({ pagination: { current_page: 1, total_page: 48, total_count: 1198 } }), { total: 1198, next: "2" });
  assert.equal(paidProvider("prospeo")!.page({ pagination: { current_page: 48, total_page: 48, total_count: 1198 } }).next, null);
  assert.deepEqual(paidProvider("crustdata")!.page({ profiles: [{}], next_cursor: "c2", total_count: 166325417 }), { total: null, next: "c2" }, "a ranked search's total is not a market size");
  assert.equal((paidProvider("prospeo")!.body(market, persona, 25, "7") as { page: number }).page, 7);
});

test("an agent can only stage a tested source at the confirmed price within its explicit credit cap", async () => {
  const env = { CANON_SERVICE_JWT_ISSUER: "https://service.test", TREG_TOKEN: "fixture", TREG_PAID_CALLS: "on" };
  const files = loadConvex(["paidRuns.ts", "addRecords.ts", "backgroundJobs.ts", "staging.ts", "populateActions.ts"], {}, { process: { env } });
  const db = memoryDb({
    organizations: [{ _id: "org" }],
    users: [{ _id: "u", clerkUserId: "caller", role: "custom", isActive: true, orgId: "org" }],
    orgRoles: [{ _id: "role", orgId: "org", key: "custom", capabilities: ["imports.run"] }],
    providerTests: [{ _id: "test", orgId: "other", provider: "icypeas", status: "done", acceptable: 3, startedAt: 1 }],
  });
  const invoke = async (ref: unknown, args: unknown): Promise<unknown> => {
    const [, file, name] = String(ref).split(".");
    if (file === "credits" && name === "balanceOf") return { spendableMicro: 1000 * MICRO };
    return files[file + ".ts"][name].handler(ctx, args);
  };
  const tasks = new Map<string, unknown>();
  const ctx = {
    db, auth: { getUserIdentity: async () => ({ subject: "caller", issuer: env.CANON_SERVICE_JWT_ISSUER }) },
    runQuery: invoke, runMutation: invoke, scheduler: {
      runAfter: async (_ms: number, _ref: unknown, args: { jobId: string; task?: unknown }) => {
        if (args.task) tasks.set(args.jobId, args.task);
      },
      runAt: async () => null,
    },
  };
  const runs = files["paidRuns.ts"];
  const start = (capCredits?: number, confirmedCreditsPerRecord?: number) =>
    runs.start.handler(ctx, { provider: "icypeas", market, persona, capCredits, confirmedCreditsPerRecord });
  await assert.rejects(start(500), /role/);
  await db.patch("role", { capabilities: ["imports.run", "integrations.manage"] });
  await assert.rejects(start(500), /test/);
  await db.patch("test", { orgId: "org" });
  const [{ creditsPerRecord: price, minRunCapCredits: min }] = await runs.sources.handler(ctx, {});
  await assert.rejects(start(500), /Confirm/);
  await assert.rejects(start(500, price + 1), /Confirm/);
  for (const cap of [undefined, NaN, Infinity, min - 1, 1001]) await assert.rejects(start(cap, price));
  assert.equal(db.rows("backgroundJobs").length, 0);
  const { jobId } = await start(min, price);
  const counters = (await db.get(jobId))!.counters as { cap_micro: number };
  assert.equal(counters.cap_micro, min * MICRO);
  assert.equal(db.rows("stagedRuns")[0].jobId, jobId);
  await db.insert("providerTests", { orgId: "org", provider: "icypeas", status: "done", acceptable: 0, startedAt: 2 });
  await assert.rejects(start(min, price), /test/);

  const add = files["addRecords.ts"];
  const { jobId: free } = await add.startMarket.handler(ctx, { market, persona });
  const { jobId: accounts } = await add.startAccounts.handler(ctx, { text: "example.test", persona });
  for (const id of [jobId, free, accounts]) assert.equal((await db.get(id))?.fillStarter, "u");
  for (const id of [jobId, free]) {
    await invoke("internal.populateActions.recordTask", {
      jobId: id, task: tasks.get(id), taskId: "first", error: "http_503", people: 0, children: [],
    });
    await invoke("internal.populateActions.finishJob", { jobId: id });
    const list = await add.recentFills.handler(ctx, {});
    const recent = list.find((item: { jobId: string }) => item.jobId === id);
    const { fill } = await files["staging.ts"].run.handler(ctx, { jobId: id });
    assert.equal(fill.status, "failed");
    assert.ok(fill.detail);
    assert.equal(!!fill.retryAt, id === free);
    assert.deepEqual([recent.status, recent.detail, recent.retryAt], [fill.status, fill.detail, fill.retryAt]);
  }
  await files["populateActions.ts"].stop.handler(ctx, { jobId: free });
  assert.equal((await db.get(free))?.fillPlan, undefined);
});
