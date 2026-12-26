/** How a person with no address is reached (convex/reach.ts), and what a look on the web may save (convex/reachActions.ts). */
import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import { isLedgerEditField } from "../convex/lib/canon/partyLedger.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow, ContactRow } from "../convex/lib/recordContract.ts";
import { webPageFromHtml } from "../convex/lib/research/webProspects.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

process.env.TOKEN_ENCRYPTION_KEY ??= "00".repeat(32);

type Setup = {
  lena?: Partial<ContactRow>; office?: string | null; colleagues?: Array<[string, string]>; plan?: boolean; provider?: boolean; agent?: boolean; rules?: ObjectRule[];
  /** Suppressions, by kind. */ listed?: Array<{ kind: string; value: string; source?: string; contactId?: string }>; pages?: Record<string, string>;
  /** Lena, as somebody changes her while a page is read. */ meanwhile?: Partial<ContactRow>;
};
/** Values made in a handler's own realm, to compare with ours. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
async function world({ lena = {}, office = null, colleagues = [["Anna Berg", "anna.berg@kestrel.test"]], plan = true, provider = false, agent = false, rules = [], listed = [], pages = {}, meanwhile }: Setup = {}) {
  const store = createMemoryRecordStore();
  await store.putAccounts("org", [{ id: "kestrel", name: "Kestrel", domain: "kestrel.test", phone: office, country: "Germany", ownerId: "u", status: "new", segmentIds: [], source: "csv", updatedAt: 1, version: 1 } as unknown as AccountRow]);
  const person = (id: string, fullName: string, more: Partial<ContactRow>) => ({ id, accountId: "kestrel", fullName, ownerId: "u", status: "new", updatedAt: 1, ...more }) as ContactRow;
  await store.putContacts("org", [person("lena", "Lena Vogt", { title: "Head of Sales", ...lena }), ...colleagues.map(([name, email], i) => person(`c${i}`, name, { email }))]);
  const raw = createFakeRecordClient({ store }), access = accessOf({ userId: "u", role: "rep", rules });
  const client = scopedRecordClient(raw, [access], async () => null), edits: Array<{ object: string; patch: Record<string, unknown>; evidence?: string }> = [];
  const M = loadConvex(["reach.ts", "reachActions.ts", "failedEmails.ts", "suppressions.ts", "associations.ts"], {
    "lib.ts": (real) => ({ ...real, agentClientOf: async () => (agent ? "claude" : null), getCurrentUser: async () => ({ _id: "u", orgId: "org", role: "rep" }) }),
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: "org", userId: "u", role: "rep", access }), callerClient: () => client, clientFor: () => raw, lookupPreflight: async () => ({ denied: [] }),
      editRecord: async (_ctx: unknown, _caller: unknown, a: { object: "account" | "contact"; patch: Record<string, unknown>; evidence?: string }) => { assert.ok(Object.keys(a.patch).every((field) => isLedgerEditField(a.object, field))); edits.push(a); return {}; } }),
    "lib/providers/meter.ts": (real) => ({ ...real, resolveFor: async () => ({ chain: provider ? [{ provider: "treg" }] : [] }) }),
    "webProspectActions.ts": (real) => ({ ...real, planDeps: () => ({ signal: new AbortController().signal, search: async () => [], fetchPage: async (url: string) => { if (meanwhile) await store.putContacts("org", [person("lena", "Lena Vogt", meanwhile)]); return pages[url] ? webPageFromHtml(pages[url], url) : null; } }) }),
  });
  const db = memoryDb({
    organizations: [{ _id: "org" }], chatgptAuth: plan ? [{ _id: "s", userId: "u", status: "connected" }] : [],
    suppressions: listed.map((row, i) => ({ _id: `suppressions:${i}`, orgId: "org", state: "active", addedAt: 1, updatedAt: 1, source: "manual", ...row })),
  });
  const run = async (ref: unknown, args: unknown): Promise<unknown> => {
    const [file, fn] = String(ref).split(".").slice(-2) as [string, string];
    if (fn === "principalCaller") return { orgId: "org", userId: "u", role: "rep", access };
    if (file === "companyPeople") return false;
    return M[`${file}.ts`]![fn]!.handler(ctx, args);
  };
  const ctx = { db, scheduler: { runAfter: async () => null }, runQuery: run, runMutation: run, runAction: run };
  return { saved: () => plain(edits), call: async (fn: string, args: Record<string, unknown> = { contactId: "lena" }): Promise<any> => plain(await run(`reach.${fn}`, args)), runLooks: () => run("reachActions.run", { lookIds: db.rows("contactLooks").map((row) => row._id) }) };
}
const LINKEDIN = "https://www.linkedin.com/in/lena-vogt";

test("the best way to reach someone comes first, and a list closes every way round it", async () => {
  const next = async (setup: Setup) => (await (await world(setup)).call("forPerson")).next;
  const mobile = "+49 151 55501234", office = "+49 40 5550100";
  assert.equal(await next({ lena: { email: "lena@kestrel.test", linkedinUrl: LINKEDIN } }), "email");
  assert.equal(await next({ lena: { linkedinUrl: LINKEDIN, phone: mobile }, office }), "linkedin");
  assert.equal(await next({ lena: { phone: mobile }, office }), "phone");
  assert.equal(await next({ office }), "office");
  assert.equal(await next({ office, provider: true }), "lookup");
  assert.equal(await next({}), "look");
  const alone = ["person_email", "person_voice", "person_linkedin"].map((kind) => ({ kind, value: "lena", contactId: "lena" }));
  const left = await (await world({ lena: { linkedinUrl: LINKEDIN, phone: mobile }, office, listed: alone })).call("forPerson");
  assert.deepEqual([left.next, left.alone, left.linkedinUrl, left.phone, left.office, left.guess, left.look], [null, true, null, null, null, null, null]);
  const { skipped } = await (await world({ listed: alone })).call("look", { contactIds: ["lena"] });
  assert.match(skipped[0].why, /do-not-contact/);
});

test("a guess needs no plan, is no address on a list, on someone else or hidden, and only a person takes it, as not checked", async () => {
  const guess = async (setup: Setup) => (await (await world(setup)).call("forPerson")).guess;
  const address = "lena.vogt@kestrel.test";
  assert.deepEqual(await guess({ plan: false }), { address, url: null, why: "1 other at Kestrel uses first.last" });
  assert.equal(await guess({ provider: true }), null);
  assert.equal(await guess({ colleagues: [] }), null);
  assert.equal(await guess({ colleagues: [["Anna Berg", "anna.berg@kestrel.test"], ["Leonie Vogt", address]] }), null);
  for (const source of ["manual", "bounce"]) assert.equal(await guess({ listed: [{ kind: "email", value: address, source }] }), null, source);
  assert.equal(await guess({ rules: [{ object: "contact", fields: [{ apiName: "email", level: "hidden" }] }] }), null);

  const agent = await world({ agent: true });
  await assert.rejects(agent.call("takeGuess", { contactId: "lena", address }), /Only a person/);
  const mine = await world();
  await assert.rejects(mine.call("takeGuess", { contactId: "lena", address: "lvogt@kestrel.test" }), /nothing was saved/);
  assert.deepEqual(mine.saved(), []);
  await mine.call("takeGuess", { contactId: "lena", address });
  assert.deepEqual(mine.saved().map((edit) => edit.patch), [{ email: address, emailStatus: "not_checked" }]);
});

test("a look saves what a page shows for this person, with its page, says what it missed, and saves nothing that is on a list", async () => {
  const pages = { "https://kestrel.test/": "<p>Phone +49 40 5550100</p><p>We bake bread.</p><p>Lena Vogt, Head of Sales, lena.vogt@kestrel.test</p>" };
  const looked = async (setup: Setup) => {
    const w = await world({ pages, colleagues: [], ...setup });
    assert.deepEqual((await w.call("look", { contactIds: ["lena"] })).started, ["lena"]);
    await w.runLooks();
    return { ...w, look: (await w.call("forPerson")).last };
  };
  const { saved, look } = await looked({});
  assert.deepEqual(saved().map(({ object, patch, evidence }) => [object, patch, evidence]), [
    ["contact", { email: "lena.vogt@kestrel.test", emailStatus: "found" }, "Found on https://kestrel.test/"], ["account", { phone: "+49 40 5550100" }, "Found on https://kestrel.test/"],
  ]);
  assert.deepEqual([look.state, look.error, look.missed], ["done", null, ["linkedin", "phone"]]);
  const listed = await looked({ listed: [{ kind: "email", value: "lena.vogt@kestrel.test" }] });
  assert.deepEqual(listed.saved().map((edit) => edit.object), ["account"]);
  assert.deepEqual((await looked({ listed: [{ kind: "person_email", value: "lena", contactId: "lena" }] })).saved().map((edit) => edit.object), ["account"]);
  assert.deepEqual((await looked({ listed: [{ kind: "person_voice", value: "lena", contactId: "lena" }] })).saved().map((edit) => edit.object), ["contact"]);
  const desk = await looked({ pages: { "https://kestrel.test/": "Kestrel. Phone 040 5550100" }, listed: [{ kind: "phone", value: "+49405550100" }] });
  assert.deepEqual([desk.saved(), desk.look.found], [[], []], "a list has the number in full");
  // The page speaks of who she was when the look began.
  const renamed = await looked({ meanwhile: { fullName: "Lena Roth" } });
  assert.deepEqual([renamed.saved(), renamed.look.error, renamed.look.found], [[], "changed", []]);
  assert.match((await (await world({ plan: false })).call("look", { contactIds: ["lena"] })).problem, /Connect your ChatGPT/);
  await assert.rejects((await world()).call("look", { contactIds: Array.from({ length: 11 }, (_, i) => `p${i}`) }), /1 to 10/);
});
