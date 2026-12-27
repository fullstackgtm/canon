import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type Access } from "../convex/lib/access.ts";
import { firstEmail, type FirstMail } from "../convex/lib/email/firstEmails.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { ContactRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const LONG_STOP = "Hello, I have had several messages from your company over the past months. Please remove me from your mailing list and stop contacting me, now and in the future. I am not going to answer any others. Thank you.";
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test("a stranger's first email reaches Home when a buyer may have written it, and mailings, notices and pitches do not", () => {
  const ours = (email: string) => email.endsWith("@acme.example");
  const mail = (body: string, extra: Partial<FirstMail> = {}) => firstEmail({ from: "jo@bakery.example", subject: "Hello", body, recipients: [{ email: "ada@acme.example" }], ...extra }, ours);
  const demo = "We saw your site. Can you show us a demo next week?";
  const cases: Array<[string, string, string, Partial<FirstMail>?]> = [
    ["an enquiry", "likely", demo],
    ["a small shop's desk address", "likely", demo, { from: "orders@bakery.example" }],
    // Never hidden for want of the right words.
    ["words that don't say", "may", "Saw your van on the estate. 22 of us."],
    ["a buyer who asks about unsubscribe pages", "likely", "Do you support a page where people unsubscribe? How much does it cost?"],
    ["a buyer a customer introduced, who answers that email", "likely", "Thanks Lee! Ada, nice to meet you.\n\nOn Mon, 1 Dec 2026 at 09:00, Lee Park <lee@customer.example> wrote:\n> Ada, meet Jo.", { inReplyTo: "intro@customer.example", recipients: [{ email: "ada@acme.example" }, { email: "lee@customer.example" }] }],
    ["an answer to an email of ours", "answer", "Thanks!\n\nOn Mon, 1 Dec 2026 at 09:00, Bob <bob@acme.example> wrote:\n> Hi Jo", { inReplyTo: "x@acme.example" }],
    ["a mailing", "mailing", "Ten ways to bake better bread this winter, from our own kitchen to yours. Read on for the flour we use, the oven we swear by, and the mistake everybody makes with salt.\n\nYou receive this email because you signed up. Unsubscribe"],
    ["what the mailbox put with advertising", "mailing", demo, { aside: true }],
    ["automatic by its headers", "automatic", demo, { headers: { references: [], automated: true } }],
    ["a receipt", "notice", "Total 12.00", { subject: "Your receipt #1234" }],
    ["a pitch", "pitch", "I noticed your site. We help companies like yours get more qualified leads. Worth a quick call this week?"],
    ["a wish to be left alone", "stop", "Please unsubscribe me."],
    ["a long one", "stop", LONG_STOP],
    ["a long one for a whole company", "stop", LONG_STOP.replace("remove me", "remove our email address").replace("stop contacting me", "leave it at that")],
    ["what they want to stop sending themselves", "may", "We'd like to stop sending invoices by hand."],
  ];
  for (const [what, is, body, extra] of cases) assert.equal(mail(body, extra), is, what);
});

