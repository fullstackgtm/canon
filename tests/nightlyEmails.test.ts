import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow, ContactRow } from "../convex/lib/recordContract.ts";
import { needsPast, readEmployment } from "../convex/lib/employment.ts";
import { creditMonth, MICRO } from "../convex/lib/creditPacks.ts";

const orgId = "organizations:workspace", userId = "users:owner";
const admin = { _id: userId, orgId, name: "Owner", role: "admin", isActive: true };
let viewer = admin;
const base = { status: "new", source: "test", updatedAt: 1, version: 1, fieldUpdatedAt: {} } as const;
const account: AccountRow = { ...base, id: "company", domain: "example.com", icpIds: ["buyers"], name: "Example", fit: 1, segmentIds: [], traits: {} };
const person = (id: string): ContactRow => ({ ...base, id, accountId: account.id, fullName: id + " Taylor", title: "VP Sales" });
let records: ReturnType<typeof createFakeRecordClient>;
let inFlight: (() => Promise<unknown>) | undefined;
const calls: string[] = [];
const verifications: string[] = [];
let jobRows: ((names: string[], domains: string[], past: boolean) => Record<string, unknown>[]) | undefined;
let agent = false;
let now: number | undefined;
const errors: unknown[][] = [];
let atFreeFinder: (() => unknown) | undefined;
let freeEmail: string | undefined;
let freeStatus = 200, verdict = "invalid";
const handlers = loadConvex(["observations.ts", "nightlyPeople.ts", "employmentChecks.ts", "nightlyEmails.ts", "failedEmails.ts", "credits.ts", "records.ts", "objects.ts", "emailPatterns.ts", "populateActions.ts", "hubspot.ts", "salesforce.ts", "canonEntities.ts", "associations.ts"], {
  "lib.ts": r => ({ ...r, agentClientOf: async () => agent ? "cli" : null, getCurrentUser: async () => viewer, requireUser: async () => viewer }),
  "lib/recordClient.ts": r => ({ ...r, recordClient: () => records }),
  "lib/icpsInterface.ts": r => ({ ...r, readIcps: async () => [{ key: "buyers", active: true, spec: {
    persona: { levels: [], departments: [], titles: ["VP Sales"] }, exclude: { titles: [] },
  } }] }),
  "lib/recipes.ts": r => ({ ...r, modelSettings: async () => ({ buyerLevels: [] }), orgRecipe: async () => ({ plays: null }) }),
}, {
  console: { ...console, error: (...args: unknown[]) => errors.push(args) },
  Date: class extends Date { static now() { return now ?? Date.now(); } },
  process: { env: { TREG_TOKEN: "mock", TREG_BASE_URL: "http://mock.invalid", TREG_PAID_CALLS: "on" } },
  fetch: async (url: string, init: RequestInit) => {
    const u = new URL(url);
    assert.equal(u.hostname, "mock.invalid");
    if (u.pathname.includes("icypeas")) {
      const { query, pagination } = JSON.parse(String(init.body));
      const names: string[] = query.firstname.include;
      const past = !!query.pastCompanyWebsite;
      const domains = (query.pastCompanyWebsite ?? query.currentCompanyWebsite).include;
      const leads = jobRows?.(names, domains, past) ?? names.filter(name => name !== "Miss" && (name !== "Moved" || past)).map(name => ({
        firstname: name, lastname: "Taylor", profileUrl: "https://www.linkedin.com/in/" + name,
        lastCompanyWebsite: name === "Moved" ? "https://www.next.org/" : "example.com",
        lastCompanyName: name === "Moved" ? "Next" : "Example", lastJobStartDate: "01-2026",
      }));
      const ceiling = Number(new Headers(init.headers).get("X-Treg-Route-Max-Cost"));
      if (u.pathname.endsWith(".count")) {
        assert.equal(ceiling, 0);
        if (!leads.length) await inFlight?.();
        const large = names.includes("Common");
        return Response.json({ success: true, total: large ? 51 : leads.length });
      }
      calls.push(names.join(","));
      if (ceiling < 0.019 || names.includes("Refused")) {
        return Response.json({ error: "over_budget" }, { status: 402, headers: { "X-Treg-Error": "1" } });
      }
      assert.equal(ceiling, 0.019);
      assert.equal(pagination.size, 50);
      await inFlight?.();
      if (names.includes("Fail")) throw new Error("No response");
      return Response.json({ leads, total: leads.length });
    }
    if (u.pathname.includes("getleadsio")) { await atFreeFinder?.(); return Response.json({ results: freeEmail ? [{ success: true, email: freeEmail }] : [] }, { status: freeStatus }); }
    if (u.pathname.includes("millionverifier")) { verifications.push(u.searchParams.get("email")!); return Response.json({ result: verdict }); }
    if (u.pathname.includes("bounceban")) { verifications.push(u.searchParams.get("email")!); return Response.json({ status: "verifying" }); }
    assert.ok(u.pathname.includes("hunter"), url);
    const name = u.searchParams.get("full_name")!.split(" ")[0];
    calls.push(name);
    const update = inFlight;
    inFlight = undefined;
    await update?.();
    if (name.startsWith("Fail")) throw new Error("provider unavailable");
    return Response.json({ data: name.startsWith("Miss") ? {} : {
      email: name === "Root" ? "buyer@mail.other.org" : name.toLowerCase() + "7@example.com", verification: { status: name.startsWith("Unsure") ? "accept_all" : "valid" },
    } });
  },
});

function setup(names: string[], org = {}) {
  const store = createMemoryRecordStore();
  records = { ...createFakeRecordClient({ store }), mode: "http", contractVersion: async () => "1.65.0" };
  inFlight = undefined;
  jobRows = undefined;
  calls.length = verifications.length = 0;
  atFreeFinder = undefined;
  freeEmail = undefined;
  freeStatus = 200;
  verdict = "invalid";
  agent = false;
  viewer = admin;
  const db = memoryDb({
    organizations: [{ _id: orgId, nightlyEmailOwner: userId, memberVisitAt: Date.now(), ...org }],
    users: [admin, { ...admin, _id: "users:second", name: "Second" }],
    suppressions: [{ _id: "blocked", orgId, contactId: "Blocked", state: "active" }],
  });
  const delayed = new Map<string, { ref: string; args: unknown }>();
  const jobs: Array<{ ref: string; args: unknown }> = [];
  const run = async (ref: unknown, args: unknown) => {
    const [, file, fn] = String(ref).split(".");
    if (fn === "heads") return { defs: [] };
    if (fn === "workspaceKeys") return ["deepline"];
    return handlers[file + ".ts"][fn].handler(ctx, args);
  };
  let serial = Promise.resolve<unknown>(null);
  function mutation(ref: unknown, args: unknown): Promise<unknown> {
    const next = serial.then(async () => {
      const before = db.checkpoint();
      try { return await run(ref, args); }
      catch (e) { db.rollback(before); throw e; }
    });
    serial = next.catch(() => null);
    return next;
  }
  const ctx = { db, auth: { getUserIdentity: async () => null }, runQuery: run, runMutation: mutation,
    scheduler: { cancel: async (id: string) => { delayed.delete(id); }, runAfter: async (delay: number, ref: unknown, args: unknown) => {
      const id = crypto.randomUUID();
      if (!delay) jobs.push({ ref: String(ref), args });
      else delayed.set(id, { ref: String(ref), args });
      return id;
    } } };
  const start = async () => {
    await store.putAccounts(orgId, [account]);
    await store.putContacts(orgId, names.map(person));
    await mutation("internal.nightlyEmails.start", { orgId });
  };
  const drain = async () => {
    while (jobs.length) {
      const job = jobs.shift()!;
      if (job.ref.endsWith(".scan")) await run(job.ref, job.args);
    }
    return handlers["credits.ts"].nightlyEmailSettings.handler(ctx, {});
  };
  const expire = async () => {
    for (const job of delayed.values()) if (!job.ref.endsWith(".finish")) await mutation(job.ref, job.args);
  };
  return { db, start, drain, mutation, store, ctx, expire };
}

