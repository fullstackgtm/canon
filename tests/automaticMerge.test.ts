import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { automaticMerge } from "../convex/lib/objects/automaticMerge.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("every contact reference has an automatic merge check or an explicit exclusion", () => {
  const schema = loadConvex(["schema.ts"])["schema.ts"] as unknown as {
    default: { tables: Record<string, { validator: { json: unknown } }> };
  };
  const tables = Object.entries(schema.default.tables)
    .filter(([, t]) => /"(?:contactIds?|recordId|objectId|matchId|subjectId|toId|fromId|args|data)":/i.test(JSON.stringify(t.validator.json))).map(([table]) => table);
  assert.ok(tables.includes("dealContacts"));
  const source = ["convex/lib/automaticMergeFacts.ts", "convex/lib/contactWork.ts", "convex/nightlyMerges.ts"].map(p => readFileSync(p, "utf8")).join("\n");
  const checked = new Set(Array.from(source.matchAll(/\.query\("([^"]+)"\)/g), m => m[1]));
  if (source.includes("contactHasShare(")) checked.add("moduleShareGrants");
  if (source.includes("checkPersonReferences(")) checked.add("moduleDocs");
  const excluded = new Set([
    "moduleEvents", "feedItems", "recordMerges", // History. Live documents and merged status are checked separately.
    "enrichmentMatches", // Company domain matches.
    "fieldConsolidationWrites", "cliRuns", "crmOpportunities", // External CRM object ids.
    "automationRules", "automationVersions", // Rule templates. Actual runs are checked by stream.
    "piResearchSteps", "researchRuns", "researchTraces", // Research samples, outcomes and traces. Writes are checked on the ledger.
    "fakeRecordAccounts", "fakeRecordContacts", "fakeRecordHistory", // The in-memory fake has no nightly scan.
    "callRecordings", "leadScores", "touchpoints", // Legacy crmContacts ids cannot identify a register person.
    "conversations", // conversationContacts indexes every participant.
    "calendarEventLinks", // Activity targets are checked in the ledger and associations.
    "dealPlays", // Research batch. Actual play links are in dealPlayPeople and dealPlaySteps.
    "nightlyEmailAttempts", // Automated lookup, not a sent email.
    "companyPeopleRuns", // Automated fill output.
    "enquiries", // Read under its person's survivor (lib/enquiries.ts, enquiries.ts).
    "emailFiles", // The email they went on is checked (emailSends), and they open under its person's survivor (dealEmails.ts fileFor). One on no email is deleted after a day.
    "contactLooks", // One look for ways to reach a person; what it found is on the person, and it can be looked again.
    "unansweredEmails", // Read under its person's survivor (lib/unanswered.ts sentEmail).
    "meetingOffers", // Read under its person's survivor (meetingOffers.ts).
    "oauthStates", // The page a sign-in returns to, for fifteen minutes.
    "notifications", // A waiting reply is read under its person's survivor (lib/buyerReplies.ts).
  ]);
  assert.deepEqual(tables.filter(t => !checked.has(t) && !excluded.has(t)), []);
});

test("automatic merges leave bridged groups, shared mailboxes and service-only differences for review", () => {
  const row = (id: string, values: Record<string, unknown>) => ({
    id, updatedAt: 1, born: 1, company: "one", values: { fullName: "Anna Diaz", ...values },
  });
  const email = "anna.diaz@example.org", linkedinUrl = "linkedin.com/in/anna-diaz";
  const facts = { now: 86_400_001, size: 2, worked: [], dismissed: false, left: [] };
  const keep = row("a", { email, linkedinUrl });
  const named = (fullName: string, local: string, emailStatus?: string) => automaticMerge(
    ["a", "b"].map(id => row(id, { fullName, email: local + "@example.org", emailStatus })), facts);
  assert.ok("survivorId" in named("José Díaz", "jose.diaz", "valid"));
  assert.ok("reason" in named("José Díaz", "josdaz"));
  assert.ok("reason" in named("Dr Diaz", "dr.diaz"));
  assert.ok("reason" in named("Anna Jr", "anna.jr"));
  for (const status of ["catch_all", "not_checked", "invalid", "found"]) assert.ok("reason" in named("Anna Diaz", "anna.diaz", status));
  assert.deepEqual(automaticMerge([row("b", { email }), keep], facts), { survivorId: "a", loserIds: ["b"], rule: "email" });
  for (const rows of [
    [keep, row("b", { email }), row("c", { linkedinUrl })],
    ["a", "b"].map(id => row(id, { email: "sales@example.org" })),
    ["a", "b"].map(id => row(id, { email: "diaz@example.org" })),
    ["a", "b"].map(id => row(id, { email: "anna@example.org" })),
    [keep, { ...row("b", { email }), updatedAt: 2 }],
    [keep, row("b", { email, additionalPhones: ["123"] })],
    [keep, row("b", { email, custom: { region: "east" } })],
  ]) assert.ok("reason" in automaticMerge(rows, { ...facts, size: rows.length }));
  for (const patch of [{ size: 3 }, { left: ["a"] }, { dismissed: true }]) {
    assert.ok("reason" in automaticMerge([keep, row("b", { email })], { ...facts, ...patch }));
  }
});