/** Ada's mailbox in a workspace with one company, one person there, and one that only Bob sees. */
async function workspace(access: Access = accessOf({ userId: "users:ada", role: "admin" }), mailbox: unknown[] = []) {
  const orgId = "organizations:o", store = createMemoryRecordStore();
  await store.putAccounts(orgId, [{ id: "bakery", domain: "bakery.example", name: "Bakery", updatedAt: 1, version: 1, ownerId: "users:ada" }] as never);
  const person = (id: string, email: string, ownerId: string) => ({ id: id.toLowerCase().replace(" ", "-"), accountId: "bakery", fullName: id, email, status: "new", updatedAt: 1, ownerId }) as ContactRow;
  await store.putContacts(orgId, [person("Kim Lee", "kim@home.example", "users:ada"), person("Hidden", "hidden@bakery.example", "users:bob"), person("Max Moor", "", "users:ada")]);
  const whole = createFakeRecordClient({ store });
  const user = (name: string) => ({ _id: `users:${name}`, orgId, email: `${name}@acme.example`, name, role: "admin", isActive: true });
  const db = memoryDb({ organizations: [{ _id: orgId }], users: [user("ada"), user("bob")] });
  const added: unknown[] = [], edited: unknown[] = [];
  const as = (real: Record<string, unknown>) => ({ ...real, requireUser: async (ctx: { user: unknown }) => ctx.user, getCurrentUser: async (ctx: { user: unknown }) => ctx.user, agentClientOf: async () => null });
  const M = loadConvex(["firstEmails.ts", "emailAccounts.ts", "buyerReplies.ts", "suppressions.ts", "emailActions.ts", "notifications.ts", "dealPlays.ts", "meetingInvitations.ts", "theirEmail.ts"], {
    "lib/providers/linkedin.ts": (real) => ({ ...real, unipileEnv: () => ({}) }),
    "lib/email/transport.ts": () => ({ mailTransport: () => ({ listEmails: async () => ({ items: mailbox, cursor: null }) }) }),
    "dealPlays.ts": (real) => ({ ...real, principalCaller: { handler: async () => ({ access }) } }),
    "conversationActions.ts": (real) => ({ ...real, teamOfOrg: async () => ({ domains: new Set(["acme.example"]), emails: new Set() }) }),
    "lib.ts": as,
    "permissions.ts": (real) => ({ ...real, accessFor: async () => access, readerOf: async (ctx: { user: unknown }) => ({ user: ctx.user, access }) }),
    "records.ts": (real) => ({ ...real, requireCaller: async (ctx: { user: { _id: string } }) => ({ orgId, userId: ctx.user._id, access }), clientFor: () => whole, callerClient: () => scopedRecordClient(whole, [access], async () => null), principalClient: () => scopedRecordClient(whole, [access], async () => null), editRecord: async (_ctx: unknown, _caller: unknown, edit: unknown) => { edited.push(edit); } }),
    "addPerson.ts": (real) => ({ ...real, addPersonAs: async (_ctx: unknown, _caller: unknown, given: { person: { fullName: string; email: string } }) => { added.push(plain(given)); return { id: "new" }; } }),
    "associations.ts": (real) => ({ ...real, settleAfterCommit: async () => undefined }),
  });
  const ctx = (name = "ada"): any => {
    const run = (ref: unknown, args: unknown) => { const [file, fn] = String(ref).split(".").slice(-2); return M[`${file}.ts`][fn].handler(ctx(name), args); };
    return { db, user: db.rows("users").find((u) => u.name === name), auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => undefined }, runQuery: run, runMutation: run };
  };
  const F = M["firstEmails.ts"];
  const tell = (from: string, messageId: string, extra: Record<string, unknown> = {}) => F.tell.handler(ctx(), { orgId, userId: "users:ada", from, messageId, subject: "Demo?", inbox: "ada@acme.example", at: Date.now() - 60_000, likely: true, ...extra });
  const home = async (name?: string) => (plain(await F.forHome.handler(ctx(name), {})) as { rows: Array<{ ids: string[]; from: string; name: string; company: { id: string | null; name: string } | null; contactId: string | null; barred: boolean; likely: boolean }> }).rows;
  const replies = async () => plain(await M["buyerReplies.ts"].waitingInFull.handler(ctx(), {})) as Array<{ contactId: string; first?: boolean }>;
  const sent = (to: string, at = Date.now()) => M["emailAccounts.ts"].logSent.handler(ctx(), { accountId: "emailAccounts:a", messageId: `out-${to}`, subject: "Re: Demo?", at, to: [to], providerIds: [], people: [], awaits: false });
  /** Everything a webhook delivery goes through. */
  const receive = (from: string, messageId: string, body: string, at: number) => M["emailActions.ts"].receive.handler(ctx(), { unipileAccountId: "uni-a", from, subject: "Hello", body, messageId, at, inReplyTo: null, recipients: [{ email: "ada@acme.example" }], headers: { references: [], automated: false, automatic: false } });
  const bell = async () => plain(await M["notifications.ts"].list.handler(ctx(), {})) as { unread: number; items: unknown[] };
  return { db, orgId, ctx, F, M, tell, home, replies, sent, added, edited, receive, bell };
}
const from = (rows: Array<{ from: string }>) => rows.map((r) => r.from);