test("overlapping starts save and charge only verified emails, skipping opt-outs and recent misses", async () => {
  const { db, start, drain } = setup(["Blocked", "Miss", "Unsure", "Buyer"]);
  await Promise.all([start(), start()]);
  const status = await drain();
  assert.deepEqual(calls, ["Buyer", "Miss", "Unsure"]);
  assert.equal(status.emails, 1, JSON.stringify(status));
  assert.equal(status.lastRun.lookups, 3);
  assert.equal((await db.get(orgId))?.freeCreditsUsedMicro, 5 * MICRO);
  assert.equal(db.rows("creditLedger").some(r => r.pending), false);
  assert.deepEqual(db.rows("facts").filter(f => f.attribute === "email" && f.value).map(f => [f.value, f.sourceKind]), [["buyer7@example.com", "enrichment"]]);
  await db.patch(orgId, { nightlyEmailRun: undefined });
  await start();
  assert.equal((await drain()).lastRun.lookups, 0);
  const miss = db.rows("nightlyEmailAttempts").find(r => r.contactId === "Miss")!;
  await db.patch(miss._id, { at: Date.now() - 91 * 86_400_000 });
  await db.patch(orgId, { nightlyEmailRun: undefined });
  await start();
  assert.equal((await drain()).lastRun.lookups, 1);
  assert.deepEqual(calls, ["Buyer", "Miss", "Unsure", "Miss"]);
});

test("company fit takes priority over contact id and a prior verdict excludes the person", async () => {
  const { start, drain, store } = setup(["Zoe"]);
  await store.putAccounts(orgId, [{ ...account, id: "low", fit: 0.4, domain: "example.org" }]);
  await store.putContacts(orgId, [
    { ...person("Ari"), accountId: "low" }, { ...person("Checked"), emailStatus: "invalid" },
    ...Array.from({ length: 100 }, (_, i) => ({ ...person("Engineer" + i), title: "Systems engineer" })),
    { ...person("Known"), email: "known@example.com" },
  ]);
  await start();
  await drain();
  assert.deepEqual(calls, ["Zoe", "Ari"]);
});

test("manual spending during a lookup can use every free credit before paid ones", async () => {
  for (const name of ["Miss", "Buyer"]) {
    const { start, drain, db, mutation } = setup([name], { creditUnit: "credits", creditBalanceMicro: 9 * MICRO });
    inFlight = () => mutation("internal.credits.charge", { orgId, amountMicro: 1000 * MICRO, ref: "user", note: "Research" });
    await start();
    assert.equal((await drain()).credits, 0);
    const org = await db.get(orgId);
    assert.equal(org?.freeCreditsUsedMicro, 1000 * MICRO);
    assert.equal(org?.creditBalanceMicro, 9 * MICRO);
  }
});

test("manual spending takes precedence at the free floor and the workspace cap", async () => {
  for (const [cap, spent] of [[100, 98], [1000, 498]]) {
    const { db, start, drain, mutation } = setup(["Buyer"], { creditBalanceMicro: 100 * MICRO, creditUnit: "credits", monthlyCreditCapMicro: cap * MICRO });
    await start();
    const [, status] = await Promise.all([
      mutation("internal.credits.charge", { orgId, amountMicro: spent * MICRO, note: "Research", ref: "manual" }),
      drain(),
    ]);
    assert.equal(status.lastRun.lookups, 0);
    assert.equal((await db.get(orgId))?.creditBalanceMicro, 100 * MICRO);
    assert.equal(db.rows("creditLedger").length, 1);
  }
});

test("nightly charges count against both monthly ceilings and leave room for manual lookups", async () => {
  for (const [emails, people, shared] of [[200, 0, 0], [200, 100, 0], [0, 0, 2480]]) {
    const { db, start, drain } = setup(["Buyer"], { freeCreditsMonth: creditMonth(Date.now()), freeCreditsUsedMicro: (emails + people) * MICRO });
    for (const [background, n] of Object.entries({ email: emails, people })) if (n) {
      await db.insert("creditLedger", { orgId, background, pending: false, amountMicro: -n * MICRO, at: Date.now(), unit: "credits" });
    }
    const day = new Date().toISOString().slice(0, 10);
    await db.insert("moduleRateLimits", { key: "lookup:shared:" + day, windowStart: Date.parse(day), count: shared });
    await start();
    assert.equal((await drain()).lastRun.lookups, 0);
    assert.equal((await db.get(orgId))?.freeCreditsUsedMicro, (emails + people) * MICRO);
  }
});

test("idle workspaces spend nothing and switching off in flight rolls back the save and charge", async () => {
  const idle = setup(["Buyer"], { memberVisitAt: Date.now() - 15 * 86_400_000 });
  await idle.start();
  assert.equal((await idle.drain()).lastRun.lookups, 0);
  assert.equal(calls.length, 0);

  const { start, drain, db, mutation } = setup(["Buyer"]);
  inFlight = () => mutation("api.credits.setNightlyEmails", { enabled: false });
  await start();
  const status = await drain();
  assert.equal(status.enabled, false);
  assert.equal(status.lastRun.lookups, 1);
  assert.equal(status.credits, 0);
  assert.equal((await db.get(orgId))?.freeCreditsUsedMicro ?? 0, 0);
  assert.equal(db.rows("facts").some(row => row.attribute === "email" && row.value), false);
});

test("losing edit access stops the run once and alerts the remaining admin", async () => {
  const { db, start, drain } = setup(["Buyer"]);
  await start();
  await db.patch(userId, { role: "rep" });
  await db.insert("rolePermissions", { orgId, role: "rep", rules: [{ object: "contact", edit: false }] });
  assert.equal((await drain()).enabled, false);
  await start();
  assert.equal(db.rows("notifications").length, 1);
  assert.equal(calls.length, 0);
});

test("a run stops at ten saves or twenty attempts, whichever comes first", async () => {
  for (const [prefix, attempts, saved] of [["Miss", 20, 0], ["Buyer", 10, 10]] as const) {
    const { db, start, drain } = setup(Array.from({ length: 22 }, (_, i) => prefix + i), { planTier: "growth" });
    await start();
    const status = await drain();
    assert.equal(status.lastRun.lookups, attempts, JSON.stringify(status));
    assert.equal(status.emails, saved);
    assert.equal(db.rows("creditLedger").length, saved);
    assert.equal(status.credits, saved * 5);
  }
});