test("the notice limits the first run and the weekly limit counts only merges still in effect", async () => {
  const orgId = "organizations:1";
  const modules = loadConvex(["nightlyMerges.ts", "organizations.ts"], {
    "lib.ts": real => ({ ...real, getCurrentUser: async () => ({ orgId, role: "member", _id: "rep" }) }),
  });
  const nightly = modules["nightlyMerges.ts"];
  const db = memoryDb({
    organizations: [{ _id: orgId }],
    users: [{ _id: "users:1", isActive: true, name: "Admin", role: "admin", orgId }],
  });
  const pair = { name: "Anna Diaz", survivorId: "a", loserIds: ["b"] };
  const later = { ...pair, survivorId: "c", loserIds: ["d"] };
  const admit = (startedAt: number) => nightly.admit.handler({ db }, {
    orgId, startedAt, plans: [pair, later], people: 100, skipped: 0, failed: 0, partial: false,
  });
  const id = await db.insert("automaticMergeSettings", { orgId });
  const state = () => db.rows("automaticMergeSettings")[0].state as {
    enabled: boolean; notice?: { after: number }; run: { merged: number };
  };
  const scan = async (startedAt: number, initial: object) => db.patch(id, {
    state: { ...initial, enabled: true, run: { phase: "scan", startedAt, merged: 0 } },
  });
  const t = Date.now() - 1000;
  const expired = t - 11 * 60_000;
  await scan(expired, {});
  assert.equal(await admit(expired), null);
  await scan(t, {});
  await nightly.admit.handler({ db }, { orgId, startedAt: t, plans: [], people: 100, skipped: 0, failed: 0, partial: false });
  assert.equal(db.rows("notifications").length, 0);
  await scan(t + 1, {});
  await nightly.admit.handler({ db }, { orgId, startedAt: t + 1, plans: [pair], people: 100, skipped: 0, failed: 0, partial: false });
  assert.ok(state().notice!.after > Date.now() + 2 * 86_400_000);
  assert.equal(db.rows("notifications").length, 1);
  const auth = { getUserIdentity: async () => ({ subject: "rep", email: "rep@example.test", emailVerified: true }) };
  const memberOrg = await modules["organizations.ts"].current.handler({ db, auth }, {});
  assert.ok(memberOrg && !("automaticMerges" in memberOrg));
  await scan(t + 2, { ...state(), notice: { ...state().notice, after: t } });
  assert.deepEqual(await admit(t + 2), [pair]);
  assert.equal(await admit(t + 2), null);
  await nightly.finish.handler({ db }, { orgId, startedAt: t + 2, reason: "Timeout" });
  await scan(t + 3, state());
  assert.deepEqual(await admit(t + 3), [pair]);
  await nightly.finish.handler({ db }, { orgId, startedAt: t + 3, summary: { failed: 0, skipped: 1 } });
  assert.ok(state().notice);
  await scan(t + 4, state());
  assert.deepEqual(await admit(t + 4), [pair]);
  state().run.merged = 1;
  const transfer = await db.insert("workspaceImports", { orgId, status: "running" });
  await nightly.finish.handler({ db }, { orgId, startedAt: t + 4 });
  assert.ok(state().notice);
  await db.delete(transfer);
  await scan(t + 4.5, state());
  await nightly.admit.handler({ db }, { orgId, startedAt: t + 4.5, plans: [], people: 100, skipped: 1, failed: 0, partial: false });
  const reviewing = structuredClone(state());
  await nightly.finish.handler({ db }, { orgId, startedAt: t + 4.5 });
  assert.equal(state().notice, undefined);
  await scan(t + 5, reviewing);
  assert.deepEqual(await admit(t + 5), [pair]);
  state().run.merged = 1;
  await nightly.finish.handler({ db }, { orgId, startedAt: t + 5 });
  assert.equal(state().notice, undefined);
  const recent = { orgId, automaticAt: Date.now(), losers: ["a", "b", "c"] };
  await db.insert("recordMerges", { ...recent, undoneAt: Date.now() });
  await db.insert("recordMerges", { ...recent, automaticAt: Date.now() - 8 * 86_400_000 });
  await db.insert("recordMerges", recent);
  const listed = { notice: { after: t, plans: [pair, later] } };
  await scan(t + 6, listed);
  assert.deepEqual(await admit(t + 6), [pair, later]);
  await db.insert("recordMerges", { ...recent, losers: ["e"] });
  await scan(t + 7, listed);
  assert.deepEqual(await admit(t + 7), [pair]);
  assert.equal(state().enabled, true);
  assert.equal(db.rows("notifications").length, 1);
});

