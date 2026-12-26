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

test("a capped paid fill bills only new review contacts and survives interruptions on either side of the commit", async () => {
  const env = { CANON_SERVICE_JWT_ISSUER: "https://service.test", TREG_TOKEN: "fixture", TREG_PAID_CALLS: "on" };
  const lead = (firstname: string, domain = "buyer.test") => ({
    firstname, lastname: "Jones", profileUrl: "https://www.linkedin.com/in/" + firstname,
    lastCompanyName: "Buyer", lastCompanyWebsite: domain,
  });
  const pages = [
    [lead("Amy"), lead("Amy"), lead("Us", "www.ours.test"), lead("Bad", ""), lead("Known"), lead("Legacy"), lead("josé")],
    [{ ...lead("Amy", "orphan.test"), profileUrl: "http://uk.linkedin.com/in/AMY/?ref=test" }], [lead("Amy"), lead("Bo", "late.test"), lead("Raced"), lead("Alone", "alone.test")],
  ];
  // Another import adds these between the last page's CRM lookup and its staging. The first time, the next lookup fails.
  const waves = [["raced"], ["alone", "late"]];
  const raced: string[] = [];
  let failCheck = false;
  const crm: string[] = [];
  const keys: string[] = [];
  let fail = true;
  const files = loadConvex(["paidRuns.ts", "addRecords.ts", "credits.ts", "staging.ts", "populateActions.ts", "backgroundJobs.ts"], {
    "lib/twins.ts": m => ({ ...m, twinFetch: async (_url: string, init: RequestInit) => {
      keys.push(new Headers(init.headers).get("Idempotency-Key")!);
      const index = Number(JSON.parse(String(init.body)).pagination.token ?? 0);
      return Response.json({ leads: pages[index], pagination: { token: String(index + 1) } });
    } }),
    "records.ts": m => ({ ...m, clientFor: () => ({
      contractVersion: async () => "1.5.0",
      listRegister: async () => {
        if (fail || failCheck) { fail = failCheck = false; throw new Error("record service interrupted"); }
        return { rows: ["buyer", ...raced].map(id => ({ id, values: { domain: id + ".test" } })) };
      },
      existingProfiles: async (_ws: string, profiles: { key: string; fullName: string; accountId?: string }[]) =>
        profiles.filter(p => ["linkedin.com/in/known", "linkedin.com/in/josé", ...raced.map(name => "linkedin.com/in/" + name)].includes(p.key)
          || (p.accountId === "buyer" && p.fullName === "Legacy Jones")).map(p => p.key),
      upsertAccounts: async () => ({ upserted: 1, ids: ["a"] }),
      upsertContacts: async (_ws: string, a: { records: { fullName: string }[] }) => {
        crm.push(...a.records.map(r => r.fullName));
        return { upserted: a.records.length, ids: a.records.map(r => r.fullName) };
      },
    }) }),
  }, { process: { env } });
  const db = memoryDb({
    organizations: [{ _id: "org", domain: "ours.test" }],
    users: [{ _id: "u", clerkUserId: "caller", role: "admin", isActive: true, orgId: "org" }],
    providerTests: [{ _id: "test", orgId: "org", provider: "icypeas", status: "done", acceptable: 3, startedAt: 1 }],
  });
  const queue: { name: string; args: Record<string, unknown> }[] = [];
  let loseReply = true, loseRefund = true;
  let afterCommit: ((jobId: string) => Promise<void>) | undefined;
  async function invoke(ref: unknown, args: unknown): Promise<unknown> {
    const [, file, name] = String(ref).split(".");
    if (name === "commitPage" && (args as { contacts: { fullName: string }[] }).contacts.some(c => c.fullName === "Alone Jones")) {
      failCheck = waves.length === 2;
      raced.push(...waves.shift() ?? []);
    }
    const result = await files[file + ".ts"][name].handler(ctx, args);
    if (name === "commitPage" && afterCommit) await afterCommit((args as { jobId: string }).jobId);
    if (name === "recoverPage" && loseRefund && (args as { reason?: string }).reason) {
      loseRefund = false;
      throw new Error("lost refund and retry reply");
    }
    if (name === "commitPage" && loseReply) { loseReply = false; throw new Error("lost commit reply"); }
    return result;
  }
  const schedule = async (_ms: number, ref: unknown, args: Record<string, unknown>) => { queue.push({ name: String(ref), args }); };
  const ctx = {
    db, auth: { getUserIdentity: async () => ({ subject: "caller", issuer: env.CANON_SERVICE_JWT_ISSUER }) },
    runQuery: invoke, runMutation: invoke, scheduler: { runAfter: schedule, runAt: schedule },
  };
  const next = async (fn: string) => {
    const i = queue.findIndex(item => item.name.endsWith("." + fn));
    assert.ok(i >= 0, JSON.stringify(queue.map(item => item.name)));
    const [{ name, args }] = queue.splice(i, 1);
    await invoke(name, args);
    return args;
  };
  const balance = async () => (await files["credits.ts"].balanceOf.handler(ctx, { orgId: "org" })).spendableMicro;
  const before = await balance();
  const runs = files["paidRuns.ts"];
  const [{ creditsPerRecord: price, minRunCapCredits: min }] = await runs.sources.handler(ctx, {});
  const { jobId } = await runs.start.handler(ctx, { provider: "icypeas", market, persona, capCredits: min + price, confirmedCreditsPerRecord: price });
  const [first] = queue.splice(queue.findIndex(item => item.name.endsWith(".runTask")), 1);
  await invoke("internal.populateActions.reservePage", { ...first.args, ref: "interrupted" });
  assert.equal(await balance(), before - min * MICRO);
  await next("recoverPage");
  assert.equal(await balance(), before);
  await next("runTask");
  assert.equal(await balance(), before);
  await next("runTask");
  await invoke(first.name, first.args);
  assert.equal(loseRefund, false);
  assert.equal(keys.length, 2);
  assert.ok(keys[0] && keys[0] === keys[1]);
  while (queue.some(t => t.name.endsWith(".runTask"))) await next("runTask");
  assert.equal(keys.length, 5);
  assert.equal(waves.length, 0);
  assert.equal(await balance(), before - 2 * price * MICRO);
  assert.equal(db.rows("creditLedger").some(r => r.pending), false);
  assert.deepEqual(db.rows("stagedRecords").map(r => [r.key, r.existing, r.unbilled]).sort(), [
    ["buyer.test", true, undefined], ["l:https://www.linkedin.com/in/amy", false, undefined],
    ["l:https://www.linkedin.com/in/bo", false, undefined], ["late.test", true, undefined],
  ]);
  const staging = files["staging.ts"];
  const review = await staging.run.handler(ctx, { jobId });
  assert.equal(review.state, "ready");
  assert.deepEqual(review.cells.filter((c: { count: number }) => c.count).map((c: { kind: string; count: number }) => [c.kind, c.count]).sort(), [["account", 2], ["contact", 2]]);
  assert.equal(review.fill.phases[0].count, 2);
  assert.match(review.fill.phases[0].note, new RegExp((min + price) + "-credit cap"));
  assert.match(review.fill.detail, /2 companies and 2 people/);
  assert.match(review.fill.detail, new RegExp("Spent " + 2 * price + " credits"));
  assert.deepEqual(crm, []);
  await staging.approve.handler(ctx, { jobId, selection: {}, choices: 1 });
  await next("promote");
  await next("promote");
  assert.deepEqual(crm.sort(), ["Amy Jones", "Bo Jones"]);
  assert.equal((await staging.run.handler(ctx, { jobId })).approval.added, 4);
  assert.equal(await balance(), before - 2 * price * MICRO);

  const second = await runs.start.handler(ctx, { provider: "icypeas", market, persona, capCredits: min, confirmedCreditsPerRecord: price });
  const last = queue.find(item => item.name.endsWith(".runTask"))!;
  const exhausted = await invoke("internal.populateActions.reservePage", {
    ...last.args, task: { ...last.args.task as object, page: 1000 }, ref: "too-many-pages",
  });
  assert.equal((exhausted as { reason: string }).reason, "provider_limit");
  await invoke("internal.populateActions.reservePage", { ...last.args, ref: "lost-reservation" });
  await invoke("internal.populateActions.recordTask", { jobId: second.jobId, taskId: last.args.taskId, task: last.args.task, people: 0, children: [], error: "processing" });
  await invoke("internal.populateActions.finishJob", { jobId: second.jobId });
  assert.match((await staging.run.handler(ctx, second)).fill.detail, /Spent 0 credits/);
  assert.equal(await balance(), before - 2 * price * MICRO);
  assert.equal(db.rows("creditLedger").some(r => r.pending || (r.amountMicro === 0 && !r.meteredAt)), false);

  // Stopping or discarding once a page is in review still pays for the people it showed.
  for (const [i, end] of ["stop", "discard"].entries()) {
    const { jobId } = await runs.start.handler(ctx, { provider: "icypeas", market, persona, capCredits: min, confirmedCreditsPerRecord: price });
    afterCommit = async id => {
      afterCommit = undefined;
      if (end === "stop") {
        await files["populateActions.ts"].stop.handler(ctx, { jobId: id });
        await invoke("internal.populateActions.finishJob", { jobId: id });
      } else {
        await staging.discard.handler(ctx, { jobId: id });
        await invoke("internal.staging.purge", { jobId: id });
      }
    };
    const task = queue.find(item => item.name.endsWith(".runTask") && item.args.jobId === jobId)!;
    await invoke(task.name, task.args);
    await invoke("internal.populateActions.finishJob", { jobId });
    assert.equal(await balance(), before - (3 + i) * price * MICRO, end);
    assert.equal(db.rows("creditLedger").some(r => r.pending), false);
    assert.equal(db.rows("stagedRecords").filter(r => r.jobId === jobId && r.kind === "contact").length, end === "stop" ? 1 : 0);
    assert.equal((await db.get(jobId))!.status === "processing", false);
  }
});
