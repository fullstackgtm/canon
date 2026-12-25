import assert from "node:assert/strict";
import test from "node:test";
import { warmPaths, type NetworkProfile } from "../convex/lib/linkedin/warmPaths.ts";
import { providerJobs } from "../convex/lib/linkedin/networkProvider.ts";

test("a shared job on each hop produces an introduction with its evidence", () => {
  const job = (cid: string, start: number, end: number) => ({ cid, co: cid, t: "Engineer", start, end });
  const profiles: NetworkProfile[] = [
    { publicIdentifier: "me", jobs: [job("A", 24000, 24020)] },
    { publicIdentifier: "x", name: "Colleague", jobs: [job("A", 24010, 24030), job("B", 24030, 24060)] },
    { publicIdentifier: "y", jobs: [job("B", 24040, 24080)] },
  ];
  const [path] = warmPaths(profiles, [{ publicIdentifier: "me", name: "Member", connections: ["x"] }], "y", 24080);
  assert.equal(path.name, "Colleague");
  assert.equal(path.first.months, 10);
  assert.equal(path.second.months, 20);
  assert.equal(path.score, Math.min(path.first.score, path.second.score));
  const [withHeadcount] = warmPaths(profiles, [{ publicIdentifier: "me", name: "Member", connections: ["x"] }], "y", 24080, new Map([["A", 50]]));
  assert.ok(withHeadcount.first.score > path.first.score);
  assert.equal(withHeadcount.second.score, path.second.score);
  assert.deepEqual(warmPaths(profiles, [{ publicIdentifier: "me", name: "Member", connections: [] }], "y", 24080), []);
  assert.deepEqual(warmPaths(profiles.map(p => ({ ...p, jobs: p.jobs.map(j => ({ ...j, co: "Various Companies" })) })), [{ publicIdentifier: "me", name: "Member", connections: ["x"] }], "y", 24080), []);
});
test("provider histories retain ids, month precision and current jobs", () => {
  assert.deepEqual(providerJobs({ experiences: [{ name: "A", jobTitle: "Engineer", company: { companyId: 12 }, timePeriod: { startDate: { year: 2025, month: 2 } } }] }, "fetchin"), [{ cid: "12", co: "A", t: "Engineer", start: 24301, end: null }]);
  assert.deepEqual(providerJobs({ data: { experience: [{ company_name: "B", company_linkedin_id: "23", job_title: "CEO", job_start_date: "2024-03-01", job_is_current: true }] } }, "blitz"), [{ cid: "23", co: "B", t: "CEO", start: 24290, end: null }]);
});

test("org imports are idempotent, cannot assign an outside member and never return other org rows", async () => {
  const { loadConvex, memoryDb } = await import("./convexHandlers.ts");
  const loaded = loadConvex(["linkedinNetwork.ts"], {
    "lib.ts": real => ({ ...real, userBelongsToOrg: async (_ctx: unknown, user: { orgId: string }, orgId: string) => user.orgId === orgId }),
  })["linkedinNetwork.ts"];
  const db = memoryDb({ users: [{ _id: "member", orgId: "one", name: "Member" }], linkedinNetworkProfiles: [{ _id: "other", orgId: "two", publicIdentifier: "via", jobs: [] }] });
  const ctx = { db: { ...db, get: (_table: string, id: string) => db.get(id), replace: (_table: string, id: string, value: Record<string, unknown>) => db.replace(id, value) }, scheduler: { runAfter: async () => "scheduled" } };
  const input = { orgId: "one", userId: "member", memberIdentifier: "me", profiles: [{ publicIdentifier: "via", source: "import", exp: [{ cid: "1", co: "A", t: "CEO", s: { year: 2020, month: 1 }, e: null }] }], edges: ["via"], reportedAt: 1 };
  await loaded.importBatch.handler(ctx, input);
  await loaded.importBatch.handler(ctx, input);
  const row = await loaded.profile.handler(ctx, { orgId: "one", publicIdentifier: "via" });
  assert.equal(row.orgId, "one");
  assert.equal(db.rows("linkedinNetworkProfiles").filter((profile) => profile.orgId === "one").length, 1);
  assert.equal((await loaded.warmEdges.handler(ctx, { orgId: "one", identifiers: ["via"] })).length, 1);
  await assert.rejects(loaded.importBatch.handler(ctx, { ...input, orgId: "two" }));
});

test("contact history refuses paid calls locally before calling any provider", async () => {
  const { loadConvex } = await import("./convexHandlers.ts");
  let calls = 0;
  const loaded = loadConvex(["linkedinWarmPaths.ts"], {
    "records.ts": real => ({ ...real, requireCaller: async () => ({ orgId: "org" }), callerClient: () => ({ getContact: async () => ({ linkedinUrl: "https://linkedin.com/in/target" }) }) }),
    "lib/treg.ts": real => ({ ...real, paidCallsAllowed: () => false, tregCall: async () => { calls++; throw new Error("Paid call"); } }),
  })["linkedinWarmPaths.ts"];
  const result = await loaded.fetchHistory.handler({}, { contactId: "contact" });
  assert.ok(result.message);
  assert.equal(calls, 0);
});

