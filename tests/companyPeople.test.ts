import assert from "node:assert/strict";
import test from "node:test";
import { classifyPerson, findCompanyPeople, signedReviewReplies, type PeoplePorts } from "../convex/lib/tam/companyPeople.ts";
import { verifyAddress, findVerifiedWorkEmail, type EmailPattern } from "../convex/lib/emailFinder.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const context = { companyType: "Paving contractor", whatYouSell: "Estimating software", buyerTitles: ["Project director"], departments: ["Estimating", "Operations", "Engineering"] };
const person = (fullName: string, title?: string) => ({ fullName, ...(title ? { title } : {}), url: "https://paving.example/team" });
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test("titles classify by words and buying department before model fallback, keeping its reasoning", async () => {
  const results = [];
  for (const title of ["Owner", "Co-founder", "President", "CEO", "General Manager", "Senior Estimator", "Project Director", "Operations Team Lead", "Lead Backend Engineer", "Account manager", "Homeowner liaison"]) {
    results.push((await classifyPerson(person("Ada Brown", title), context)).role);
  }
  assert.deepEqual(results, ["decision_maker", "decision_maker", "decision_maker", "decision_maker", "decision_maker", "decision_maker", "decision_maker", "champion", "champion", "other", "other"]);
  const modeled = await classifyPerson({ ...person("Ada Brown", "Commercial strategist"), headline: "Runs bids" }, context, async (prompt) => {
    assert.match(prompt, /Paving contractor/); assert.match(prompt, /Estimating software/); assert.match(prompt, /Commercial strategist, Runs bids/);
    return { role: "champion", reasoning: "They influence bid preparation." };
  });
  assert.deepEqual(modeled, { role: "champion", reasoning: "They influence bid preparation." });
});