test("a first search when people arrive and the night after it share one night's twenty lookups and ten emails", async () => {
  const midnight = Date.UTC(2026, 5, 10), memberVisitAt = midnight;
  try {
    for (const [prefix, early, attempts, saved] of [["Miss", 8, 20, 0], ["Buyer", 6, 10, 10]] as const) {
      const { db, start, drain, mutation, store, ctx } = setup([], { planTier: "growth", memberVisitAt });
      const search = (first?: boolean) => mutation("internal.nightlyEmails.start", { orgId, first });
      const names = Array.from({ length: 44 }, (_, i) => prefix + String(i).padStart(2, "0"));
      now = midnight + 82_800_000;
      await start();
      await db.patch(orgId, { nightlyEmailRun: undefined });
      await store.putContacts(orgId, names.slice(0, early).map(person));
      await search(true);

      // The next night comes while the first search is still running: it waits rather than run beside it.
      const waiting: number[] = [];
      const later = ctx.scheduler.runAfter;
      ctx.scheduler.runAfter = async (delay, ref, args) => { if (String(ref).endsWith(".start")) waiting.push(delay); return later(delay, ref, args); };
      now += 1800_000;
      await search();
      assert.deepEqual(waiting, [1860_000]);
      assert.equal((await drain()).lastRun.lookups, early);
      // Stopped or not, the first search keeps the hour: one of its calls may still be out.
      await search();
      assert.deepEqual(waiting, [1860_000, 1860_000]);
      await search(true);
      assert.equal((await drain()).lastRun.lookups, early);

      await store.putContacts(orgId, names.map(person));
      now += 7200_000;
      await search();
      let status = await drain();
      assert.deepEqual([status.lastRun.lookups, status.lastRun.found, status.emails, calls.length], [attempts, saved, saved, attempts]);
      assert.deepEqual(calls, names.slice(0, attempts));
      await Promise.all([search(), search(true)]);
      await drain();
      assert.equal(calls.length, attempts);

      now += 86_400_000;
      await search();
      status = await drain();
      assert.equal(calls.length, attempts * 2);
      assert.equal(status.lastRun.lookups, attempts);
    }

    // A first search between midnight's sweep and that night's own start leaves the night after it a full allowance, as without it.
    {
      const { start, drain, mutation, store, db } = setup([], { memberVisitAt });
      const names = Array.from({ length: 44 }, (_, i) => "Miss" + String(i).padStart(2, "0"));
      now = midnight + 3600_000;
      await start();
      await db.patch(orgId, { nightlyEmailRun: undefined });
      await store.putContacts(orgId, names.slice(0, 8).map(person));
      await mutation("internal.nightlyEmails.start", { orgId, first: true });
      await drain();
      await store.putContacts(orgId, names.map(person));
      for (const [at, total] of [[4 * 3600_000, 20], [5 * 3600_000, 20], [28 * 3600_000, 40]]) {
        now = midnight + at;
        await mutation("internal.nightlyEmails.start", { orgId });
        await drain();
        assert.equal(calls.length, total);
      }
    }

    // A first search that used the whole allowance leaves nothing for that night, however often it is started.
    const { start, drain, mutation, db } = setup(Array.from({ length: 44 }, (_, i) => "Miss" + String(i).padStart(2, "0")), { memberVisitAt });
    now = midnight + 43_200_000;
    await start();
    await drain();
    await db.patch(orgId, { nightlyEmailRun: { ...(await db.get(orgId))!.nightlyEmailRun as object, early: true } });
    now += 43_200_000;
    for (let i = 0; i < 2; i++) await mutation("internal.nightlyEmails.start", { orgId });
    assert.equal((await drain()).lastRun.reason, "Reached 20 lookups.");
    assert.equal(calls.length, 20);

    // Nor does an outage across both buy a second set of failed lookups.
    const outage = setup(Array.from({ length: 9 }, (_, i) => "Fail" + i), { memberVisitAt });
    now = midnight + 3600_000;
    await outage.start();
    await outage.drain();
    await outage.db.patch(orgId, { nightlyEmailRun: { ...(await outage.db.get(orgId))!.nightlyEmailRun as object, early: true } });
    now += 86_400_000;
    await outage.mutation("internal.nightlyEmails.start", { orgId });
    assert.equal((await outage.drain()).lastRun.reason, "Three searches failed in a row.");
    assert.equal(calls.length, 3);

    // On a month's last day the night belongs to the next month's allowance, so nothing starts early.
    await db.patch(orgId, { nightlyEmailRun: undefined });
    now = Date.UTC(2026, 5, 30, 12);
    await mutation("internal.nightlyEmails.start", { orgId, first: true });
    assert.equal((await db.get(orgId))!.nightlyEmailRun, undefined);
  } finally { now = undefined; }
});

const spendHunter = (db: ReturnType<typeof memoryDb>, count: number) => {
  const now = new Date(), month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  return db.insert("moduleRateLimits", { key: `lookup:month:hunter.people.email.find:${orgId}:${month}`, windowStart: month, count });
};

test("the second half of paid hits and daily attempts stays available for a click", async () => {
  for (const [planTier, hits] of [["free", 10], ["growth", 50], ["free", 0]] as const) {
    const { db, start, drain, mutation } = setup(["Buyer"], { planTier });
    if (hits) await spendHunter(db, hits);
    else await db.insert("emailLookups", { orgId, day: new Date().toISOString().slice(0, 10), count: 50 });
    await start();
    assert.equal((await drain()).lastRun.lookups, hits ? 1 : 0);
    assert.deepEqual(calls, []);
    assert.equal(await mutation("internal.records.reserveEmailLookup", { orgId }), null);
    assert.ok((await mutation("internal.records.reservePaidEmailLookup", { orgId }) as { reservationId?: string }).reservationId);
  }
});

test("with its Hunter hits spent, the night goes on with the cheaper finder", async () => {
  for (const [found, status, outcomes, reason] of [
    [true, 200, ["saved", "saved", "saved", "saved"], "No more eligible people."],
    [false, 200, ["failed", "failed", "failed", "failed"], "No more eligible people."],
    [false, 402, ["failed", "failed", "failed"], "Three searches failed in a row."],
  ] as const) {
    const { db, start, drain, mutation } = setup(["Ann", "Bob", "Cy", "Di"]);
    await spendHunter(db, 10);
    let asked = 0;
    atFreeFinder = () => { asked++; if (found) freeEmail = `person${asked}@example.com`; };
    freeStatus = status;
    verdict = "ok";
    await start();
    const { lastRun } = await drain();
    assert.equal(lastRun.reason, reason);
    assert.deepEqual([lastRun.found, lastRun.lookups, asked], [found ? 4 : 0, outcomes.length, outcomes.length]);
    assert.deepEqual(db.rows("nightlyEmailAttempts").map(r => r.outcome), outcomes);
    assert.deepEqual(calls, []);
    assert.ok((await mutation("internal.records.reservePaidEmailLookup", { orgId }) as { reservationId?: string }).reservationId);
  }
});

test("without Hunter, a night that can't pay for a whole lookup stops before anyone uses up a turn", async () => {
  const day = new Date().toISOString().slice(0, 10), windowStart = Date.parse(day);
  for (const [table, row, reason] of [
    ["providerPacing", { provider: "getleadsio", day, dayCount: 100, pausedUntil: 0, strikes: 0 }, "Reserved half the monthly paid lookups for your team."],
    // Room for the cheaper finder, not for checking what it finds.
    ["moduleRateLimits", { key: `lookup:shared:${day}`, windowStart, count: 2498 }, "Reserved half the shared daily budget for manual lookups."],
  ] as const) {
    const { db, start, drain } = setup(["Ann", "Bob"]);
    await spendHunter(db, 10);
    await db.insert(table, row);
    atFreeFinder = () => assert.fail("the finder was asked");
    await start();
    const { lastRun } = await drain();
    assert.deepEqual([lastRun.lookups, lastRun.reason], [0, reason]);
    assert.deepEqual([db.rows("nightlyEmailAttempts"), db.rows("emailLookups")], [[], []]);
  }
});