test("nothing merges before a list named it, and the lists follow the seven-day limit", async () => {
  const orgId = "organizations:1";
  const nightly = loadConvex(["nightlyMerges.ts"], {
    "permissions.ts": real => ({ ...real, unrestrictedUser: async () => ({ _id: "users:1", role: "admin", orgId }) }),
  })["nightlyMerges.ts"];
  const db = memoryDb({ organizations: [{ _id: orgId }], users: [{ _id: "users:1", isActive: true, name: "Admin", role: "admin", orgId }] });
  const groups = Array.from({ length: 30 }, (_, i) => ({ name: "Anna", survivorId: "a" + i, loserIds: ["b" + i] }));
  type State = { enabled: boolean; offset?: number; noticedAt?: number; notice?: { after: number; plans: typeof groups }; run: { reason?: string; merged: number } };
  const id = await db.insert("automaticMergeSettings", { orgId, state: { enabled: true } });
  const state = () => db.rows("automaticMergeSettings")[0].state as State;
  let startedAt = Date.now() - 1000;
  /** One night after an open list's three days: the scan finds `plans` and merges what it may. Returns the merged and the listed groups. */
  const night = async (plans: typeof groups, failed = 0, daysOver = 0) => {
    const before = state();
    await db.patch(id, { state: { ...before, notice: before.notice && { ...before.notice, after: Date.now() - 1 - daysOver * 86_400_000 },
      run: { phase: "scan", startedAt: ++startedAt, merged: 0, skipped: 0, failed: 0, partial: false } } });
    const merged: typeof groups = await nightly.admit.handler({ db }, { orgId, startedAt, plans, people: 1000, skipped: 0, failed, partial: true, nextOffset: 200 });
    for (const p of merged) {
      assert.ok(before.notice?.plans.some(l => l.survivorId === p.survivorId));
      await db.insert("recordMerges", { orgId, automaticAt: Date.now(), losers: p.loserIds });
    }
    state().run.merged = merged.length;
    await nightly.finish.handler({ db }, { orgId, startedAt, summary: { failed, skipped: 0 } });
    return [merged.length, state().notice?.plans.length];
  };
  assert.deepEqual(await night(groups), [0, 20]);
  assert.equal(state().offset, undefined);
  // The admin merged the listed groups by hand. The ten the list had no room for get their own.
  const rest = groups.slice(20);
  assert.deepEqual(await night(rest), [0, undefined]);
  assert.deepEqual(await night(rest), [0, 10]);
  assert.equal(state().offset, 200);
  assert.deepEqual(await night(rest), [10, undefined]);
  // A single new group in a workspace that merged before is listed as well.
  assert.deepEqual(await night(groups.slice(0, 1)), [0, 1]);
  assert.deepEqual(await night(groups.slice(0, 1)), [1, undefined]);
  assert.deepEqual(await night(groups), [0, 9]);
  assert.deepEqual(await night(groups), [9, undefined]);
  assert.deepEqual(await night(groups), [0, undefined]);
  assert.match(state().run.reason!, /20 people in seven days/);
  assert.equal(db.rows("notifications").length, 1);
  // A week later there is room and another notice. A group that errors every night can't keep the list open for good.
  for (const merge of db.rows("recordMerges")) await db.delete(merge._id);
  await db.patch(id, { state: { ...state(), noticedAt: Date.now() - 8 * 86_400_000 } });
  assert.deepEqual(await night(rest), [0, 10]);
  assert.equal(db.rows("notifications").length, 2);
  assert.deepEqual(await night([], 1), [0, 10]);
  assert.deepEqual(await night([], 1, 8), [0, undefined]);
  // Switched off and on again, a list whose date has passed starts over.
  assert.deepEqual(await night(rest), [0, 10]);
  assert.equal(state().offset, 200);
  for (const enabled of [false, true]) await nightly.setEnabled.handler({ db }, { enabled });
  assert.equal(state().offset, undefined);
  assert.deepEqual(await night(rest), [0, 10]);
  assert.equal(state().enabled, true);
});

