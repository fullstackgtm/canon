import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import { chanceOf, groupsOf } from "../convex/lib/outreach.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { AccountRow, ContactRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import type { Outreach } from "../convex/outreach.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const DAY = 86_400_000;
const ORG = "organizations:o";
type Values = Record<string, unknown>;

/** What `answers` tells Ada, who wrote to everyone named in `sent` and has `rules`; `theirs` are a teammate's people. */
async function ask({ sent, received = [], calls = [], meetings = [], theirs = [], gap, rules = [], args = {}, role = "manager" }: {
  sent: Array<[contactId: string, daysAgo: number, extra?: Values]>; received?: Array<[contactId: string, daysAgo: number, extra: Values]>;
  calls?: Values[]; meetings?: Values[]; theirs?: string[]; gap?: Values; rules?: ObjectRule[]; args?: Values; role?: "rep" | "manager";
}): Promise<Outreach> {
  const now = Date.now();
  const db = memoryDb({
    organizations: [{ _id: ORG }],
    users: ["ada", "bob"].map((name) => ({ _id: `users:${name}`, orgId: ORG, email: `${name}@acme.example`, name, role, isActive: true })),
    emailAccounts: [{ _id: "emailAccounts:1", orgId: ORG, userId: "users:ada", address: "ada@acme.example" }],
    connectionStops: gap ? [{ _id: "connectionStops:1", orgId: ORG, userId: "users:ada", kind: "mailbox", ref: "a", address: "ada@acme.example", openedAt: 1, ...gap }] : [],
  });
  const log = (contactId: string, daysAgo: number, event: Values) => db.insert("observations", {
    orgId: ORG, subject: { object: "contact", contactId }, observedAt: now - daysAgo * DAY, occurredAt: now - daysAgo * DAY, body: typeof event.body === "object" ? event.body : { type: "email", key: `${contactId}:${daysAgo}:${String(event.kind)}`, event },
  });
  for (const [id, daysAgo, extra] of sent) await log(id, daysAgo, { kind: "sent", userId: "users:ada", from: "ada@acme.example", to: "", subject: "Pricing", body: "x", ...extra });
  for (const [id, daysAgo, extra] of received) await log(id, daysAgo, { kind: "received", userId: "users:ada", from: "", to: "ada@acme.example", subject: "Re: Pricing", body: "", ...extra });
  const store = createMemoryRecordStore();
  await store.putAccounts(ORG, [{ id: "co", name: "Birch", domain: "birch.example", ownerId: "users:ada", fit: 0, status: "new", segmentIds: [], source: "csv", updatedAt: 1, version: 1 } as AccountRow]);
  const ids = [...new Set([...sent.map(([id]) => id), ...calls.map((c) => String(c.contactId)), ...theirs, "new"])];
  await store.putContacts(ORG, ids.map((id) => ({ id, accountId: "co", fullName: id, title: "Owner", email: `${id}@birch.example`, ownerId: theirs.includes(id) ? "users:bob" : "users:ada", status: "new", updatedAt: 1 }) as ContactRow));
  const rows: Record<string, unknown[]> = Object.fromEntries(Object.entries({ call: calls, meeting: meetings }).map(([object, all]) => [object, all.map((values, i) => ({ id: `${object}${i}`, title: object, status: "active", createdAt: 1, values: { ownerId: "users:ada", ...values } }))]));
  const access = accessOf({ userId: "users:ada", role, rules, teams: [] });
  const client = scopedRecordClient({
    ...createFakeRecordClient({ store }),
    listBatch: async (_ws, queries) => queries.map((q) => ({ rows: (rows[q.object] ?? []).filter((r) => q.body.filter!.every((f) => !("op" in f) || inside((r as { values: Values }).values[f.field], f))), total: 0, nextCursor: null, projectedThrough: {} })) as never,
  }, [access], async () => null);
  const M = loadConvex(["outreach.ts", "dealCommittee.ts", "activityTargets.ts", "suppressions.ts"], {
    "lib.ts": (real) => ({ ...real, agentClientOf: async () => null }),
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: ORG, userId: "users:ada", role, access }), callerClient: () => client, clientFor: () => client }),
  });
  const runQuery = async (name: unknown, a: unknown): Promise<unknown> => {
    const [file, fn] = String(name).split(".").slice(-2);
    return file === "observations" ? [] : M[`${file}.ts`][fn].handler({ db, auth: { getUserIdentity: async () => null } }, a);
  };
  return JSON.parse(JSON.stringify(await M["outreach.ts"].answers.handler({ runQuery }, args)));
}
const inside = (at: unknown, { op, value }: { op: string; value?: unknown }) => typeof value !== "number" || (op === "gte" ? Number(at) >= value : op === "lte" ? Number(at) <= value : op === "gt" ? Number(at) > value : true);
const by = (o: Outreach) => Object.fromEntries(o.rows.map((r) => [r.id, r.answer ? `${r.status}:${r.answer}` : r.status]));