for (const condition of ["demotion", "run ended", "archived", "merged", "left", "company link", "register email", "web", "domain", "Root", "phone", "other phone", "linkedin", "email", "status", "other email", "same click", "inactive", "switch", "visit", "contact", "no ICP"]) {
  test("a change during lookup prevents a save and charge: " + condition, async () => {
    const id = condition === "Root" ? "Root" : "Buyer";
    const { db, store, start, drain, mutation, ctx } = setup([id]);
    const phone = "+14155550123", linkedinUrl = "https://www.linkedin.com/in/buyer";
    const suppress = (kind: string, value: string) => db.insert("suppressions", { orgId, kind, value, source: "manual", state: "active" });
    let changed = false;
    const change = async () => {
      switch (condition) {
        case "run ended": return db.patch(orgId, { nightlyEmailRun: undefined });
        case "demotion": return db.patch(userId, { role: "manager" });
        case "inactive": return db.patch(userId, { isActive: false });
        case "visit": return db.patch(orgId, { memberVisitAt: 1 });
        case "company link": return db.insert("associations", { orgId, association: "contact_account", fromId: id, toId: "newEmployer", active: true, primary: true });
        case "register email": return store.putContacts(orgId, [{ ...person(id), email: "mine@example.com" }]);
        case "switch": return mutation("api.credits.setNightlyEmails", { enabled: false });
        case "contact": return db.insert("suppressions", { orgId, contactId: id, state: "active" });
        case "domain": return suppress("domain", account.domain);
        case "Root": return suppress("domain", "other.org");
        case "web": return db.insert("webPeopleSuppressions", { domain: account.domain, nameKey: "buyertaylor" });
        case "no ICP": return store.putAccounts(orgId, [{ ...account, icpIds: [] }]);
        case "same click": return handlers["records.ts"].findEmail.handler(ctx, { accountId: account.id, contactId: id });
      }
      const values = condition === "other email" ? { additionalEmails: ["other@example.com"] } :
        condition === "email" ? { email: "mine@example.com" } : condition === "status" ? { emailStatus: "invalid" } :
        condition === "linkedin" ? { linkedinUrl } : condition === "other phone" ? { additionalPhones: [phone] } :
        condition === "phone" ? { phone } : { title: "VP Sales" };
      const out = await mutation("internal.objects.writeFor", { orgId, userId, object: "contact", id, values, admitted: [], handedOver: true,
        row: { snapshot: { id, fullName: person(id).fullName, updatedAt: 1 } }, idempotencyKey: "manual-" + id }) as { streamId: string };
      assert.ok(out.streamId);
      if (condition === "archived") await mutation("internal.objects.lifecycleFor", { orgId, userId, object: "contact", id, op: "delete" });
      if (condition === "merged") await db.patch(out.streamId, { mergedInto: "canonEntities:other" });
      if (condition === "left") await db.insert("facts", { entityId: out.streamId, attribute: "custom.still_at_company", value: false, status: "accepted" });
      if (condition.includes("phone")) await suppress("phone", phone);
      if (condition === "linkedin") await suppress("linkedin", linkedinUrl);
    };
    inFlight = async () => { await change(); changed = true; };
    await start();
    const result = await drain();
    assert.ok(changed);
    assert.equal(result.credits, 0);
    assert.equal(db.rows("facts").filter(f => f.attribute === "email" && f.sourceKind === "enrichment" && f.value).length, condition === "same click" ? 1 : 0);
  });
}

test("a known opted-out guess never reaches verification", async () => {
  const { db, start, drain } = setup(["Buyer"]);
  await db.insert("emailDomainPatterns", { domain: account.domain, pattern: "first.last" });
  await db.insert("suppressions", { orgId, kind: "email", value: "buyer.taylor@example.com", source: "unsubscribe", state: "active" });
  await start();
  await drain();
  assert.deepEqual(verifications, []);
});

test("the free finder runs without an outstanding paid reservation", async () => {
  const { db, start, drain } = setup(["Buyer"]);
  let seen = -1;
  atFreeFinder = () => { seen = db.rows("moduleRateLimits").filter(r => String(r.key).includes(":reservation:") && r.count).length; };
  await start();
  await drain();
  assert.equal(seen, 0);
});

test("provider errors continue up to three consecutive failures", async () => {
  const { db, start, drain } = setup(["Fail1", "Fail2", "Fail3", "Fail4"]);
  await start();
  await drain();
  assert.deepEqual(calls, ["Fail1", "Fail2", "Fail3"]);
  for (const row of db.rows("nightlyEmailAttempts")) await db.patch(row._id, { at: Date.now() - (row.contactId === "Fail2" ? 6 : 8) * 86_400_000 });
  await db.patch(orgId, { nightlyEmailRun: undefined });
  await start();
  await drain();
  assert.deepEqual(calls.slice(3), ["Fail4", "Fail1", "Fail3"]);
});

test("an agent cannot revive an idle workspace", async () => {
  const { db, mutation } = setup([], { memberVisitAt: 1 });
  agent = true;
  await mutation("api.credits.setNightlyEmails", { enabled: true });
  assert.equal((await db.get(orgId))?.memberVisitAt, 1);
});

test("a preview cannot edit the switch", async () => {
  const { db, drain } = setup([]);
  await db.insert("accessPreviews", { userId, orgId, asUserId: "users:second", expiresAt: Date.now() + 100000 });
  assert.equal((await drain()).canManage, false);
});

test("a failed page logs only the run identity and a stale cursor cannot strand the next night", async () => {
  const { start, drain, db } = setup([], { nightlyEmailScan: { cursor: "old", retry: false } });
  records = { ...records, listRegister: async () => { throw new Error("private record data"); } };
  errors.length = 0;
  await start();
  const status = await drain();
  assert.ok(status.lastRun.reason);
  assert.equal(errors.length, 1);
  assert.ok(JSON.stringify(errors).includes(orgId));
  assert.ok(!JSON.stringify(errors).includes("private record data"));
  assert.equal((await db.get(orgId))?.nightlyEmailScan, undefined);
});

test("a fresh buyer after ten thousand rows precedes retries even when the top misses are due", async () => {
  const { db, store, start, drain } = setup([]);
  const rows = Array.from({ length: 10000 }, (_, i) => {
    const p = person("Miss" + String(i).padStart(5, "0"));
    return i < 20 || i >= 9998 ? p : { ...p, fullName: "Incomplete" };
  });
  await store.putContacts(orgId, rows);
  let reads = 0, pages = 0, batches = 0;
  const baseClient = records;
  records = { ...baseClient, get: async (...args) => { reads++; return baseClient.get(...args); },
    listRegister: async (...args) => { if (args[1] === "account") batches++; else pages++; return baseClient.listRegister(...args); } };
  await start();
  await drain();
  assert.equal(calls.length, 20);
  const old = Date.now() - 91 * 86_400_000;
  for (const row of [...db.rows("nightlyEmailAttempts"), ...db.rows("creditLedger")]) await db.patch(row._id, { at: old });
  await db.patch(orgId, { nightlyEmailRun: undefined });
  await start();
  await drain();
  console.log({ pages, batches, reads, attempts: calls.length, firstNew: calls[20] });
  assert.equal(calls[20], "Miss09998");
  assert.equal(calls[21], "Miss09999");
  assert.ok(reads <= 40);
  await store.putContacts(orgId, [person("Fresh")]);
  await db.patch(orgId, { nightlyEmailRun: undefined });
  await start();
  await drain();
  assert.equal(calls[40], "Fresh");
  assert.deepEqual(calls.slice(41), ["Miss00018", "Miss00019"]);
});

test("a dead worker cannot reopen a possibly billed call", async () => {
  for (const completed of [false, true]) {
    const { db, start, drain, mutation, expire } = setup(["Buyer"]);
    await start();
    if (completed) await drain();
    else {
      const startedAt = ((await db.get(orgId))?.nightlyEmailRun as { startedAt: number }).startedAt;
      const target = { startedAt, accountId: account.id, domain: account.domain, fullName: "Buyer Taylor", title: "VP Sales", icpIds: ["buyers"], phones: [] };
      await mutation("internal.nightlyEmails.reserve", { orgId, id: "Buyer", target, first: true, checked: false, step: "verify", email: "buyer@example.com" });
      await mutation("internal.nightlyEmails.reserve", { orgId, id: "Buyer", target, first: false, checked: true, step: "paid" });
    }
    const count = (prefix: string) => db.rows("moduleRateLimits").find(r => String(r.key).startsWith(prefix))?.count;
    assert.equal(count("lookup:month:"), 1);
    await expire();
    assert.equal(count("lookup:month:"), 1);
    assert.equal(count("lookup:shared:"), completed ? 26 : 27);
    assert.equal(db.rows("emailLookups")[0].count, 1);
  }
});