test("history fetch reserves credits before the provider and stops without them", async () => {
  const { loadConvex } = await import("./convexHandlers.ts");
  let calls = 0;
  const loaded = loadConvex(["linkedinWarmPaths.ts"], {
    "records.ts": real => ({ ...real, requireCaller: async () => ({ orgId: "org", access: {} }), requireRowAccess: () => {}, callerClient: () => ({ getContact: async () => ({ linkedinUrl: "https://linkedin.com/in/target" }) }) }),
    "lib/treg.ts": real => ({ ...real, paidCallsAllowed: () => true }),
    "lib/providers/networkHistory.ts": real => ({ ...real, fetchNetworkHistory: async () => { calls++; throw new Error("Provider should not run"); } }),
  })["linkedinWarmPaths.ts"];
  const mutations: string[] = [];
  const result = await loaded.fetchHistory.handler({ runQuery: async () => null, runMutation: async (ref: unknown) => { mutations.push(String(ref)); return { ok: false }; } }, { contactId: "contact" });
  assert.ok(result.message);
  assert.equal(calls, 0);
  assert.deepEqual(mutations, ["internal.credits.hold"]);
});

test("provider registry history fallback meters both responses and uses stable idempotency keys", async () => {
  const { loadConvex } = await import("./convexHandlers.ts");
  const endpoints: string[] = [], keys: string[] = [], receipts: unknown[] = [];
  const loaded = loadConvex(["lib/providers/networkHistory.ts"], {
    "lib/providers/treg.ts": real => ({ ...real, tregFor: async (_ctx: unknown, capability: string, opts: { endpoint: string; idempotencyKey: string; onResponse: (r: unknown) => Promise<void> }) => {
      assert.equal(capability, "person.enrich"); endpoints.push(opts.endpoint); keys.push(opts.idempotencyKey);
      await opts.onResponse({ status: 200, callId: `call${keys.length}`, costMicro: 1000 });
      return { status: 200, body: keys.length === 1 ? {} : { experiences: [{ name: "A", company: { companyId: "1" }, jobTitle: "CEO", timePeriod: { startDate: { year: 2020 } } }] } };
    } }),
    "lib/providers/meter.ts": real => ({ ...real, meter: async (_ctx: unknown, r: unknown) => { receipts.push(r); } }),
  })["lib/providers/networkHistory.ts"] as unknown as { fetchNetworkHistory: (ctx: unknown, orgId: string, id: string, key: string) => Promise<{ jobs: unknown[]; costMicro: number; source: string }> };
  const result = await loaded.fetchNetworkHistory({}, "org", "target", "daily");
  assert.deepEqual(endpoints, ["blitzapi.people.enrich", "fetchinio.linkedin.user.profile"]);
  assert.deepEqual(keys, ["daily:blitz", "daily:fetchin"]);
  assert.equal(receipts.length, 2);
  assert.equal(result.costMicro, 2000);
  assert.equal(result.source, "fetchin");
  assert.equal(result.jobs.length, 1);
});

test("an empty history result marks the profile checked without erasing stored jobs", async () => {
  const { loadConvex, memoryDb } = await import("./convexHandlers.ts");
  const loaded = loadConvex(["linkedinNetwork.ts"], {})["linkedinNetwork.ts"];
  const job = { cid: "1", co: "Acme", t: "AE", start: 24240, end: null };
  const db = memoryDb({ linkedinNetworkProfiles: [{ _id: "p", orgId: "org", publicIdentifier: "x", jobs: [job], source: "import", fetchedAt: 1 }] });
  const tableFirst = { ...db, replace: (_table: string, id: string, doc: Record<string, unknown>) => db.replace(id, doc) };
  await loaded.saveProfile.handler({ db: tableFirst }, { orgId: "org", profile: { publicIdentifier: "x", jobs: [], source: "fetchin" } });
  const row = await db.get("p") as any;
  assert.deepEqual([row.jobs, row.source], [[job], "import"]);
  assert.ok(row.fetchedAt > 1);
});