test("each person is counted once, and only a real answer is one", async () => {
  const o = await ask({
    sent: [["twice", 20], ["twice", 10], ["no", 9], ["bounced", 9], ["full", 9], ["corrected", 12], ["corrected", 6], ["away", 9], ["back", 9], ["fresh", 1], ["own", 9, { own: true, from: "" }], ["met", 9], ["missed", 9], ["invited", 9]],
    received: [["twice", 8, { class: "interested" }], ["no", 8, { class: "not_interested" }], ["bounced", 9, { reply: "bounce", hardBounce: true }], ["full", 9, { reply: "bounce", bounceStatus: "5.2.2" }], ["corrected", 11, { reply: "bounce", hardBounce: true }],
      ["away", 8, { reply: "auto_reply", returnOn: "2999-01-01" }], ["back", 8, { reply: "auto_reply", returnOn: "2001-01-01" }]],
    calls: [{ contactId: "spoke", callAt: Date.now() - 5 * DAY, outcome: "connected" }, { contactId: "voicemail", callAt: Date.now() - 5 * DAY, outcome: "left_voicemail" }, { contactId: "unsaid", callAt: Date.now() - 5 * DAY }],
    meetings: [{ contactId: "met", startAt: Date.now() - DAY, outcome: "completed" }, { contactId: "missed", startAt: Date.now() - DAY, outcome: "no_show" }, { contactId: "invited", startAt: Date.now() + DAY, outcome: "scheduled" }],
  });
  assert.deepEqual(by(o), {
    twice: "answered:yes", no: "answered:no", met: "answered:yes", spoke: "answered:other", corrected: "silent", back: "silent", missed: "silent", voicemail: "silent",
    away: "recent", invited: "recent", fresh: "recent", own: "unseen", unsaid: "unseen", bounced: "failed", full: "failed",
  });
  assert.equal(o.people, 15);
  assert.equal(Object.values(o.status).reduce((a, b) => a + b, 0), o.people);
  // The share is of people Canon can tell about: those away, just written to or out of its sight are no one's silence.
  assert.deepEqual([o.meetings?.held, o.judged, o.rate], [1, 8, 50]);
  // Someone who asked not to be written to is nobody to chase; someone nobody wrote to is who comes next.
  assert.deepEqual(o.next.people.map((p) => p.id), ["new"]);
});

test("a LinkedIn message someone sent themselves counts, and is silence only when Canon reads their LinkedIn", async () => {
  const linkedin = (event: Values) => ({ type: "linkedin", key: `linkedin:${String(event.kind)}`, event: { userId: "users:ada", ...event } });
  const o = await ask({
    sent: [["unread", 9, { body: linkedin({ kind: "sent", body: "Hi" }) }], ["read", 9, { body: linkedin({ kind: "sent", body: "Hi" }) }], ["said", 9, { body: linkedin({ kind: "sent", body: "Hi" }) }]],
    received: [["read", 9, { body: linkedin({ kind: "message", direction: "out" }) }], ["said", 7, { body: linkedin({ kind: "answered" }) }]],
  });
  assert.deepEqual(by(o), { unread: "unseen", read: "silent", said: "answered:other" });
  // Canon never reads a phone, so a text has an answer or can't be told.
  const text = (kind: string) => ({ type: "text", key: `text:${kind}`, event: { kind, app: "sms", userId: "users:ada", body: "Hi" } });
  const texted = await ask({ sent: [["asked", 9, { body: text("sent") }], ["told", 9, { body: text("sent") }]], received: [["told", 7, { body: text("received") }]] });
  assert.deepEqual(by(texted), { asked: "unseen", told: "answered:other" });
});

