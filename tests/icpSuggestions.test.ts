import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { findingsText, readFindings } from "../convex/lib/researchFindings.ts";
import { cleanResearchSpec, specFromIcp } from "../modules/kernel/icpResearchSpec.ts";

const admin = { _id: "u1", orgId: "org", role: "admin", email: "ryan@acme.com" };
const rep = { ...admin, _id: "u2", role: "rep" };
const spec = { market: { industries: ["software"], employeeBands: ["51-200"], countries: [] }, persona: { levels: ["vp"], departments: ["sales"], titles: [], countries: [] }, exclude: { industries: [], countries: [], titles: [] } };

function setup(opts: { user?: typeof admin; icps?: number; org?: Record<string, unknown>; session?: Record<string, unknown> } = {}) {
  const db = memoryDb({
    organizations: [{ _id: "org", name: "Acme", ...opts.org }],
    researchSessions: opts.session ? [{ _id: "s1", claimedByOrgId: "org", ...opts.session }] : [],
  });
  const scheduled: unknown[][] = [];
  const inserted: unknown[] = [];
  const user = opts.user ?? admin;
  const mod = loadConvex(["icpSuggestions.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user, requireUser: async () => user }),
    "lib/icpsInterface.ts": (real) => ({ ...real, readIcps: async () => Array.from({ length: opts.icps ?? 0 }, (_, i) => ({ key: `i${i}` })) }),
    "lib/modules/interfaceOwnership.ts": (real) => ({ ...real, interfaceOwner: async () => null }),
    "icps.ts": (real) => ({ ...real, insertIcp: async (_ctx: unknown, row: unknown) => (inserted.push(row), "icp1") }),
  })["icpSuggestions.ts"];
  const ctx = { db, scheduler: { runAfter: async (...args: unknown[]) => scheduled.push(args) } };
  return { mod, ctx, db, scheduled, inserted };
}

test("opening the page starts one suggestion per domain and schedules its derivation once", async () => {
  const { mod, ctx, db, scheduled } = setup();
  const first = await mod.request.handler(ctx, {});
  assert.equal(await mod.request.handler(ctx, {}), first);
  assert.equal(scheduled.length, 1);
  assert.equal(String(scheduled[0][1]), "internal.icpActions.deriveSuggestion");
  assert.deepEqual(db.rows("icpSuggestions").map((r) => [r.domain, r.status]), [["acme.com", "running"]]);
});

test("no suggestion for reps, workspaces with an ICP, free mail, or unsaved signup research", async () => {
  for (const opts of [{ user: rep }, { icps: 1 }, { user: { ...admin, email: "a@gmail.com" } }, { session: { domain: "acme.com", icp: {}, icpSource: "model" } }]) {
    const { mod, ctx, scheduled } = setup(opts);
    assert.equal(await mod.request.handler(ctx, {}), null);
    assert.equal(scheduled.length, 0);
  }
});

test("a failure stays shown until retried; settle ignores a row that already left running", async () => {
  const { mod, ctx, db, scheduled } = setup({ org: { domain: "acme.io", domainSource: "manual" } });
  const id = await mod.request.handler(ctx, {});
  await mod.settle.handler(ctx, { suggestionId: id, error: "We couldn't load acme.io's website." });
  assert.equal(await mod.request.handler(ctx, {}), id);
  assert.equal(scheduled.length, 1);
  await mod.settle.handler(ctx, { suggestionId: id, spec });
  assert.equal((await db.get(id))?.status, "failed");
  const again = await mod.request.handler(ctx, { retry: true });
  assert.notEqual(again, id);
  assert.equal(scheduled.length, 2);
});

test("accepting a ready suggestion saves it as an ICP; dismissing keeps it out of the way", async () => {
  const { mod, ctx, db, inserted } = setup();
  const id = await mod.request.handler(ctx, {});
  await assert.rejects(mod.accept.handler(ctx, { suggestionId: id }), /not ready/);
  await mod.settle.handler(ctx, { suggestionId: id, name: "Acme", summary: "Sales tools", spec });
  assert.equal(await mod.accept.handler(ctx, { suggestionId: id }), "icp1");
  assert.equal((inserted[0] as { sourceDomain: string }).sourceDomain, "acme.com");
  assert.deepEqual([(await db.get(id))?.status, (await db.get(id))?.icpId], ["accepted", "icp1"]);
  await mod.dismiss.handler(ctx, { suggestionId: id });
  assert.equal((await db.get(id))?.status, "accepted");
});

test("the email-derived domain is stored so every admin asks about one; accept refuses once an ICP exists", async () => {
  const { mod, ctx, db } = setup();
  await mod.request.handler(ctx, {});
  const org = await db.get("org");
  assert.deepEqual([org?.domain, org?.domainSource], ["acme.com", "email"]);
  const late = setup({ icps: 1 });
  const id = await late.db.insert("icpSuggestions", { orgId: "org", domain: "acme.com", status: "ready", spec, requestedBy: "u1", createdAt: 1, updatedAt: 1 });
  await assert.rejects(late.mod.accept.handler(late.ctx, { suggestionId: id }), /has an ICP now/);
  assert.equal(late.inserted.length, 0);
});

