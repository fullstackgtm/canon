import assert from "node:assert/strict";
import test from "node:test";
import { coreName, namesMatch, planGaps, sourceMatches, type GapSource } from "../convex/lib/deals/gaps.ts";

test("a deal with no company and no people is matched to its conversations by name and proposes their company and people", () => {
  const deal = { name: "AC Pools Services – weekly maintenance", contactIds: [], companyDomain: null };
  assert.equal(coreName(deal.name), "AC Pools Services");
  assert.ok(namesMatch(deal.name, "acpools.com"));
  assert.ok(!namesMatch(deal.name, "pools.com"));

  const thread: GapSource = {
    kind: "email", id: "c1", title: "Quote for the pool", at: 2, contactIds: [],
    people: [{ email: "dana@acpools.com", name: "Dana Ruiz" }, { email: "me@seller.example.org", name: "Ryan" }, { email: "lee@acpools.com", name: "Lee Park" }],
  };
  const unrelated: GapSource = { kind: "call", id: "m1", title: "Weekly sync", at: 1, contactIds: [], people: [{ email: "x@other.example", name: "X" }] };
  assert.ok(sourceMatches(deal, thread));
  assert.ok(!sourceMatches(deal, unrelated));

  const proposals = planGaps({
    deal: { name: deal.name, companyId: null, companyName: null },
    people: [], companies: new Map(), namedLike: [], knownDomains: new Map(),
    knownEmails: new Map([["lee@acpools.com", { id: "con_lee", name: "Lee Park" }]]),
    companyPeople: [], sources: [thread], ourSide: (e) => e.endsWith("@seller.example.org"),
  });
  assert.deepEqual(proposals.map((p) => [p.kind, p.key, p.matchId ?? null, p.via]), [
    ["account", "domain:acpools.com", null, "email"],
    ["contact", "email:dana@acpools.com", null, "email"],
    ["contact", "match:con_lee", "con_lee", "email"],
  ]);
});

test("a deal whose people already have a company proposes linking that company first, and its company's people when it has none", () => {
  const proposals = planGaps({
    deal: { name: "Expansion", companyId: null, companyName: null },
    people: [{ id: "con_a", name: "Ann", accountId: "acc_1" }],
    companies: new Map([["acc_1", { name: "Acme", domain: "acme.com" }]]), namedLike: [],
    knownDomains: new Map(), knownEmails: new Map(), companyPeople: [], sources: [], ourSide: () => false,
  });
  assert.deepEqual(proposals.map((p) => [p.kind, p.matchId, p.via]), [["account", "acc_1", "crm"]]);

  const people = planGaps({
    deal: { name: "Expansion", companyId: "acc_1", companyName: "Acme" },
    people: [], companies: new Map(), namedLike: [], knownDomains: new Map(), knownEmails: new Map(),
    companyPeople: [{ id: "con_b", name: "Bo", title: "CFO" }], sources: [], ourSide: () => false,
  });
  assert.deepEqual(people.map((p) => [p.kind, p.matchId, p.evidence]), [["contact", "con_b", "Works at Acme"]]);
});

test("a deal's person with no work address is proposed under the company of their thread, so accepting adds them", () => {
  const thread: GapSource = {
    kind: "call", id: "m1", title: "AC Pools kickoff", at: 2, contactIds: [],
    people: [{ email: "dana@acpools.com", name: "Dana Ruiz" }, { email: "lindsey@gmail.com", name: "Lindsey Kaiser" }],
  };
  const dm: GapSource = { kind: "linkedin", id: "c2", title: "Lee Park", at: 1, contactIds: [], people: [{ name: "Lee Park", linkedinUrl: "https://linkedin.com/in/lee" }] };
  const plan = (companyId: string | null) => planGaps({
    deal: { name: "AC Pools Services", companyId, companyName: companyId ? "AC Pools" : null },
    people: [], companies: new Map(), namedLike: [], knownDomains: new Map(), knownEmails: new Map(),
    companyPeople: [], sources: [thread, dm], ourSide: () => false,
  });
  const people = plan(null).filter((p) => p.kind === "contact").map((p) => [p.values.name, p.values.domain ?? null]);
  assert.deepEqual(people, [["Dana Ruiz", "acpools.com"], ["Lindsey Kaiser", "acpools.com"], ["Lee Park", "acpools.com"]]);
  // A deal with a company: its people join it on accept, nothing to prepare.
  assert.deepEqual(plan("acc_1").map((p) => [p.values.name, p.values.domain ?? null]), [["Dana Ruiz", "acpools.com"], ["Lindsey Kaiser", null], ["Lee Park", null]]);
});

test("viewing someone else's deal does not authorize checks or searches against their sources", async () => {
  const { loadConvex } = await import("./convexHandlers.ts");
  const gaps = loadConvex(["dealGapActions.ts"])["dealGapActions.ts"];
  for (const [canEdit, rules] of [[false, {}], [true, { account: { visibility: "own" } }]] as const) {
    const ctx = { runQuery: async (ref: unknown) => {
      switch (String(ref)) {
        case "internal.records.callerContext": return { orgId: "org", userId: "viewer", access: { rules } };
        case "internal.dealCommittee.dealPeople": return { canEdit };
        case "internal.dealGaps.dealOf": return { ownerId: "owner" };
        default: assert.fail("must not read sources");
      }
    } };
    for (const fn of [gaps.checkNow, gaps.search]) {
      await assert.rejects(fn.handler(ctx, { streamId: "deal", kind: "contact" }), /edit access/);
    }
  }
});

test("company search on a deal without a proposal offers a retry on failure and a way to link a new account on a miss", async () => {
  const { loadConvex } = await import("./convexHandlers.ts");
  let outage = true;
  const gaps = loadConvex(["dealGapActions.ts"], {
    "lib/providers/key.ts": (real) => ({ ...real, tregSet: async () => true }),
    "lib/providers/treg.ts": (real) => ({ ...real, companyDomain: async () => {
      if (outage) throw new Error("provider failure");
      return null;
    } }),
  })["dealGapActions.ts"];
  const ctx = { runQuery: async (ref: unknown) => {
    switch (String(ref)) {
      case "internal.records.callerContext": return { orgId: "org", userId: "owner", access: { rules: {} } };
      case "internal.dealCommittee.dealPeople": return { canEdit: true };
      case "internal.dealGaps.dealOf": return { ownerId: "owner", name: "Stripe" };
      default: assert.fail("unexpected read");
    }
  } };
  const search = () => gaps.search.handler(ctx, { streamId: "deal", kind: "account" });
  const failure = await search();
  assert.equal(failure.added, 0);
  assert.match(failure.message, /try again/i);
  assert.doesNotMatch(failure.message, /website|provider|not found/i);
  outage = false;
  const miss = await search();
  assert.equal(miss.added, 0);
  assert.match(miss.message, /Stripe.*link/i);
  assert.doesNotMatch(miss.message, /website/i);
});