test("mail that only passed through Canon, and answers meant for a colleague, are read for what they are", async () => {
  // Its owner in the CRM is Ada whoever's mailbox it was.
  const logged = (direction: string, from: string, to: string) => ({ kind: "logged", provider: "hubspot", direction, from, to });
  const intake = (direction: string, extra: Values = {}) => ({ kind: "message", direction, ...extra });
  const o = await ask({
    args: { whose: "mine" },
    sent: [["away", 9], ["forwarded", 9, intake("out", { from: "ada@home.example" })], ["linked", 9, intake("out")], ["copied", 9], ["copied", 8.99, { kind: "logged", provider: "hubspot", direction: "outbound" }], ["colleague", 9], ["crm", 9, logged("outbound", "ada@acme.example", "")], ["other-crm", 9, logged("outbound", "ada@second.example", "")]],
    received: [["crm", 8, logged("inbound", "", "bob@acme.example")], ["elsewhere", 8, logged("inbound", "", "ada@acme.example")], ["away", 8.9, intake("in", { subject: "Automatic reply: Pricing" })], ["colleague", 8, { userId: "users:bob", class: "not_interested" }]],
  });
  assert.deepEqual(by(o), { away: "silent", forwarded: "unseen", linked: "silent", copied: "silent", colleague: "silent", crm: "silent", "other-crm": "unseen" });
  assert.deepEqual(o.rows.filter((r) => r.leave).map((r) => r.id).sort(), ["colleague", "crm"]);
});

test("silence from a mailbox Canon could not read is not called silence", async () => {
  const o = await ask({ sent: [["before", 9], ["other", 9, { from: "ada@second.example" }]], gap: { since: Date.now() - 5 * DAY } });
  assert.deepEqual(by(o), { before: "unseen", other: "silent" });
  assert.equal(o.unread[0].address, "ada@acme.example");
});

test("nobody a role hides is counted or named, and a role that sees its own people can't ask for more", async () => {
  const sent: Array<[string, number]> = [["mine", 9], ["hidden", 9]];
  const rules: ObjectRule[] = [{ object: "contact", visibility: "own", unowned: false }];
  const o = await ask({ sent, theirs: ["hidden", "hidden-new"], rules, role: "rep", args: { whose: "everyone" } });
  assert.deepEqual([o.whose, o.choices, o.people, Object.keys(by(o))], ["mine", ["mine"], 1, ["mine"]]);
  assert.ok(!JSON.stringify(o).includes("hidden"));
  assert.equal((await ask({ sent, theirs: ["hidden"] })).people, 2);
  // Seeing everyone's records does not make a rep's report anyone else's.
  for (const whose of ["everyone", "users:bob"]) assert.equal((await ask({ sent, role: "rep", args: { whose } })).whose, "mine");
});

test("one kind of people is named the best only when chance is an unlikely reason", () => {
  const people = (title: string, answered: number, of: number) => Array.from({ length: of }, (_, i) => ({ answered: i < answered, name: "A B", title, company: null, industry: null, subject: null }));
  const verdict = (...groups: ReturnType<typeof people>[]) => groupsOf(groups.flat())[0].verdict;
  assert.equal(verdict(people("VP Sales", 3, 4), people("Office Manager", 0, 5)), "early");
  assert.equal(verdict(people("VP Sales", 4, 12), people("Office Manager", 3, 12)), "even");
  assert.equal(verdict(people("VP Sales", 9, 12), people("Office Manager", 1, 12)), "best");
  // Two that do as well are both named, not one of them.
  assert.equal(groupsOf([...people("VP Sales", 14, 20), ...people("Director", 14, 20), ...people("Office Manager", 0, 40)])[0].best, 2);
  // Fisher's tea taster: all 4 right of 8 cups is 1 in 70.
  assert.ok(Math.abs(chanceOf(4, 4, 4, 8) - 1 / 70) < 1e-9);
});