function ports(overrides: Partial<PeoplePorts> = {}): PeoplePorts {
  return { paid: false, address: "1 Main St", context, find: async () => [], suppressed: async () => false, existing: () => false,
    email: async () => ({ email: null, emailStatus: "invalid" }), keep: async (p) => p.fullName, ...overrides };
}
test("ordered sources run before keep-one fallback; paid steps skip visibly at zero provider spend", async () => {
  const calls: string[] = [];
  const result = await findCompanyPeople(ports({ find: async (source) => { calls.push(source); return source === "linkedin_any" ? [person("Sam Brown", "Craftsperson"), person("Bea White", "Assistant")] : []; } }));
  assert.deepEqual(calls, ["linkedin_titles", "linkedin_any", "website_staff"]);
  assert.deepEqual(result.people.map((p) => [p.fullName, p.role, p.source, p.emailStatus, p.sendable]), [["Sam Brown", "other", "linkedin_any", "not_checked", false]]);
  assert.equal(result.credits, 1);
  assert.equal(result.notes.length, 3);
  const upgraded = await findCompanyPeople(ports({ find: async (source) => source === "linkedin_any" ? [person("Sam Brown")] : source === "website_staff" ? [person("Sam Brown", "Owner")] : [] }));
  assert.deepEqual(upgraded.people.map((p) => [p.fullName, p.role, p.source]), [["Sam Brown", "decision_maker", "website_staff"]]);
});
test("suppressed names, existing contacts and rejected writes are free; only qualified kept people and valid emails charge", async () => {
  const calls: string[] = [];
  const result = await findCompanyPeople(ports({ paid: true,
    find: async (source) => { calls.push(source); return source === "website_staff" ? [person("Suppressed Name", "Owner"), person("Existing Person", "President"), person("Jane Brown", "CEO"), person("Bea White", "Operations Lead"), person("Rejected Person", "Estimator"), person("Other Person", "Assistant")] : []; },
    suppressed: async (name) => name === "Suppressed Name", existing: (p) => p.fullName === "Existing Person",
    email: async (p) => p.fullName === "Jane Brown" ? { email: "jane@paving.example", emailStatus: "valid" } : { email: null, emailStatus: "catch_all" },
    keep: async (p) => p.fullName === "Rejected Person" ? null : p.fullName,
  }));
  assert.deepEqual(calls, ["linkedin_titles", "linkedin_any", "website_staff", "review_replies"]);
  assert.deepEqual(result.people.map((p) => [p.fullName, p.role, p.sendable]), [["Jane Brown", "decision_maker", true], ["Bea White", "champion", false]]);
  assert.equal(result.credits, 7);
  assert.deepEqual(result.sourceCounts, { linkedin_titles: 0, linkedin_any: 0, website_staff: 2, review_replies: 0, exa_owner: 0 });
  const owner = await findCompanyPeople(ports({ paid: true, find: async (source) => source === "exa_owner" ? [person("Owner Person", "Owner")] : [] }));
  assert.deepEqual(owner.people.map((p) => [p.fullName, p.source]), [["Owner Person", "exa_owner"]]);
  let erased = false;
  const erasedDuringLookup = await findCompanyPeople(ports({ paid: true, find: async (source) => source === "website_staff" ? [person("Erased Person", "Owner")] : [], suppressed: async () => erased,
    email: async () => { erased = true; return { email: "erased@paving.example", emailStatus: "valid" }; }, keep: async () => { throw new Error("Suppressed person reached writer"); },
  }));
  assert.deepEqual([erasedDuringLookup.people, erasedDuringLookup.credits], [[], 0]);
});
test("review replies require a signed full name and preserve the owner's quote", () => {
  assert.deepEqual(signedReviewReplies([{ text: "We appreciate it!\nJane Brown", url: "https://maps.google.com/review" }, { text: "Thank you for visiting", url: "https://maps.google.com/review" }, { text: "Thanks!\nJane", url: "https://maps.google.com/review" }]), [{ fullName: "Jane Brown", title: "Owner", url: "https://maps.google.com/review", quote: "We appreciate it!\nJane Brown" }]);
});
/** A treg fake for the email waterfall: verifier verdicts by address, the free finder's answer, and Hunter's. */
function emailLookup(script: { known?: EmailPattern; verify?: Record<string, string>; bounceban?: Record<string, string>; getleads?: string | null | "down" | "cut off"; hunter?: { email: string; status?: string } | null; free?: boolean; paid?: boolean; failed?: string }) {
  const calls: string[] = [], learned: string[] = [], receipts: Array<[string, number | null, boolean | undefined]> = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    const u = new URL(String(url)), endpoint = u.pathname.split("/call/")[1], email = u.searchParams.get("email") ?? "";
    calls.push(email ? `${endpoint.split(".")[0]}:${email}` : endpoint.split(".")[0]);
    if (script.verify?.[email] === "down") return new Response("upstream down", { status: 503 });
    if (endpoint === "millionverifier.people.email.verify") return Response.json({ result: script.verify?.[email] ?? "invalid" });
    if (endpoint === "bounceban.people.email.verify") return Response.json({ status: "success", result: script.bounceban?.[email] ?? "undeliverable" });
    if (endpoint === "getleadsio.people.enrich.from_person") {
      if (script.getleads === "down") return new Response("upstream down", { status: 503 });
      const charged = { headers: { "X-Treg-Cost-Micro": "9000" } };
      if (script.getleads === "cut off") return new Response(new ReadableStream({ start: (c) => c.error(new Error("connection reset")) }), charged);
      return script.getleads ? Response.json({ results: [{ success: true, data: { work_email: script.getleads, email_status: "VALID" } }] }, charged) : Response.json({ results: [{ success: false }] });
    }
    if (!script.hunter) return Response.json({ errors: [{ id: "not_found" }] }, { status: 404 });
    return Response.json({ data: { email: script.hunter.email, verification: script.hunter.status ? { status: script.hunter.status } : null } }, { headers: { "X-Treg-Cost-Micro": "24500" } });
  }) as typeof fetch;
  const run = (background = false) => findVerifiedWorkEmail({ beforeCall: background ? async () => {} : undefined, token: "fixture", fullName: "Jane Brown", domain: "paving.example", meta: { customer: "org" }, knownPattern: script.known, fetchImpl,
    learn: async (p) => { learned.push(p); }, allowFreeFinder: async () => script.free ?? true, failed: async (email) => email === script.failed, allowPaidFinder: async () => script.paid ?? true,
    receipt: async (endpoint, r, hit) => { receipts.push([endpoint.split(".")[0], r.costMicro, hit]); } });
  return { run, calls, learned, receipts };
}
async function withPaidCalls(fn: () => Promise<void>) {
  const old = process.env.TREG_PAID_CALLS;
  process.env.TREG_PAID_CALLS = "on";
  try { await fn(); } finally { if (old === undefined) delete process.env.TREG_PAID_CALLS; else process.env.TREG_PAID_CALLS = old; }
}