test("whoever may change the website can give the right one in any state, and the suggestion starts from it within the day's limit", async () => {
  const rows = (db: ReturnType<typeof setup>["db"]) => db.rows("icpSuggestions").map((r) => [r.domain, r.status]);
  for (const status of ["running", "ready", "failed", "dismissed", null]) {
    for (const org of [{ domain: "old.example", domainSource: "email" }, { domain: "old.example", domainSource: "manual" }]) {
      const { mod, ctx, db, scheduled } = setup({ org });
      if (status) await db.insert("icpSuggestions", { orgId: "org", domain: "old.example", status, requestedBy: "u1", createdAt: 1, updatedAt: Date.now() });
      await mod.request.handler(ctx, { domain: "https://www.acme.com" });
      assert.deepEqual([(await db.get("org"))?.domain, (await db.get("org"))?.domainSource, scheduled.length], ["acme.com", "manual", 1]);
      assert.deepEqual(rows(db).at(-1), ["acme.com", "running"]);
      for (let i = 0; i < 40; i++) await mod.request.handler(ctx, { domain: `site${i}.example` }).catch((e: Error) => assert.match(e.message, /Daily ICP derivation limit/));
      assert.ok(scheduled.length < 40);
    }
  }
  // Signup research on another site gives way to it; research on this one is still offered instead.
  for (const [domain, started] of [["acme.com", 1], ["wrong.example", 0]] as const) {
    const { mod, ctx, scheduled } = setup({ org: { domain: "wrong.example", domainSource: "research" }, session: { domain: "wrong.example", icp: {}, icpSource: "model" } });
    await mod.request.handler(ctx, { domain });
    assert.equal(scheduled.length, started);
  }
  // May edit ICPs but not the workspace.
  const limited = setup({ org: { domain: "typed.example", domainSource: "manual" }, user: { ...admin, role: "member", capabilities: ["strategy.edit"] } as typeof admin });
  await assert.rejects(limited.mod.request.handler(limited.ctx, { domain: "acme.com" }));
  assert.equal((await limited.db.get("org"))?.domain, "typed.example");
});

test("an accepted suggestion whose ICP was deleted gives way to a new one", async () => {
  const { mod, ctx, db, scheduled } = setup();
  const id = await db.insert("icpSuggestions", { orgId: "org", domain: "acme.com", status: "accepted", icpId: "gone", requestedBy: "u1", createdAt: 1, updatedAt: 1 });
  assert.notEqual(await mod.request.handler(ctx, {}), id);
  assert.equal(scheduled.length, 1);
});

test("research copied from the waitlist page reads back as what a claim would save, word for word", () => {
  const icp = { firmographics: { industries: ["hospitals and health care"], employeeBands: ["11-50"], geos: ["United States"] }, persona: { titleKeywords: ['Head of "Care" (Ops)', "COO, Clinics\u2028\\"], departments: ["operations", "Clinical (Care)"], jobLevels: ["director"] } };
  const text = findingsText({ domain: "acme.com", icp, icpSource: "model", companyFinding: { name: "Acme", summary: "Books visits.\nIdeal customer: nobody in the U.S. yet" } });
  const found = readFindings(`> ${text!.replaceAll("\n", "\n> ")}`);
  assert.deepEqual(found, { name: "Acme", website: "acme.com", summary: "Books visits. Ideal customer: nobody in the U.S. yet", spec: cleanResearchSpec(specFromIcp(icp)) });
  assert.equal(findingsText({ domain: "acme.com", icp, icpSource: "heuristic" }), null);
  for (const broken of ["null", "[]", '{"market":3}', '{"market":{"industries":[1]}}', "size:11-50"]) assert.ok("problem" in readFindings(`Ideal customer: ${broken}`), broken);
});

test("pasted research saves once and says so the second time, and replaces no website the workspace has except one guessed from an email", async () => {
  const text = 'Company: Beta\nWebsite: beta.com\nIdeal customer: {"market":{"employeeBands":["11-50"]},"persona":{"titles":["Head of Care (Ops)"]}}';
  for (const [org, domain] of [[{}, "beta.com"], [{ domain: "gamma.com", domainSource: "email" }, "beta.com"], [{ domain: "acme.com", domainSource: "research" }, "acme.com"], [{ domain: "gmx.de", domainSource: "research" }, "beta.com"], [{ domain: "acme.com" }, "acme.com"]] as const) {
    const db = memoryDb({ organizations: [{ _id: "org", name: "Acme", ...org }], users: [admin] });
    const mod = loadConvex(["icps.ts"], {
      "lib.ts": (real) => ({ ...real, getCurrentUser: async () => admin, requireUser: async () => admin, requireCap: async () => admin }),
      "lib/modules/interfaceOwnership.ts": (real) => ({ ...real, interfaceOwner: async () => null, assertLegacyIcpsWritable: async () => {} }),
      "offerings.ts": (real) => ({ ...real, createFromResearch: async () => null }),
    })["icps.ts"];
    const ctx = { db, scheduler: { runAfter: async () => null } };
    await mod.createFromFindings.handler(ctx, { text });
    await assert.rejects(mod.createFromFindings.handler(ctx, { text }), /already has the ideal customer from research on beta\.com/);
    assert.equal(db.rows("icps").map((icp) => (icp.spec as typeof spec).persona.titles.join()).join(), "Head of Care (Ops)");
    assert.equal((await db.get("org"))?.domain, domain);
  }
});