test("whoever writes first waits once per person for the mailbox's owner alone, until they are answered or are no buyer, which is not asked again", async () => {
  const w = await workspace();
  await w.db.insert("emailAccounts", { _id: "emailAccounts:a", orgId: w.orgId, userId: "users:ada", unipileAccountId: "local-a", address: "ada@acme.example", status: "ok" });
  await w.tell("Jo@Bakery.example", "jo-1", { name: "Jo Baker" });
  await w.tell("jo@bakery.example", "jo-1");
  await w.tell("jo@bakery.example", "jo-2");
  await w.tell("sam@gmail.com", "sam-1");
  const [jo] = (await w.home()).filter((r) => r.from === "jo@bakery.example");
  assert.deepEqual([jo.ids.length, jo.name, jo.company], [2, "Jo Baker", { id: "bakery", name: "Bakery" }]);
  assert.deepEqual([from(await w.home()).sort(), await w.home("bob")], [["jo@bakery.example", "sam@gmail.com"], []]);
  // Bob can't turn away someone who wrote to Ada.
  await w.F.no.handler(w.ctx("bob"), { ids: jo.ids });
  assert.equal((await w.home()).length, 2);
  await w.F.no.handler(w.ctx(), { ids: [jo.ids[0]] });
  await w.tell("jo@bakery.example", "jo-3");
  assert.deepEqual(from(await w.home()), ["sam@gmail.com"]);
  await w.F.no.handler(w.ctx(), { ids: [jo.ids[0]], undo: true });
  assert.equal((await w.home()).length, 2);
  // A sender who wrote five times without the words of a buyer, and then says them.
  for (let i = 0; i < 5; i++) await w.tell("max@odd.example", `max-${i}`, { likely: false });
  await w.tell("max@odd.example", "max-5", { at: Date.now() });
  const max = (await w.home()).find((r) => r.from === "max@odd.example")!;
  assert.deepEqual([max.likely, max.ids.length], [true, 5]);
  await w.F.no.handler(w.ctx(), { ids: max.ids });
  // An answer from Gmail itself. One sent before they wrote answers nothing.
  await w.sent("sam@gmail.com", Date.now() - 3_600_000);
  assert.equal((await w.home()).length, 2);
  await w.sent("sam@gmail.com");
  assert.deepEqual(from(await w.home()), ["jo@bakery.example"]);
  // They ask to be left alone, also after an earlier email: held, and gone from Home.
  await w.tell("lee@shop.example", "lee-0");
  await w.tell("lee@shop.example", "lee-1", { stop: true, at: Date.now() });
  assert.deepEqual([from(await w.home()), w.db.rows("suppressions").map((r) => r.value)], [["jo@bakery.example"], ["lee@shop.example"]]);
});