test("email lookup stays offline with paid calls off", async () => {
  const old = process.env.TREG_PAID_CALLS;
  delete process.env.TREG_PAID_CALLS;
  try {
    const lookup = emailLookup({ known: "flast" });
    assert.deepEqual(await lookup.run(), { email: null, emailStatus: "not_checked", provider: "treg:millionverifier" });
    assert.deepEqual(lookup.calls, []);
  } finally { if (old !== undefined) process.env.TREG_PAID_CALLS = old; }
});

test("a learned domain pattern costs one verification, and only the finders run when it misses", () => withPaidCalls(async () => {
  const hit = emailLookup({ known: "flast", verify: { "jbrown@paving.example": "ok" } });
  assert.deepEqual(await hit.run(), { email: "jbrown@paving.example", emailStatus: "valid", provider: "treg:millionverifier" });
  assert.deepEqual([hit.calls, hit.learned], [["millionverifier:jbrown@paving.example"], ["flast"]]);

  // A catch-all guess is never returned: the finders answer, and Hunter's answer teaches the domain its real pattern.
  const miss = emailLookup({ known: "flast", verify: { "jbrown@paving.example": "catch_all" }, hunter: { email: "jane.brown@paving.example", status: "valid" } });
  assert.deepEqual(await miss.run(), { email: "jane.brown@paving.example", emailStatus: "valid", provider: "treg:hunter", paid: true });
  assert.deepEqual(miss.calls, ["millionverifier:jbrown@paving.example", "bounceban:jbrown@paving.example", "getleadsio", "hunter"]);
  assert.deepEqual(miss.learned, ["first.last"]);
}));

test("without a pattern nothing is guessed: the free finder's answer is verified once, before any paid finder", () => withPaidCalls(async () => {
  const free = emailLookup({ getleads: "Jane.Brown@paving.example", verify: { "jane.brown@paving.example": "ok" } });
  assert.deepEqual(await free.run(), { email: "jane.brown@paving.example", emailStatus: "valid", provider: "treg:millionverifier" });
  assert.deepEqual([free.calls, free.learned], [["getleadsio", "millionverifier:jane.brown@paving.example"], ["first.last"]]);

  // A wrong free answer goes on to Hunter.
  const wrong = emailLookup({ getleads: "jb@paving.example", hunter: { email: "jane@paving.example", status: "valid" } });
  assert.equal((await wrong.run()).email, "jane@paving.example");
  assert.deepEqual(wrong.calls, ["getleadsio", "millionverifier:jb@paving.example", "hunter"]);

  // A verifier that is down or can't tell is no rejection: Hunter's own verdict on the same address stands.
  for (const verdict of ["down", "unknown"]) {
    const script = { getleads: "jb@paving.example", verify: { "jb@paving.example": verdict } };
    assert.equal((await emailLookup({ ...script, hunter: { email: "jb@paving.example", status: "valid" } }).run()).email, "jb@paving.example");
    if (verdict === "unknown") {
      const catchAll = emailLookup({ ...script, hunter: { email: "jb@paving.example", status: "accept_all" }, bounceban: { "jb@paving.example": "deliverable" } });
      assert.equal((await catchAll.run()).email, "jb@paving.example");
      assert.deepEqual(catchAll.calls, ["getleadsio", "millionverifier:jb@paving.example", "hunter", "bounceban:jb@paving.example"]);
    }
    if (verdict === "down") await assert.rejects(emailLookup({ ...script, hunter: null }).run(), /unavailable/, "an outage is no miss");
  }
}));