test("interleaved purchases, spending, lookups and saves follow the monthly free-only model", async t => {
  t.after(() => { now = undefined; });
  let seed = 1983;
  const draw = (bound: number) => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) % bound;
  const background = handlers["credits.ts"].backgroundCredits as unknown as (
    ctx: ReturnType<typeof setup>["ctx"], org: string, kind: "email" | "people", cost: number, save?: { ref: string; note: string }
  ) => Promise<string | null>;
  for (let trial = 0; trial < 16; trial++) {
    const { db, ctx, mutation } = setup([], { creditUnit: "credits" });
    let month = 0, free = 1000, bought = 0, saved = 0, other = 0;
    for (let step = 0; step < 120; ++step) {
      const event = draw(100);
      if (event < 3) { month++; free = 1000; saved = other = 0; }
      now = Date.UTC(2027, month, 10);
      const ref = "event-" + step;
      if (event < 3) continue;
      if (event < 10) {
        bought += draw(500);
        await db.patch(orgId, { creditBalanceMicro: bought * MICRO });
      } else if (event < 17) {
        const spend = draw(1100);
        const ok = await mutation("internal.credits.charge", { orgId, ref, amountMicro: spend * MICRO, note: "Manual" });
        assert.equal(ok, spend <= free + bought);
        if (ok) {
          bought -= Math.max(0, spend - free);
          free = Math.max(0, free - spend);
        }
      } else {
        const email = event >= 28, debit = email ? 5 : 20;
        const fits = free - debit >= 500 && saved * 5 + other + debit <= 300 && (email ? saved < 40 : other + debit <= 100);
        const save = event < 80;
        const why = await background(ctx, orgId, email ? "email" : "people", debit, save ? { ref, note: "Saved" } : undefined);
        assert.equal(!why, fits);
        if (save && fits) {
          free -= debit;
          if (email) saved++; else other += debit;
        }
      }
      const org = await db.get(orgId);
      assert.equal(org?.creditBalanceMicro ?? 0, bought * MICRO);
      const used = org?.freeCreditsMonth === creditMonth(now) ? org.freeCreditsUsedMicro : 0;
      assert.equal(used, (1000 - free) * MICRO);
      const emails = db.rows("creditLedger").filter(r => r.background === "email" && creditMonth(Number(r.at)) === creditMonth(now!));
      assert.equal(emails.length, saved);
      assert.ok(emails.every(r => r.freeMicro === 5 * MICRO && r.amountMicro === -5 * MICRO && !r.pending));
    }
  }
});

for (const [provider, merged] of [["salesforce", false], ["hubspot", false], ["salesforce", true]] as const) {
  test(provider + " write-back normalizes a CRM website" + (merged ? " and follows a merged employer" : ""), async () => {
    const { db, ctx, mutation, start, drain, store } = setup([]);
    await start();
    const domain = provider === "salesforce" ? "https://www.Example.com/about" : "WWW.EXAMPLE.COM";
    await mutation("internal." + provider + ".upsertAccounts", { orgId, accounts: [{ crmId: "a", name: account.name, domain }] });
    await mutation("internal." + provider + ".upsertContacts", { orgId, contacts: [{ crmId: "b", firstName: "Buyer ", lastName: "Taylor", title: "VP  Sales", phone: "+1 (415) 555-0123" }] });
    const project = handlers["objects.ts"].fakeRowsWithStreams as unknown as <T>(
      c: typeof ctx, org: string, object: string, rows: T[], contiguous: boolean
    ) => Promise<{ rows: T[] }>;
    const projected = async <T>(object: string, row: T) => {
      const stream = String(db.rows("canonExternalIds").find(r => r.provider === provider + ":" + object)!.entityId);
      return (await project(ctx, orgId, object, [{ ...row, stream }], false)).rows[0];
    };
    const company = await projected("account", { ...account, domain: "" });
    const buyer = await projected("contact", { ...person("Buyer"), fullName: "" });
    if (merged) {
      const link = await mutation("internal.associations.apply", { orgId, userId, command: { op: "link", fromId: buyer.id, toId: "old", primary: true } });
      assert.equal((link as { status: string }).status, "applied");
      await db.insert("canonEntities", { orgId, entityType: "account", projectionTable: "recordAccounts", projectionId: "old", mergedInto: company.stream });
      await db.insert("canonExternalIds", { orgId, entityId: company.stream, provider: "record:account", externalId: account.id });
    }
    assert.equal(company.domain, "example.com");
    assert.equal(buyer.fullName.trim().replace(/\s+/g, " "), "Buyer Taylor");
    await store.putAccounts(orgId, [company]);
    await store.putContacts(orgId, [{ ...buyer, fullName: buyer.fullName.trim().replace(/\s+/g, " ") }]);
    assert.equal((await drain()).credits, 5);
    assert.deepEqual(calls, ["Buyer"]);
  });
}

test("research-only anchors have no ledger fields and still use the company domain", async () => {
  const { start, drain, mutation } = setup(["Ari", "Dee", "Jay", "Zoe"]);
  await mutation("internal.canonEntities.anchorAccounts", { orgId, accounts: [{ recordId: account.id, name: account.name, domain: account.domain }] });
  await start();
  assert.equal((await drain()).emails, 4);
});

test("a Salesforce domain clear beats the old register domain", async () => {
  const { start, drain, mutation, db, store, ctx } = setup(["Buyer"]);
  const sync = (domain?: string) => mutation("internal.salesforce.upsertAccounts", {
    orgId, accounts: [{ crmId: "company", name: account.name, domain }],
  });
  await sync(account.domain);
  const stream = String(db.rows("canonExternalIds").find(r => r.provider === "salesforce:account")!.entityId);
  await start();
  await store.putAccounts(orgId, [{ ...account, stream }]);
  let cleared = false;
  inFlight = async () => {
    await sync();
    const view = handlers["objects.ts"].view as unknown as (
      c: typeof ctx, org: string, id: string, cap: number, defs: Map<string, unknown>, includeParties: boolean
    ) => ReturnType<typeof import("../convex/objects.ts").view>;
    const row = await view(ctx, orgId, stream, 100, new Map(), true);
    cleared = !!row?.meta.domain?.factId && row.values.domain == null;
  };
  const status = await drain();
  assert.ok(cleared);
  assert.equal(status.credits, 0);
});

test("stale candidates do not consume attempts or stop the run", async () => {
  const { db, start, drain, mutation } = setup(["Ari", "Dee", "Jay", "Zoe"]);
  await start();
  for (const id of ["Ari", "Dee", "Jay"]) await mutation("internal.objects.lifecycleFor", { orgId, userId, object: "contact", id, op: "delete", row: { snapshot: person(id) } });
  await drain();
  assert.deepEqual(calls, ["Zoe"]);
  assert.deepEqual(db.rows("nightlyEmailAttempts").map(r => r.contactId), ["Zoe"]);
});

for (const change of ["switch", "demote", "suppress", "shared limit"]) {
  test("before Hunter recheck " + change, async () => {
    const { db, start, drain, mutation } = setup(["Buyer"]);
    atFreeFinder = async () => {
      if (change === "switch") return mutation("api.credits.setNightlyEmails", { enabled: false });
      if (change === "demote") return db.patch(userId, { role: "manager" });
      if (change === "suppress") return db.insert("suppressions", { orgId, contactId: "Buyer", state: "active" });
      const day = new Date().toISOString().slice(0, 10);
      const key = "lookup:shared:" + day;
      const row = db.rows("moduleRateLimits").find(r => r.key === key);
      return row ? db.patch(row._id, { count: 2500 }) : db.insert("moduleRateLimits", { key, count: 2500, windowStart: Date.parse(day) });
    };
    await start();
    const status = await drain();
    assert.deepEqual(calls, []);
    if (change === "shared limit") {
      assert.ok(status.lastRun.reason);
      assert.equal(status.lastRun.failures ?? 0, 0);
      assert.equal(db.rows("nightlyEmailAttempts").length, 0);
    }
  });
}

for (const source of ["free", "hunter"]) {
  test("a suppressed address from " + source + " is never verified", async () => {
    const { db, start, drain } = setup(["Unsure"]);
    const value = "unsure7@example.com";
    if (source === "free") freeEmail = value;
    await db.insert("suppressions", { orgId, kind: "email", value, state: "active", source: "unsubscribe" });
    await start();
    await drain();
    assert.deepEqual(verifications, []);
  });
}