test("company enrichment meters both providers and caches only two successful empty answers", async () => {
  const { loadConvex } = await import("./convexHandlers.ts");
  const requests: { endpoint: string; body?: unknown; query?: unknown; idempotencyKey: string; maxCostUsd: number }[] = [];
  const costs: number[] = [];
  const responses: { status: number; body: unknown }[] = [];
  const env = { CANONCRM_LOCAL_STACK: "true", CI: "false" };
  const loaded = loadConvex(["lib/providers/networkCompany.ts"], {
    "lib/treg.ts": real => ({ ...real, paidCallsAllowed: () => true }),
    "lib/providers/treg.ts": real => ({ ...real, tregFor: async (_ctx: unknown, capability: string, opts: typeof requests[number] & { onResponse: (r: unknown) => Promise<void> }) => {
      assert.equal(capability, "company.enrich");
      requests.push(opts);
      const response = responses.shift()!;
      await opts.onResponse({ status: response.status, callId: String(requests.length), costMicro: 1000 });
      return response;
    } }),
    "lib/providers/meter.ts": real => ({ ...real, meter: async () => {} }),
  }, { process: { env } })["lib/providers/networkCompany.ts"] as unknown as { fetchNetworkCompany: (ctx: unknown, orgId: string, id: string, key: string, onCost: (cost: number) => void) => Promise<object | null> };
  const run = () => loaded.fetchNetworkCompany({}, "org", "1035", "daily", cost => costs.push(cost));
  await assert.rejects(run, { code: "paid_calls_off" });
  env.CANONCRM_LOCAL_STACK = "false";
  env.CI = "true";
  await assert.rejects(run, { code: "paid_calls_off" });
  assert.equal(requests.length, 0);
  env.CI = "false";
  responses.push({ status: 200, body: { found: false } }, { status: 200, body: { companyId: "1035", employeeCount: 8000 } });
  assert.deepEqual({ ...await run() }, { headcount: 8000, source: "fetchin" });
  const url = "https://www.linkedin.com/company/1035/";
  assert.deepEqual(requests.map(({ endpoint, maxCostUsd, idempotencyKey }) => [endpoint, maxCostUsd, idempotencyKey]), [
    ["blitzapi.companies.enrich", 0.001, "daily:blitz"], ["fetchinio.linkedin.company.profile", 0.0015, "daily:fetchin"],
  ]);
  assert.deepEqual({ ...requests[0].body as object }, { company_linkedin_url: url });
  assert.deepEqual({ ...requests[1].query as object }, { companyUrlOrUrn: url });
  assert.deepEqual(costs, [1000, 2000]);
  responses.push({ status: 200, body: { found: true, company: { employees_on_linkedin: 25 } } });
  assert.deepEqual({ ...await run() }, { headcount: 25, source: "blitz" });
  responses.push({ status: 503, body: null }, { status: 200, body: null });
  assert.equal(await run(), null);
  responses.push({ status: 200, body: { found: false } }, { status: 200, body: {} });
  assert.deepEqual({ ...await run() }, { headcount: null, source: "empty" });
});

test("warm paths backfill stored employers and resolve only matching edges and active workspace members", async () => {
  const { loadConvex, memoryDb } = await import("./convexHandlers.ts");
  const orgId = "org";
  const loaded = loadConvex(["linkedinWarmPaths.ts", "linkedinNetwork.ts"], {
    "records.ts": real => ({
      ...real, requireCaller: async () => ({ orgId }),
      callerClient: () => ({ getContact: async () => ({ linkedinUrl: "https://linkedin.com/in/prospect" }) }),
    }),
  });
  const job = (cid: string) => ({ cid, co: cid, t: "Engineer", start: 24000, end: 24100 });
  const db = memoryDb({
    users: [
      { _id: "member", orgId: "home", name: "Member", role: "other", isActive: true },
      { _id: "former", orgId, name: "Former", role: "admin", isActive: true },
    ],
    orgMemberships: [
      { _id: "m1", orgId, userId: "member", role: "rep", isActive: true },
      { _id: "m2", orgId, userId: "former", role: "admin", isActive: false },
    ],
    linkedinNetworkProfiles: [
      { _id: "p1", orgId, publicIdentifier: "prospect", jobs: [job("prospect-co")] },
      ...Array.from({ length: 10 }, (_, i) => ({ _id: `filler-${i}`, orgId, publicIdentifier: `filler-${i}`, jobs: [job(`filler-co-${i}`)] })),
      { _id: "p2", orgId, publicIdentifier: "via", jobs: [job("prospect-co"), job("member-co")] },
      { _id: "p3", orgId, publicIdentifier: "me", jobs: [job("member-co")] },
      { _id: "p4", orgId, publicIdentifier: "unrelated", jobs: [job("unrelated-co")] },
      { _id: "p5", orgId: "foreign", publicIdentifier: "foreign", jobs: [job("prospect-co")] },
    ],
    linkedinNetworkEdges: [
      { _id: "e1", orgId, userId: "member", memberIdentifier: "me", publicIdentifier: "via" },
      { _id: "e2", orgId, userId: "former", memberIdentifier: "me", publicIdentifier: "via" },
    ],
  });
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const ctx = { db, scheduler: { runAfter: async () => undefined } };
  const run = (ref: unknown, args: Record<string, unknown>) => {
    const name = String(ref).split(".").at(-1)!;
    calls.push({ name, args });
    return loaded["linkedinNetwork.ts"][name].handler(ctx, args);
  };
  const result = await loaded["linkedinWarmPaths.ts"].forContact.handler({ runQuery: run, runMutation: run }, { contactId: "contact" });
  assert.equal(result.stored, true);
  assert.equal(result.indexing, undefined);
  assert.ok(calls.filter(({ name }) => name === "indexEmployerBatch").length >= 2);
  assert.deepEqual(Array.from(result.paths, (path: { via: string; member: string }) => [path.via, path.member]), [["via", "Member"]]);
  assert.deepEqual(Array.from(calls.find(({ name }) => name === "warmEdges")!.args.identifiers as string[]), ["via"]);
  assert.equal(calls.filter(({ name }) => name === "warmMembers").length, 1);
  assert.ok(db.rows("linkedinNetworkEmployers").every((row) => row.orgId === orgId));
});