test("a role that may not add people is told of nobody, and one that sees its own is not told of a person who is hidden from it", async () => {
  const none = await workspace(accessOf({ userId: "users:ada", role: "rep", rules: [{ object: "contact", create: false }] } as never));
  await none.tell("jo@bakery.example", "jo-1");
  assert.deepEqual(await none.home(), []);
  await assert.rejects(none.F.add.handler(none.ctx(), { id: none.db.rows("notifications")[0]._id }), /role can't add people/);
  const all = await workspace();
  await all.tell("jo@bakery.example", "jo-1");
  const preview = await workspace({ ...accessOf({ userId: "users:ada", role: "admin" }), preview: true } as never);
  await preview.tell("jo@bakery.example", "jo-1");
  assert.deepEqual([(await all.home()).length, await preview.home()], [1, []]);
  // Added since as somebody else's: the open page can't read their email either.
  const own = await workspace(accessOf({ userId: "users:ada", role: "rep", rules: [{ object: "contact", visibility: "own" }] } as never));
  await own.tell("hidden@bakery.example", "hid-1");
  const opened = await own.M["theirEmail.ts"].read.handler(own.ctx(), { id: own.db.rows("notifications")[0]._id });
  assert.match(opened.problem, /no longer waits/);
});

test("adding them joins the company and the person there already, and what they wrote then waits as theirs", async () => {
  const w = await workspace();
  const add = async (address: string) => { const [row] = (await w.home()).filter((r) => r.from === address); return plain(await w.F.add.handler(w.ctx(), { id: row.ids[0] })) as { contactId: string; added: boolean; company: string | null; left: string[] }; };
  await w.tell("jo@mail.bakery.example", "jo-1", { name: "Jo Baker" });
  await w.tell("jo@mail.bakery.example", "jo-2");
  const gone = (await w.home())[0].ids[0];
  assert.deepEqual(await add("jo@mail.bakery.example"), { contactId: "new", name: "Jo Baker", added: true, company: "Bakery", left: [] });
  assert.deepEqual((w.added[0] as { company: unknown }).company, { id: "bakery" });
  assert.deepEqual([await w.home(), (await w.replies()).map((r) => [r.contactId, r.first])], [[], [["new", true]]]);
  assert.deepEqual(w.db.rows("observations").map((r) => (r.subject as { contactId: string }).contactId), ["new", "new"]);
  await w.db.patch(gone, { reply: { ...(await w.db.get(gone))!.reply as object, state: "done" } });
  await assert.rejects(w.F.add.handler(w.ctx(), { id: gone }), /dealt with already/);
  // Anyone can write under Kim's name, who has another address. Max has none on record yet.
  await w.tell("kim@bakery.example", "kim-1", { name: "Kim Lee" });
  const kim = await add("kim@bakery.example");
  assert.deepEqual([kim.contactId, kim.added, w.edited.length, /merge the two/.test(kim.left[0])], ["new", true, 0, true]);
  await w.tell("max@bakery.example", "max-1", { name: "Max Moor" });
  const max = await add("max@bakery.example");
  assert.deepEqual([max.contactId, max.added, (plain(w.edited[0]) as { patch: unknown }).patch], ["max-moor", false, { email: "max@bakery.example" }]);
  // A personal address names no company, and an unknown one starts it by its website.
  await w.tell("sam@gmail.com", "sam-1");
  await w.tell("ann@newco.example", "ann-1");
  await add("sam@gmail.com");
  await add("ann@newco.example");
  assert.deepEqual(w.added.slice(2).map((a) => (a as { company?: unknown }).company ?? null), [null, { domain: "newco.example", name: "Newco" }]);
});

test("an email Canon hears of late does not wait when the mailbox answered it already, and one delivered again while its writer is added waits once", async () => {
  const at = Date.now() - 600_000;
  const out = (to: string, copied: string[] = []) => ({ id: "out", message_id: "<out@acme.example>", date: new Date(at + 60_000).toISOString(), role: "sent", folders: ["SENT"], subject: "Re: Hello", from_attendee: { identifier: "ada@acme.example" }, to_attendees: [{ identifier: to }], cc_attendees: copied.map((identifier) => ({ identifier })), body_plain: "Yes." });
  const mailbox: unknown[] = [];
  const w = await workspace(undefined, mailbox);
  await w.db.insert("emailAccounts", { _id: "emailAccounts:a", orgId: w.orgId, userId: "users:ada", unipileAccountId: "uni-a", address: "ada@acme.example", status: "ok" });
  mailbox.push(out("sam@gmail.com", ["ann@newco.example"]));
  const demo = "Can you show us a demo next week?";
  await w.receive("sam@gmail.com", "sam-1", demo, at);
  assert.deepEqual(await w.home(), []);
  // Only copied on that answer.
  await w.receive("ann@newco.example", "ann-1", demo, at);
  assert.deepEqual(from(await w.home()), ["ann@newco.example"]);
  const [ann] = await w.home();
  await w.M["emailAccounts.ts"].logReceived.handler(w.ctx(), { orgId: w.orgId, userId: "users:ada", contactId: "new", from: "ann@newco.example", to: "ada@acme.example", subject: "Hello", messageId: "ann-1", at, reply: "reply", personal: true });
  // The page that was open on her email still leads to her.
  assert.deepEqual(plain(await w.ctx().runQuery("internal.firstEmails.offered", { id: ann.ids[0] })).from, "ann@newco.example");
  await w.F.settle.handler(w.ctx(), { from: "ann@newco.example", contactId: "new" });
  assert.deepEqual([(await w.replies()).length, await w.home()], [1, []]);
});

test("a stop holds at any length, also from someone in Canon, and a question about unsubscribing does not", async () => {
  const w = await workspace(), now = Date.now();
  await w.db.insert("emailAccounts", { _id: "emailAccounts:a", orgId: w.orgId, userId: "users:ada", unipileAccountId: "uni-a", address: "ada@acme.example", status: "ok" });
  const held = () => w.db.rows("suppressions").map((r) => r.value);
  await w.receive("kim@home.example", "kim-1", "Do you support a page where people unsubscribe? How much does it cost?", now);
  assert.deepEqual([held(), (await w.replies()).map((r) => r.first)], [[], [true]]);
  await w.receive("kim@home.example", "kim-2", LONG_STOP, now);
  await w.receive("lee@shop.example", "lee-1", LONG_STOP, now);
  assert.deepEqual([held().includes("kim@home.example"), held().includes("lee@shop.example"), await w.home()], [true, true, []]);
  // What Lee had asked before the stop comes in after it.
  await w.receive("lee@shop.example", "lee-0", "Can you show us a demo?", now - 3_600_000);
  assert.deepEqual(await w.home(), []);
});

test("the bell counts who reads like a buyer, only for a member who may add them, and the others never crowd it", async () => {
  const w = await workspace();
  await w.db.insert("notifications", { orgId: w.orgId, userId: "users:ada", source: { kind: "module", moduleId: "x" }, message: "Older", at: 1 });
  for (let i = 0; i < 210; i++) await w.tell(`p${i}@odd.example`, `p-${i}`, { likely: false });
  assert.deepEqual([(await w.bell()).items.length, (await w.bell()).unread], [1, 1]);
  await w.tell("jo@bakery.example", "jo-1");
  assert.deepEqual([(await w.bell()).items.length, (await w.bell()).unread], [2, 2]);
  for (const access of [{ ...accessOf({ userId: "users:ada", role: "admin" }), preview: { asName: "Ada" } }, accessOf({ userId: "users:ada", role: "rep", rules: [{ object: "contact", read: false }] } as never)]) {
    const other = await workspace(access as never);
    await other.tell("jo@bakery.example", "jo-1");
    assert.deepEqual([(await other.bell()).items.length, (await other.bell()).unread], [0, 0]);
  }
});