test("only an actual verification uses check money and pending verification is a failure", async () => {
  const { db, start, drain } = setup(["Miss", "Unsure"]);
  await start();
  await drain();
  assert.equal(db.rows("moduleRateLimits").find(r => String(r.key).startsWith("lookup:shared:"))?.count, 29);
  assert.deepEqual(db.rows("nightlyEmailAttempts").map(r => r.outcome), ["miss", "failed"]);
});

test("addresses the checker is still deciding on don't stop the night as failures do", async () => {
  for (const [name, reached] of [["Unsure", true], ["Fail", false]] as const) {
    const { db, start, drain } = setup([name + "A", name + "B", name + "C", "Zoe"]);
    await start();
    const { lastRun } = await drain();
    assert.equal(calls.includes("Zoe"), reached);
    assert.equal(lastRun.reason, reached ? "No more eligible people." : "Three searches failed in a row.");
    assert.deepEqual(db.rows("nightlyEmailAttempts").map(r => r.outcome), ["failed", "failed", "failed", ...reached ? ["saved"] : []]);
  }
});

test("a new buyer above a partial page comes before due retries", async () => {
  const { db, start, drain } = setup(["Ari", "Miss", "Zoe"], { nightlyEmailScan: { after: { fit: 100, id: "Jay" }, retry: false } });
  await db.insert("nightlyEmailAttempts", { orgId, contactId: "Miss", at: 1, outcome: "miss" });
  await start();
  await drain();
  assert.deepEqual(calls, ["Zoe", "Ari", "Miss"]);
});

test("job checks prioritize bounces, keep interrupted attempts and debit only saved searches with rows", async () => {
  const { db, ctx, store, mutation, drain } = setup([], { nightlyPeopleOwner: userId });
  await store.putAccounts(orgId, [account]);
  const names = ["Blocked", "Suppressed", "Miss", "Fail", "Moved", "Listed"];
  await store.putContacts(orgId, names.map(id => ({ ...person(id), linkedinUrl: "https://linkedin.com/in/" + id, email: id.toLowerCase() + "@example.com" })));
  await db.insert("suppressions", { orgId, kind: "email", value: "suppressed@example.com", source: "unsubscribe", state: "active" });
  await db.insert("observations", { orgId, subject: { object: "contact", contactId: "Listed" }, observedAt: Date.now(),
    body: { type: "email", event: { kind: "received", reply: "bounce", hardBounce: true } } });
  const run = async () => {
    await db.patch(orgId, { nightlyPeopleRun: undefined });
    await Promise.all([1, 2].map(() => mutation("internal.nightlyPeople.start", { orgId })));
    return drain();
  };
  const status = await run();
  assert.equal(status.peopleCredits, 2);
  assert.equal(status.peopleLastRun.completed, 3);
  assert.ok(status.peopleLastRun.reason);
  assert.deepEqual(calls, ["Listed", "Fail,Miss,Moved", "Fail", "Moved"]);
  const checks = db.rows("employmentChecks");
  assert.equal(checks.length, 4);
  assert.equal(checks.find(c => c.contactId === "Fail")?.result, undefined);
  assert.equal((await run()).peopleCredits, 2);
  assert.equal(calls.length, 4);
  const move = checks.find(c => c.contactId === "Moved")!;
  await db.patch(move._id, { result: { ...move.result as object, month: "12-2025" } });
  await handlers["employmentChecks.ts"].respond.handler(ctx, { contactId: "Moved", at: move.at, destinationId: null, destinationName: "Next", decision: "dismiss" });
  await db.patch(move._id, { at: Date.now() - 31 * 86400000 });
  assert.equal((await run()).peopleCredits, 3);
  assert.equal((await db.get(move._id))?.decision, "dismissed");
});

async function checkPeople(names: string[]) {
  const w = setup([], { nightlyPeopleOwner: userId });
  await w.store.putAccounts(orgId, [account]);
  await w.store.putContacts(orgId, names.map(id => ({ ...person(id), linkedinUrl: "https://linkedin.com/in/" + id })));
  const run = async () => {
    await w.mutation("internal.nightlyPeople.start", { orgId });
    return w.drain();
  };
  return { ...w, run };
}

test("ten job checks share one page and the eleventh waits", async () => {
  const { run, db } = await checkPeople(Array.from("ABCDEFGHIJK"));
  const status = await run();
  assert.equal(status.peopleCredits, 10);
  assert.equal(status.peopleLastRun.completed, 10);
  assert.equal(db.rows("employmentChecks").length, 10);
  assert.deepEqual(calls, ["A,B,C,D,E,F,G,H,I,J"]);
});

test("an oversized shared count falls back to individual checks and an oversized name costs nothing", async () => {
  const { run, db } = await checkPeople(["Common", "Listed"]);
  assert.equal((await run()).peopleCredits, 1);
  assert.deepEqual(calls, ["Listed"]);
  assert.deepEqual(db.rows("employmentChecks").map(r => (r.result as { kind: string }).kind), ["unclear", "listed"]);
});

test("neither a namesake nor a move to another buyer's company borrows their employer evidence", async () => {
  const { store, db, run } = await checkPeople([]);
  await store.putAccounts(orgId, [nextCompany]);
  await store.putContacts(orgId, [
    { ...person("One"), fullName: "Alex Taylor", linkedinUrl: "linkedin.com/in/one" },
    { ...person("Two"), fullName: "Alex Taylor", linkedinUrl: "linkedin.com/in/two", accountId: nextCompany.id },
    movedPerson,
  ]);
  jobRows = (names, domains, past) => {
    if (past && names.includes("Alex") && domains.includes("next.org")) {
      return [{ ...pastRow, firstname: "Alex", profileUrl: "linkedin.com/in/one", lastCompanyWebsite: "third.org", lastCompanyName: "Third" }];
    }
    return names.includes("Moved") && domains.includes(past ? "example.com" : "next.org") ? [pastRow] : [];
  };
  const status = await run();
  const outcomes = Object.fromEntries(db.rows("employmentChecks").map(r => [r.contactId, (r.result as { kind: string }).kind]));
  assert.deepEqual(outcomes, { One: "unclear", Two: "unclear", Moved: "moved" });
  assert.equal(status.peopleCredits, 2);
});

test("a contact who carries a colleague's profile URL is not confirmed by the colleague's row", async () => {
  const { store, db, run } = await checkPeople(["Bob"]);
  const profileUrl = "https://linkedin.com/in/Bob";
  await store.putContacts(orgId, [{ ...person("Alice"), linkedinUrl: profileUrl }]);
  jobRows = names => names.includes("Bob") ? [{ firstname: "Bob", lastname: "Taylor", profileUrl, lastCompanyWebsite: "example.com" }] : [];
  const status = await run();
  const outcomes = Object.fromEntries(db.rows("employmentChecks").map(r => [r.contactId, (r.result as { kind: string }).kind]));
  assert.deepEqual(outcomes, { Alice: "unclear", Bob: "listed" });
  assert.equal(status.peopleCredits, 1);
});

test("one shared page plus two individual pages per buyer bounds nightly spend", async () => {
  const { run, db } = await checkPeople(Array.from("ABCDEFGHIJ"));
  for (const contactId of ["A", "B"]) await db.insert("sequenceEnrollments", { orgId, contactId, state: "active" });
  jobRows = ([name], _domains, past) => past
    ? [{ ...pastRow, firstname: name, profileUrl: "linkedin.com/in/" + name }]
    : [{ firstname: "Other", lastname: "Taylor" }];
  assert.equal((await run()).peopleCredits, 10);
  assert.equal(calls.length, 21);
});