test("an address an email already failed at is never checked or answered, whichever source gives it", () => withPaidCalls(async () => {
  const failed = "jbrown@paving.example";
  const lookup = emailLookup({ known: "flast", failed, verify: { [failed]: "ok" }, getleads: failed, hunter: { email: failed, status: "valid" } });
  assert.equal((await lookup.run()).email, null);
  assert.deepEqual(lookup.calls, ["getleadsio", "hunter"]);
  assert.equal((await emailLookup({ known: "flast", failed, getleads: failed, hunter: { email: "jane@paving.example", status: "valid" } }).run()).email, "jane@paving.example");
}));

test("Hunter's own verdict stands; only an answer without one is verified", () => withPaidCalls(async () => {
  const valid = emailLookup({ hunter: { email: "jane.brown@paving.example", status: "valid" } });
  assert.deepEqual(await valid.run(), { email: "jane.brown@paving.example", emailStatus: "valid", provider: "treg:hunter", paid: true });
  assert.deepEqual(valid.calls, ["getleadsio", "hunter"]);
  assert.deepEqual(valid.receipts, [["getleadsio", 0, false], ["hunter", 24500, true]]);

  // A catch-all answer skips MillionVerifier (Hunter already said it) and is resolved by BounceBan or not returned at all.
  const acceptAll = emailLookup({ hunter: { email: "jane.brown@paving.example", status: "accept_all" }, bounceban: { "jane.brown@paving.example": "deliverable" } });
  assert.deepEqual(await acceptAll.run(), { email: "jane.brown@paving.example", emailStatus: "valid", provider: "treg:hunter", paid: true });
  assert.deepEqual(acceptAll.calls, ["getleadsio", "hunter", "bounceban:jane.brown@paving.example"]);
  const risky = emailLookup({ hunter: { email: "jane.brown@paving.example", status: "accept_all" }, bounceban: { "jane.brown@paving.example": "risky" } });
  assert.equal((await risky.run(true)).emailStatus, "catch_all");
  const unresolved = emailLookup({ hunter: { email: "jane.brown@paving.example", status: "accept_all" } });
  assert.deepEqual(await unresolved.run(), { email: null, emailStatus: "catch_all", provider: "treg:millionverifier" }, "an unresolved catch-all is never saved");

  // Hunter's stored "valid" does not override a live rejection of the same address earlier in this lookup.
  const rejected = emailLookup({ known: "first.last", verify: { "jane.brown@paving.example": "invalid" }, hunter: { email: "jane.brown@paving.example", status: "valid" } });
  assert.deepEqual(await rejected.run(), { email: null, emailStatus: "invalid", provider: "treg:millionverifier" });
  assert.deepEqual([rejected.calls, rejected.learned], [["millionverifier:jane.brown@paving.example", "getleadsio", "hunter"], []]);

  const unverified = emailLookup({ hunter: { email: "jane.brown@paving.example", status: "unknown" }, verify: { "jane.brown@paving.example": "ok" } });
  assert.equal((await unverified.run()).emailStatus, "valid");
  assert.deepEqual(unverified.calls, ["getleadsio", "hunter", "millionverifier:jane.brown@paving.example"]);
}));

test("a free finder outage is filed as a $0 miss and Hunter still answers; a Hunter miss is free", () => withPaidCalls(async () => {
  const down = emailLookup({ getleads: "down", hunter: { email: "jane.brown@paving.example", status: "valid" } });
  assert.equal((await down.run()).email, "jane.brown@paving.example");
  assert.deepEqual(down.receipts, [["getleadsio", 0, false], ["hunter", 24500, true]]);
  const cut = emailLookup({ getleads: "cut off", hunter: { email: "jane.brown@paving.example", status: "valid" } });
  await cut.run();
  assert.deepEqual(cut.receipts, [["getleadsio", 9000, false], ["hunter", 24500, true]], "a charged answer that breaks off keeps its cost");

  const none = emailLookup({ hunter: null });
  assert.deepEqual(await none.run(), { email: null, emailStatus: "invalid", provider: "treg:millionverifier" });
  assert.deepEqual(none.calls, ["getleadsio", "hunter"]);
  assert.deepEqual(none.receipts, [["getleadsio", 0, false], ["hunter", 0, false]], "a Hunter miss settles the paid reservation unspent");
}));