test("module references include batch members, queued calls and upgrades, confined to the workspace", async () => {
  const nightly = loadConvex(["nightlyMerges.ts"])["nightlyMerges.ts"];
  const orgId = "org";
  const ids = ["con_123", "con_s_abc", "con_345", "con_456", "con_key", "streamOfNewerCopy", "con_567"];
  const db = memoryDb({ moduleDocs: [
    { collection: "enrollPages", data: { batch: [ids[0]] } },
    { collection: "queue", data: { key: "call/" + ids[1] + "/1" } },
    { collection: "pending", data: {}, next: { data: { member: ids[2] } } },
    { collection: "audience", data: { members: [ids[3]] } },
    { collection: "notes", key: ids[4], data: {} },
    { collection: "children", parentKey: ids[5], data: {} },
    { collection: "other", data: { person: ids[6] }, orgId: "other" },
  ].map((r, i) => ({ _id: String(i), orgId, ...r })) });
  const page = await nightly.referencesPage.handler({ db }, { orgId, ids, cursor: null, source: "docs" });
  assert.deepEqual([...page.linked].sort(), ids.slice(0, 6).sort());
});

test("an incomplete module scan cannot admit a group", async () => {
  const group = { rows: [{ id: "con_a" }, { id: "con_b" }], size: 2, linked: [], through: {} };
  let now = 0;
  const nightly = loadConvex(["nightlyMerges.ts"], {
    "records.ts": real => ({ ...real, clientFor: () => ({ automaticDuplicates: async () => ({ people: 2, total: 1, groups: [group] }) }) }),
  }, { Date: class extends Date { static now() { return now; } } })["nightlyMerges.ts"];
  const results: {reason?: string}[] = [];
  await nightly.scan.handler({
    runQuery: async (_: unknown, a: { source?: string }) => {
      if (!a.source) return { survivorId: "con_a", loserIds: ["con_b"] };
      now += 9 * 60_000;
      return { linked: [], isDone: false, continueCursor: "more" };
    },
    runMutation: async (_: unknown, a: object) => { results.push(a); return null; },
  }, { orgId: "org", startedAt: now });
  assert.equal(results.length, 1);
  assert.ok(results[0].reason);
});