test("an empty check leaves the last monthly credit for the next person on the page", async () => {
  const { db, run } = await checkPeople(["Miss", "Zoe"]);
  for (let i = 0; i < 99; i++) await db.insert("creditLedger", { orgId, background: "people", amountMicro: -MICRO, at: Date.now(), unit: "credits" });
  const status = await run();
  assert.equal(status.peopleCredits, 100);
  assert.equal(status.peopleLastRun.completed, 2);
  assert.deepEqual(calls, ["Zoe"]);
});

test("credit, access and switch stops have distinct reasons and cancel the paid page", async () => {
  const reasons = new Set<string>();
  for (const change of ["cap", "access", "switch"]) {
    const { db, ctx, run, mutation } = await checkPeople(["Ari", "Zoe"]);
    ctx.runMutation = async (ref, args) => {
      const result = await mutation(ref, args);
      if ((args as { next?: { step: string } }).next?.step === "verify") {
        if (change === "switch") await mutation("api.credits.setNightlyPeople", { enabled: false });
        if (change === "access") await db.patch(userId, { role: "manager" });
        if (change === "cap") await db.patch(orgId, { monthlyCreditCapMicro: 0 });
      }
      return result;
    };
    const status = await run();
    assert.equal(status.peopleCredits, 0);
    assert.ok(status.peopleLastRun.stopped && status.peopleLastRun.reason);
    reasons.add(status.peopleLastRun.reason);
    assert.deepEqual(calls, []);
  }
  assert.equal(reasons.size, 3);
});

test("switching off does not assign a cause to a historical job run", async () => {
  const prior = { startedAt: Date.now() - 7 * 86400000, attempts: 10 };
  const { mutation, drain } = setup([], { nightlyPeopleOwner: userId, nightlyPeopleRun: prior });
  await mutation("api.credits.setNightlyPeople", { enabled: false });
  assert.deepEqual((await drain()).peopleLastRun, prior);
});

test("an unreadable bounced contact leaves the other bounces and later buyers eligible", async () => {
  const { run, db } = await checkPeople(["Bad", "Good", "Buyer"]);
  for (const contactId of ["Bad", "Good"]) await db.insert("observations", { orgId, subject: { object: "contact", contactId }, observedAt: Date.now(),
    body: { type: "email", event: { kind: "received", reply: "bounce", hardBounce: true } } });
  const client = records;
  records = { ...client, listRegister: async (...args) => {
    if (args[2]?.filter?.[0]?.value === "Bad") throw new Error("Unreadable");
    return client.listRegister(...args);
  } };
  assert.equal((await run()).peopleCredits, 2);
  assert.deepEqual(calls, ["Good", "Buyer"]);
});

test("a refused page ends the run without charges and can retry after seven days", async t => {
  t.after(() => { now = undefined; });
  const { run, db, store } = await checkPeople(["Refused", "Listed"]);
  await store.putContacts(orgId, [{ ...person("Refused"), title: "Other", linkedinUrl: "https://linkedin.com/in/Refused" }]);
  await db.insert("observations", { orgId, subject: { object: "contact", contactId: "Refused" }, observedAt: Date.now(),
    body: { type: "email", event: { kind: "received", reply: "bounce", hardBounce: true } } });
  const status = await run();
  assert.equal(status.peopleCredits, 0);
  assert.ok(status.peopleLastRun.reason && status.peopleLastRun.stopped);
  assert.deepEqual(calls, ["Refused"]);
  const at = Number(db.rows("employmentChecks")[0].at);
  now = at + 6 * 86400000;
  await run();
  assert.deepEqual(calls, ["Refused", "Listed"]);
  now += 86400000;
  await run();
  assert.deepEqual(calls, ["Refused", "Listed", "Refused"]);
});

test("an opt-out during a job check prevents a second call, a saved result and a debit", async () => {
  const { db, store, mutation, drain } = setup([], { nightlyPeopleOwner: userId });
  await store.putAccounts(orgId, [account]);
  await store.putContacts(orgId, [{ ...person("Moved"), linkedinUrl: "https://linkedin.com/in/Moved" }]);
  inFlight = () => db.insert("suppressions", { orgId, contactId: "Moved", state: "active" });
  await mutation("internal.nightlyPeople.start", { orgId });
  assert.equal((await drain()).peopleCredits, 0);
  assert.deepEqual(calls, []);
  assert.equal(db.rows("employmentChecks")[0].result, undefined);
});

test("a profile edit in the ledger wins while the register still shows the person who was checked", async () => {
  const { db, store, mutation, drain } = setup([], { nightlyPeopleOwner: userId });
  const row = { ...person("Moved"), linkedinUrl: "https://linkedin.com/in/Moved" };
  await store.putAccounts(orgId, [account]);
  await store.putContacts(orgId, [row]);
  let edited = false;
  inFlight = async () => {
    if (calls.length !== 1) return;
    const edit = await mutation("internal.objects.writeFor", { orgId, userId, object: "contact", id: row.id,
      values: { linkedinUrl: "https://www.linkedin.com/in/other" }, admitted: [], handedOver: true,
      row: { snapshot: row }, idempotencyKey: "correct-profile" }) as { status: string };
    edited = edit.status === "applied";
  };
  await mutation("internal.nightlyPeople.start", { orgId });
  assert.equal((await drain()).peopleCredits, 0);
  assert.ok(edited);
  assert.equal(db.rows("employmentChecks")[0].result, undefined);
});

const movedPerson = { ...person("Moved"), linkedinUrl: "https://linkedin.com/in/Moved" };
const nextCompany = { ...account, id: "new-company", domain: "next.org", name: "Next" };

async function jobFixture(extra: Partial<ContactRow> = {}, linked = false) {
  const w = setup([], { nightlyPeopleOwner: userId });
  await w.store.putAccounts(orgId, [account, nextCompany]);
  await w.store.putContacts(orgId, [{ ...movedPerson, ...extra }]);
  if (linked) for (const company of [account, nextCompany]) await w.db.insert("associations", {
    orgId, association: "contact_account", fromId: "Moved", toId: company.id, active: true, primary: company === account,
  });
  await w.mutation("internal.nightlyPeople.start", { orgId });
  await w.drain();
  return { ...w, check: w.db.rows("employmentChecks")[0] };
}

test("a secondary employer is not a move", async () => {
  const { check } = await jobFixture({}, true);
  assert.equal((check.result as { kind: string }).kind, "unclear");
});

test("a register link follows the original company after undoing a merge", async () => {
  const redirected = { viaAccountId: nextCompany.id, viaTargetId: account.id };
  const { check } = await jobFixture(redirected);
  assert.equal(check.accountId, nextCompany.id);
});

test("a role without the company field sees no job check", async () => {
  const { db, ctx, check } = await jobFixture();
  await db.patch("users:second", { role: "rep" });
  await db.insert("accessPreviews", { orgId, userId, asUserId: "users:second", expiresAt: Date.now() + 60000 });
  await db.insert("rolePermissions", { orgId, role: "rep", rules: [{ object: "contact", fields: [{ apiName: "accountId", level: "hidden" }] }] });
  assert.equal(await handlers["employmentChecks.ts"].visible.handler(ctx, { row: { ...check, linked: account.id, secondary: [], emails: [], phones: [], gone: false } }), null);
});

test("erasing a person removes both kinds of nightly check", async () => {
  const { db, mutation } = await jobFixture();
  await db.insert("nightlyEmailAttempts", { orgId, contactId: "Moved", at: Date.now(), outcome: "miss" });
  await mutation("internal.observations.eraseContact", { orgId, contactId: "Moved" });
  assert.equal(db.rows("employmentChecks").length + db.rows("nightlyEmailAttempts").length, 0);
});

test("Accept leaves a namesake and the old person unchanged", async () => {
  const { store, ctx, check, db } = await jobFixture();
  const namesake = { ...person("Other"), accountId: nextCompany.id, fullName: movedPerson.fullName };
  await store.putContacts(orgId, [namesake]);
  const before = await store.allContacts(orgId);
  await assert.rejects(handlers["employmentChecks.ts"].respond.handler(ctx, { contactId: "Moved", at: check.at, destinationId: nextCompany.id, destinationName: nextCompany.name, decision: "accept" }), /Moved Taylor/);
  assert.deepEqual(await store.allContacts(orgId), before);
  assert.equal(db.rows("ledgerEntries").length, 0);
});