const handlers = loadConvex(["companyPeople.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => ({ _id: "user", orgId: "org", role: "admin" }) }),
  "permissions.ts": (real) => ({ ...real, roleIn: async () => "admin", accessFor: async () => ({ role: "admin", userId: "user", teamOwners: [], rules: {} }) }),
  "lib/icpsInterface.ts": (real) => ({ ...real, readIcps: async () => [] }),
})["companyPeople.ts"];
test("a job hold charges only saved contacts and found emails, releases unused credits, and is idempotent", async () => {
  const oldPaid = process.env.TREG_PAID_CALLS;
  process.env.TREG_PAID_CALLS = "on";
  try {
    const db = memoryDb({ organizations: [{ _id: "org", creditUnit: "credits", creditBalanceMicro: 0 }], users: [{ _id: "user", orgId: "org", role: "admin" }] });
    const ctx = { db, scheduler: { runAfter: async () => null } };
    const runId = await handlers.begin.handler(ctx, { accountId: "account", domain: "paving.example" });
    assert.equal(await handlers.begin.handler(ctx, { accountId: "account", domain: "paving.example" }), runId);
    assert.equal(db.rows("creditLedger")[0].amountMicro, -30000000);
    await handlers.claim.handler(ctx, { runId });
    const base = { ...person("Ada Brown", "Owner"), role: "decision_maker", reasoning: "Title matches owner.", source: "website_staff", email: "ada@paving.example", emailStatus: "valid", sendable: true, contactId: "contact" };
    await handlers.saved.handler(ctx, { runId, person: base });
    await handlers.saved.handler(ctx, { runId, person: base });
    await handlers.saved.handler(ctx, { runId, person: { ...base, fullName: "Bea White", contactId: "second", email: null, emailStatus: "invalid", sendable: false } });
    await handlers.finish.handler(ctx, { runId, failed: false, notes: [] });
    await handlers.finish.handler(ctx, { runId, failed: true, notes: [] });
    const run = await db.get(runId);
    assert.deepEqual(plain({ status: run!.status, spentCredits: run!.spentCredits, sourceCounts: run!.sourceCounts }), { status: "done", spentCredits: 7, sourceCounts: { website_staff: 2 } });
    assert.equal(db.rows("creditLedger").reduce((sum, r) => sum + Number(r.amountMicro), 0), -7000000);
    assert.equal((await db.get("org"))!.freeCreditsUsedMicro, 7000000);
    const failedRun = await handlers.begin.handler(ctx, { accountId: "account", domain: "paving.example" });
    await handlers.finish.handler(ctx, { runId: failedRun, failed: true, notes: ["Timeout"] });
    assert.equal((await db.get(failedRun))!.status, "failed");
    assert.equal(db.rows("creditLedger").reduce((sum, r) => sum + Number(r.amountMicro), 0), -7000000);
  } finally { if (oldPaid === undefined) delete process.env.TREG_PAID_CALLS; else process.env.TREG_PAID_CALLS = oldPaid; }
});

test("only explicit verification results can charge an imported address", async () => withPaidCalls(async () => {
  for (const [catchAll, body, expected] of [
    [false, { result: "ok" }, "valid"], [false, { result: "invalid" }, "invalid"],
    [false, { result: "unknown" }, "not_checked"], [false, {}, "not_checked"],
    [true, { status: "success", result: "risky", is_accept_all: true }, "catch_all"],
    [true, { status: "verifying" }, "not_checked"], [true, { status: "error", result: "deliverable" }, "not_checked"],
    [true, { status: "success", result: "undeliverable" }, "invalid"],
    [true, { status: "success", result: "deliverable" }, "valid"],
  ] as const) {
    const result = await verifyAddress({ token: "fixture", meta: {}, timeoutMs: 1000, receipt: async () => {},
      fetchImpl: async url => {
        assert.equal(new URL(String(url)).searchParams.get("email"), "Sam@example.test");
        return Response.json(body);
      } }, "Sam@example.test", catchAll);
    assert.equal(result.emailStatus, expected);
  }
}));
