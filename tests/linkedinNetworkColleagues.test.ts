import assert from "node:assert/strict";
import test from "node:test";
import { colleagueCompanyCounts, countColleagueCompanies, strongestColleague } from "../convex/lib/linkedin/networkColleagues.ts";
import type { NetworkProfile } from "../convex/lib/linkedin/warmPaths.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const job = (cid: string, start: number, end: number) => ({ cid, co: cid, t: "Engineer", start, end });
const history = (publicIdentifier: string, jobs: NetworkProfile["jobs"]): NetworkProfile => ({ publicIdentifier, jobs });

test("a colleague gets the strongest qualifying shared job with distinct people in the size proxy", () => {
  const member = history("member", [job("Large", 24000, 24036), job("Small", 24000, 24024)]);
  const person = history("person", [job("Large", 24000, 24036), job("Large", 24000, 24036), job("Small", 24012, 24024)]);
  const coworkers = Array.from({ length: 14 }, (_, i) => history(`coworker-${i}`, [job("Large", 24000, 24036)]));
  const counts = countColleagueCompanies(countColleagueCompanies(colleagueCompanyCounts(member), [member, person]), coworkers);
  assert.deepEqual(counts, [{ companyId: "Large", people: 16 }, { companyId: "Small", people: 2 }]);
  const sizes = new Map(counts.map(({ companyId, people }) => [companyId, people]));
  assert.equal(strongestColleague(member, person, sizes, 24036)?.companyId, "Large");
  const closer = history("closer", [job("Small", 24000, 24024), job("Large", 24000, 24036)]);
  assert.deepEqual(strongestColleague(member, closer, sizes, 24036), {
    companyId: "Small", company: "Small", months: 24, score: 24 / 36 / Math.sqrt(2),
  });
  assert.equal(strongestColleague(member, history("late", [job("Large", 24034, 24036)]), sizes, 24036), null);
  assert.equal(strongestColleague(member, history("wrong-id", [{ ...job("Different ID", 24000, 24036), co: "Large" }]), sizes, 24036), null);
  assert.equal(strongestColleague(member, member, sizes, 24036), null);
  const headcounts = new Map([["Large", 5000], ["Small", 20]]);
  assert.equal(strongestColleague(member, person, sizes, 24036, headcounts)?.score, 12 / 36);
});