test("personal enrichment and values waiting for review protect both copies", async () => {
  const orgId = "org";
  const nightly = loadConvex(["nightlyMerges.ts"], {
    "objects.ts": real => ({ ...real, registerStreamOf: async () => null,
      view: async (_: unknown, __: unknown, streamId: string) => ({ streamId, version: 1, object: "contact", complete: true, lifecycle: { status: "active" }, meta: {} }) }),
    "ledgerFeed.ts": real => ({ ...real, shardHeads: async () => ({}) }),
    "recordMerges.ts": real => ({ ...real, checkDismissals: async () => {} }),
    "lib/recipes.ts": real => ({ ...real, orgRecipe: async () => ({}) }),
  })["nightlyMerges.ts"];
  const rows = ["con_a", "con_b"].map(id => ({
    id, stream: "stream-" + id.slice(4), accountId: "a", liveCompany: "a", fullName: "Anna Diaz", companyStream: null, companyDomain: "example.org",
    updatedAt: 1, born: 1, ledgerVersion: 1, version: 1, source: "pdl", origins: ["pdl"], sfId: null, custom: null,
    accountLedger: null, email: null, linkedinUrl: "linkedin.com/in/anna-diaz", phone: null, title: null, additionalEmails: null,
    additionalPhones: null, emailStatus: null, status: "active", ownerId: null, leadStatus: null, lifecycleStage: null, deletedAt: null, mergedInto: null,
  }));
  const db = memoryDb({ canonEntities: rows.map(r => ({ _id: r.stream })) });
  const inspect = () => nightly.candidate.handler({ db }, { orgId, json: JSON.stringify({ rows, size: 2, linked: [], through: {} }) });
  const actor = { kind: "integration", id: "feed" };
  for (const r of rows) await db.insert("ledgerEntries", { orgId, streamId: r.stream, actor, body: { kind: "assert", status: "accepted" }, source: { kind: "enrichment", ref: "phone" }, observedAt: 1 });
  assert.equal((await inspect()).survivorId, "con_a");
  const check = await db.insert("employmentChecks", { orgId, contactId: "con_b", phase: "current", dismissed: [] });
  assert.ok("reason" in await inspect());
  await db.patch(check, { phase: "done", result: { kind: "listed" } });
  assert.equal((await inspect()).survivorId, "con_a");
  await db.patch(check, { result: { kind: "moved" } });
  assert.ok("reason" in await inspect());
  await db.patch(check, { decision: "dismissed", dismissed: ["move"] });
  assert.equal((await inspect()).survivorId, "con_b");
  await db.delete(check);
  const waiting = await db.insert("pendingActions", { orgId, status: "pending", expiresAt: Date.now() + 60_000, args: { targets: ["stream-b"] } });
  assert.equal((await inspect()).survivorId, "con_b");
  await db.delete(waiting);
  const patch = await db.insert("patchPlans", { orgId, status: "draft", args: {}, document: { "stream-b": true }, valueOverrides: { size: BigInt(5) } });
  assert.equal((await inspect()).survivorId, "con_b");
  await db.delete(patch);
  const large = await Promise.all(Array.from({ length: 6 }, () => db.insert("patchPlans", { orgId, status: "draft", document: "x".repeat(750_000) })));
  assert.match((await inspect()).reason, /pending changes/);
  for (const row of large) await db.delete(row);
  for (let i = 0; i < 101; i++) await db.insert("pendingActions", { orgId, status: "pending", expiresAt: 1, args: { targets: ["con_b"] } });
  assert.equal((await inspect()).survivorId, "con_a");
  const entry = db.rows("ledgerEntries")[0];
  await db.patch(entry._id, { observedAt: Date.now() });
  assert.ok("reason" in await inspect());
  await db.patch(entry._id, { observedAt: 1 });
  for (const r of rows) await db.insert("proposalQueue", { orgId, streamId: r.stream });
  assert.ok("reason" in await inspect());
  for (const r of db.rows("proposalQueue")) await db.delete(r._id);
  for (const kind of ["user", "agent"]) {
    for (const r of db.rows("ledgerEntries")) await db.patch(r._id, { actor: { kind, id: "rep" } });
    assert.ok("reason" in await inspect());
  }
});

test("a workspace unknown to the register finishes without an error", async () => {
  const nightly = loadConvex(["nightlyMerges.ts"], {
    "records.ts": real => ({ ...real, clientFor: () => ({ automaticDuplicates: async () => null }) }),
  })["nightlyMerges.ts"];
  const results: { reason?: string }[] = [];
  await nightly.scan.handler({ runMutation: async (_: unknown, a: object) => results.push(a) }, { orgId: "org", startedAt: 1 });
  assert.equal(results.length, 1);
  assert.equal(results[0].reason, undefined);
});

test("an open list is checked to its end even when its first groups grew", async () => {
  const groups = Array.from({ length: 24 }, (_, i) => ({ size: i < 23 ? 9 : 2, linked: [], through: {},
    rows: Array.from({ length: i < 23 ? 9 : 2 }, (_, j) => ({ id: `p${i}-${j}`, stream: `s${i}-${j}` })) }));
  const nightly = loadConvex(["nightlyMerges.ts"], {
    "records.ts": real => ({ ...real, clientFor: () => ({ automaticDuplicates: async () => ({ people: 2500, total: 24, groups }) }) }),
  })["nightlyMerges.ts"];
  const scan = async (listed?: string[]) => {
    let plans: { survivorId: string }[] = [];
    await nightly.scan.handler({
      runQuery: async (_: unknown, a: { source?: string; json: string }) => {
        if (a.source) return { linked: [], isDone: true, continueCursor: "" };
        const [survivorId, ...loserIds] = JSON.parse(a.json).rows.map((r: { id: string }) => r.id);
        return { survivorId, loserIds, labels: [], name: "Anna" };
      },
      runMutation: async (_: unknown, a: { plans: typeof plans }) => { plans = a.plans; return null; },
    }, { orgId: "org", startedAt: Date.now(), listed });
    return plans.length;
  };
  assert.equal(await scan(), 22);
  assert.equal(await scan(groups.map(g => g.rows[0].id)), 24);
});