const jobs = handlers["employmentChecks.ts"];
const jobTarget = { profile: movedPerson.linkedinUrl, domain: "eu.example.com", company: "Example", fullName: movedPerson.fullName, at: Date.UTC(2026, 3) };
const pastRow = { firstname: "Moved", lastname: "Taylor", profileUrl: jobTarget.profile, lastCompanyWebsite: "next.org", lastCompanyName: "Next", lastJobStartDate: "01-2026" };

test("a current namesake without a usable matching profile rules out a move and a second search", () => {
  for (const profileUrl of [undefined, "bad", "https://linkedin.com/in/other"]) {
    const current = { leads: [{ ...pastRow, profileUrl }], total: 1 };
    assert.equal(needsPast(jobTarget, current), false);
    assert.equal(readEmployment(jobTarget, current, { leads: [pastRow], total: 1 }).kind, "unclear");
  }
});

test("only a bare source address can identify the next employer", () => {
  const verdict = (lastCompanyWebsite: string) => readEmployment(jobTarget, { leads: [], total: 0 },
    { leads: [{ ...pastRow, lastCompanyWebsite }], total: 1 }).kind;
  for (const url of ["https://opencorporates.com/companies/us_de/123", "https://jobs.next.org", "next.org/jobs", "next.org?hi", "next.org:443", "indeed.co.uk"]) {
    assert.equal(verdict(url), "unclear", url);
  }
  assert.equal(verdict("https://www.next.org/"), "moved");
});

test("a hidden destination never appears in a check, suggestion or record and cannot be acted on", async () => {
  const { ctx, store, db, check } = await jobFixture();
  await store.putAccounts(orgId, [{ ...nextCompany, ownerId: "users:second" }]);
  viewer = { ...admin, role: "rep" };
  await db.insert("rolePermissions", { orgId, role: "rep", rules: [{ object: "account", visibility: "own", unowned: true }] });
  const contactId = movedPerson.id;
  const personRead = await jobs.forPerson.handler(ctx, { contactId });
  const suggested = await jobs.suggestions.handler(ctx, { cursor: null });
  const record = await handlers["objects.ts"].read.handler(ctx, { id: contactId });
  assert.ok(record.contact);
  assert.deepEqual([personRead?.result?.kind, suggested.rows.length, record.employment?.result?.kind], [undefined, 0, undefined]);
  for (const decision of ["accept", "dismiss"]) {
    await assert.rejects(jobs.respond.handler(ctx, { contactId, at: check.at, decision, destinationId: null, destinationName: "Next" }), /no longer available/);
  }
  assert.equal((await db.get(check._id))?.decision, undefined);
});

test("a move identifies the CRM company and neither decision follows a rename", async () => {
  const { ctx, store, check } = await jobFixture();
  const contactId = movedPerson.id;
  await store.putAccounts(orgId, [{ ...nextCompany, name: "Unrelated Employer" }]);
  const shown = await jobs.forPerson.handler(ctx, { contactId });
  await store.putAccounts(orgId, [{ ...nextCompany, name: "Changed" }]);
  for (const decision of ["accept", "dismiss"]) {
    await assert.rejects(jobs.respond.handler(ctx, { contactId, at: check.at, decision, destinationId: shown.destinationId, destinationName: shown.result.company }), /no longer available/);
  }
  assert.equal(shown.result.company, "Unrelated Employer");
  assert.equal(shown.destinationId, nextCompany.id);
  assert.equal((await store.allContacts(orgId)).length, 1);
});

test("a company synced with a full website is recognized, and one without a website is not", async () => {
  const { ctx, db } = await jobFixture();
  const entityId = await db.insert("canonEntities", { orgId, entityType: "account", projectionTable: "recordAccounts", projectionId: nextCompany.id, label: "Next" });
  const set = (version: number, value: string | null) => db.insert("ledgerEntries", { orgId, streamId: entityId, version, object: "account", shard: 0, seq: version, observedAt: version,
    source: { kind: "salesforce", ref: "001:" + version }, actor: { kind: "integration", id: "salesforce" },
    body: { kind: "assert", status: "accepted", assertions: [{ fieldId: "domain", value }] } });
  const read = async () => { const shown = await jobs.forPerson.handler(ctx, { contactId: movedPerson.id }); return shown && [shown.result.kind, shown.destinationId]; };
  await set(1, "https://www.next.org/");
  assert.deepEqual(await read(), ["moved", nextCompany.id]);
  // A page on another company's site doesn't make the two one company.
  await set(2, "https://www.next.org/partners/other-business");
  assert.equal(await read(), null);
  await set(3, null);
  assert.equal(await read(), null);
});

test("a company that claims the address without being listed there is not offered as a new one", async () => {
  const { ctx, db, store } = await jobFixture();
  await store.putAccounts(orgId, [{ ...nextCompany, domain: "elsewhere.org" }]);
  const read = async () => { const shown = await jobs.forPerson.handler(ctx, { contactId: movedPerson.id }); return shown && [shown.result.kind, shown.destinationId]; };
  // Research ties an address to a company without a claim, and nothing takes it back when the website changes.
  const holder = await db.insert("canonEntities", { orgId, entityType: "account", projectionTable: "recordAccounts", projectionId: nextCompany.id, label: "Next" });
  await db.insert("canonExternalIds", { orgId, entityId: holder, provider: "domain", externalId: "next.org" });
  assert.deepEqual(await read(), ["moved", null]);
  // A company merged into another keeps its claim, and one synced from the CRM claims the address before it is listed.
  await db.insert("canonExternalIds", { orgId, entityId: holder, provider: "unique:account.domain", externalId: "next.org" });
  assert.equal(await read(), null);
});

test("a parent or sibling is not a move", async () => {
  const { ctx, db } = await jobFixture();
  const parent = (fromId: string, toId: string) => db.insert("associations", { orgId, association: "account_parent", fromId, toId, active: true });
  const edge = await parent(account.id, nextCompany.id);
  const read = () => jobs.forPerson.handler(ctx, { contactId: movedPerson.id });
  assert.equal((await read()).result.kind, "unclear");
  await db.patch(edge, { toId: "parent" });
  await parent(nextCompany.id, "parent");
  assert.equal((await read()).result.kind, "unclear");
});

test("a new destination that appeared since display requires a fresh decision, and duplicates are unclear", async () => {
  const { ctx, store, check } = await jobFixture();
  const contactId = movedPerson.id;
  await assert.rejects(jobs.respond.handler(ctx, { contactId, at: check.at, decision: "dismiss", destinationId: null, destinationName: "Next" }), /no longer available/);
  await store.putAccounts(orgId, [{ ...nextCompany, id: "duplicate" }]);
  assert.equal((await jobs.forPerson.handler(ctx, { contactId })).result.kind, "unclear");
});

test("an incomplete company roster stops Accept before adding a contact", async () => {
  const { ctx, store, check, db } = await jobFixture();
  await store.putContacts(orgId, Array.from({ length: 201 }, (_, i) => ({ ...person("Other" + i), accountId: nextCompany.id })));
  const accept = () => jobs.respond.handler(ctx, { contactId: movedPerson.id, at: check.at, decision: "accept",
    destinationId: nextCompany.id, destinationName: nextCompany.name });
  await assert.rejects(accept(), /Next.*Moved Taylor/);
  for (let i = 0; i < 201; i++) await db.insert("associations", {
    orgId, association: "contact_account", fromId: "Other" + i, toId: nextCompany.id, active: true, primary: true,
  });
  await assert.rejects(accept(), /Next.*Moved Taylor/);
  assert.equal((await store.allContacts(orgId)).length, 202);
});