test("the scheduled index batches workspace histories and publishes only live colleagues across teammates", async () => {
  const orgId = "workspace";
  let viewerOrg = orgId;
  const loaded = loadConvex(["linkedinNetworkColleagues.ts"], {
    "lib.ts": (real) => ({ ...real, requireUser: async () => ({ orgId: viewerOrg }) }),
  })["linkedinNetworkColleagues.ts"];
  const people = [{ _id: "viewer", orgId, name: "Viewer" }, { _id: "owner", orgId: "home", name: "Teammate" },
    { _id: "empty", orgId, name: "Empty network" }, { _id: "outsider", orgId: "different-org", name: "Outsider" }];
  const fillers = Array.from({ length: 32 }, (_, i) => `filler-${i}`);
  const db = memoryDb({
    users: people.map((person) => ({ ...person, isActive: true, role: "rep" })),
    orgMemberships: [{ _id: "membership", userId: "owner", orgId, role: "rep", isActive: true }],
    linkedinNetworkMaps: [{ _id: "empty-map", orgId, userId: "empty", phase: "cancelled", mappedAt: 1 }],
    linkedinNetworkCompanies: [{ _id: "company", orgId, companyId: "Acme", headcount: 50 }],
    linkedinNetworkProfiles: [
      ...["my-profile", "qualified", "z-qualified", "non-connection"].map((id) => ({ _id: id, orgId, ...history(id, [job("Acme", 24240, 24264), ...(id === "my-profile" ? [job("Former role", 24200, 24205)] : [])]) })),
      ...[...fillers, "private"].map((id) => ({ _id: id, orgId, ...history(id, [job("Unrelated", 24240, 24264)]) })),
      { _id: "foreign-profile", orgId: "different-org", ...history("foreign-pair", [job("Acme", 24240, 24264)]) },
    ],
    linkedinNetworkEdges: [...fillers, "qualified", "z-qualified", "private", "foreign-pair"].map((id) =>
      ({ _id: `edge-${id}`, orgId, userId: "owner", memberIdentifier: "my-profile", publicIdentifier: id }))
      .sort((a, b) => a.publicIdentifier.localeCompare(b.publicIdentifier)),
  });
  const tasks: { name: string; args: unknown }[] = [];
  const ctx = { db, scheduler: { runAfter: async (_delay: number, ref: unknown, args: unknown) => {
    tasks.push({ name: String(ref).split(".").at(-1)!, args });
  } } };
  const request = { paginationOpts: { numItems: 1, cursor: null }, generation: 1 };
  await loaded.ensureIndexed.handler(ctx, {});
  await loaded.ensureIndexed.handler(ctx, {});
  assert.equal(tasks.length, 1);
  const first = tasks.shift()!;
  await loaded[first.name].handler(ctx, first.args);
  assert.equal((await loaded.summary.handler(ctx, {})).indexing, true);
  assert.equal((await loaded.list.handler(ctx, request)).page.length, 0);
  let batches = 1;
  while (tasks.length && batches < 100) {
    const task = tasks.shift()!;
    await loaded[task.name].handler(ctx, task.args);
    batches++;
  }
  assert.equal(tasks.length, 0);
  assert.ok(batches > 10);
  const summary = await loaded.summary.handler(ctx, {});
  assert.equal(summary.totalMembers, 3);
  assert.equal(summary.indexing, false);
  assert.deepEqual(Array.from(summary.mappedMembers, (member: { userId: string }) => member.userId), ["empty", "owner"]);
  assert.deepEqual(db.rows("linkedinNetworkColleagues").map((row) => row.publicIdentifier).sort(), ["qualified", "z-qualified"]);
  const firstPage = await loaded.list.handler(ctx, { ...request, memberId: "owner" });
  const secondPage = await loaded.list.handler(ctx, { ...request, memberId: "owner", paginationOpts: { numItems: 1, cursor: firstPage.continueCursor } });
  assert.equal(firstPage.isDone, false);
  assert.equal(secondPage.isDone, true);
  for (const row of [...firstPage.page, ...secondPage.page]) {
    assert.equal(row.memberName, "Teammate");
    assert.equal(row.company, "Acme");
    assert.equal(row.months, 24);
    assert.ok(row.score > 0.5, "the cached headcount is used instead of the workspace proxy");
    assert.equal(row.memberIdentifier, undefined);
  }
  assert.equal((await loaded.list.handler(ctx, { ...request, memberId: "outsider" })).page.length, 0);

  await db.patch("qualified", { jobs: [job("Unrelated", 24240, 24264)] });
  await db.delete("edge-z-qualified");
  const all = { generation: summary.generation, paginationOpts: { numItems: 6, cursor: null } };
  assert.equal((await loaded.list.handler(ctx, all)).page.length, 0);
  await db.patch("qualified", { jobs: [job("Acme", 24240, 24264)] });
  assert.equal((await loaded.list.handler(ctx, all)).page.length, 1);
  viewerOrg = "different-org";
  assert.equal((await loaded.list.handler(ctx, { ...all, memberId: "owner" })).page.length, 0);
  viewerOrg = orgId;
  await db.patch("membership", { isActive: false });
  assert.equal((await loaded.list.handler(ctx, all)).page.length, 0);
});

test("a build whose steps stopped is restarted under a newer generation; a live one is only marked dirty", async () => {
  const loaded = loadConvex(["linkedinNetworkColleagues.ts"], {
    "lib.ts": (real) => ({ ...real, requireUser: async () => ({ orgId: "org" }) }),
  })["linkedinNetworkColleagues.ts"];
  const db = memoryDb({ linkedinNetworkColleagueIndexes: [{ _id: "ix", orgId: "org", published: 2, building: 3, dirty: false, heartbeatAt: Date.now() }] });
  const scheduled: any[] = [];
  const ctx = { db, scheduler: { runAfter: async (_ms: number, _fn: unknown, args: any) => { scheduled.push(args); } } };
  await loaded.ensureIndexed.handler(ctx, {});
  assert.equal(scheduled.length, 0);
  await db.patch("ix", { heartbeatAt: Date.now() - 10 * 60_000 });
  await loaded.ensureIndexed.handler(ctx, {});
  assert.equal(scheduled.at(-1).generation, 4);
  assert.equal(((await db.get("ix")) as any).building, 4);
});