test("nightly scans reach later groups, protect late module references and revisit the list after groups move", async () => {
  const orgId = "org";
  const db = memoryDb({ organizations: [{ _id: orgId }] });
  const groups = Array.from({ length: 403 }, (_, i) => ({
    rows: [{ id: "a" + i, stream: "x" + i + "_" }, { id: "b" + i, stream: "y" + i + "_" }], linked: [] as string[], size: 2, through: {},
  }));
  const merged: string[] = [];
  let now = Date.now();
  let version = "1.70.0";
  const modules = loadConvex(["nightlyMerges.ts", "lib/recordClient.ts"], {
    "records.ts": real => ({ ...real, clientFor: () => service() }),
    "lib/automaticMergeFacts.ts": real => ({ ...real, inspectGroup: async (_: unknown, __: unknown, json: string) => {
      const { rows, linked } = JSON.parse(json);
      const survivorId = rows[0].id;
      if (Number(survivorId.slice(1)) > 201 || linked.length) return { reason: "Protected" };
      return { survivorId, survivor: survivorId, loserIds: [rows[1].id], name: "Anna Diaz", labels: [] };
    } }),
    "recordMerges.ts": real => ({ ...real, writeMerge: async (_: unknown, p: { survivor: string }) => merged.push(p.survivor) }),
    "associations.ts": real => ({ ...real, settleAfterCommit: async () => {} }),
  }, { Date: class extends Date { static now() { return now; } } });
  const nightly = modules["nightlyMerges.ts"];
  const client = modules["lib/recordClient.ts"] as unknown as typeof import("../convex/lib/recordClient.ts");
  const service = () => client.createHttpRecordClient({
    baseUrl: "https://rs.test", token: "fixture", fetchImpl: async (url, init) => {
      if (String(url).endsWith("/healthz")) return Response.json({ ok: true, version });
      const { offset = 0, listed, ids } = JSON.parse(String(init?.body)).automatic;
      const wanted = listed ?? ids;
      const page = wanted ? groups.filter(g => wanted.includes(g.rows[0].id)) : groups.slice(offset, offset + 200);
      return Response.json({ people: 806, total: groups.length, groups: page });
    },
  });
  const checked: string[] = [];
  let maxIds = 0;
  const run = (ref: unknown, args: { source?: string; cursor?: string | null; ids: string[] }) => {
    if (args.source) maxIds = Math.max(maxIds, args.ids.length);
    if (args.source === "docs" && args.cursor === null) checked.push(...args.ids);
    if (args.source === "docs" && Number(args.cursor) < 100) {
      return { linked: [], continueCursor: String(Number(args.cursor) + 1), isDone: false };
    }
    if (args.source === "docs" && args.cursor === "100") args = { ...args, cursor: null };
    return nightly[String(ref).split(".").at(-1)!].handler({ db }, args);
  };
  const night = async () => {
    now += 86_400_000;
    const scheduler = { runAfter: async (delay: number, _ref: unknown, args: object) => {
      if (!delay) await nightly.scan.handler({ runQuery: run, runMutation: run }, args);
    } };
    await nightly.start.handler({ db, scheduler }, { orgId });
    return db.rows("automaticMergeSettings")[0].state as {
      offset?: number; run: { reason?: string; partial: boolean }; notice?: { plans: { survivorId: string }[] };
    };
  };
  const dense = groups.slice(0, 200);
  await db.insert("moduleDocs", { orgId, data: { streams: dense.map(g => g.rows[1].stream), person: "b201" } });
  const old = await night();
  assert.match(old.run.reason!, /1\.71\.0/);
  assert.equal(old.offset, undefined);
  // A service rolled back during a run can still finish that run's rechecks.
  assert.equal((await service().automaticDuplicates!(orgId, { mode: "scan", ids: ["a0", "b0"] }))!.groups.length, 1);
  version = "1.71.0";
  assert.equal((await night()).offset, 100);
  assert.equal((await night()).offset, 200);
  assert.deepEqual(checked, dense.flatMap(g => g.rows.flatMap(r => [r.id, r.stream])));
  assert.equal((await night()).offset, 200, "the second page has no admin to notify");
  await db.insert("users", { orgId, role: "admin", isActive: true });
  const listed = await night();
  assert.deepEqual(Array.from(listed.notice!.plans, p => p.survivorId), ["a200"]);
  groups.push(...groups.splice(0, 201));
  await night();
  await night();
  assert.deepEqual(merged, []);
  const finished = await night();
  assert.equal(finished.notice, undefined);
  assert.equal(finished.run.partial, false);
  assert.deepEqual(merged, ["a200"]);
  assert.ok(maxIds <= 400);
});
