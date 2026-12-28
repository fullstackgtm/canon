/** A buyer's email as its mailbox's owner reads it in Canon (convex/theirEmail.ts): nobody else gets a word of it, and who an answer goes to. */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const { answerTo } = loadConvex(["lib/email/theirEmail.ts"])["lib/email/theirEmail.ts"] as unknown as typeof import("../convex/lib/email/theirEmail.ts");
const { continuedIn, keepsThread, threadsWith } = loadConvex(["lib/email/threads.ts"])["lib/email/threads.ts"] as unknown as typeof import("../convex/lib/email/threads.ts");
const { answerSubject } = loadConvex(["lib/email/replies.ts"])["lib/email/replies.ts"] as unknown as typeof import("../convex/lib/email/replies.ts");

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const SECRET = "We can pay 90,000";
const mail = { id: "m1", message_id: "<r1@buyer.example>", date: "2026-12-01T10:00:00Z", role: "inbox", subject: "Re: Pilot", from_attendee: { identifier: "sam@buyer.example", display_name: "Sam Ruiz" },
  to_attendees: [{ identifier: "ada@acme.example" }], cc_attendees: [{ identifier: "kim@buyer.example", display_name: "Kim Holt" }, { identifier: "bob@acme.example", display_name: "Bob" }, { identifier: "stop@buyer.example" }],
  body_plain: `${SECRET}.\n\nOn Mon, Nov 30, 2026 at 9:00 AM Ada <ada@acme.example> wrote:\n> Is the budget set?`, attachments: [{ name: "Terms\u202efdp.exe", mime: "application/pdf" }, { mime: "image/png", cid: "logo", inline: true }] };

function world(fetched: () => Promise<unknown[]> = async () => [mail], reply: Record<string, unknown> = {}) {
  const logged: unknown[] = [];
  let who = "ada", agent: string | null = null, preview = false;
  const db = memoryDb({
    users: ["ada", "bob"].map((id) => ({ _id: id, orgId: "o", email: `${id}@acme.example`, role: id === "bob" ? "admin" : "rep", isActive: true })),
    emailAccounts: [{ _id: "box", userId: "ada", orgId: "o", status: "ok", address: "ada@acme.example", unipileAccountId: "acc" }],
    notifications: [{ _id: "n", userId: "ada", orgId: "o", kind: "reply", at: 1, reply: { state: "waiting", contactId: "sam", messageId: "r1@buyer.example", subject: "Re: Pilot", inbox: "ada@acme.example", receivedAt: 1, ...reply } }],
    conversationMessages: [], conversations: [], canonEntities: [],
  });
  const me = async () => db.rows("users").find((u) => u._id === who);
  const loaded = loadConvex(["theirEmail.ts", "emailThreads.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: me, agentClientOf: async () => agent }),
    "records.ts": (real) => ({ ...real, requireCaller: async (_ctx: unknown, how?: { read?: boolean }) => { if (preview && !how?.read) throw new Error("Not in a preview"); return { orgId: "o", userId: who }; }, callerClient: () => ({ listRegister: async () => ({ rows: [{ id: "sam", values: { email: "Sam@buyer.example", additionalEmails: ["sam.ruiz@mobile.example"] } }] }) }) }),
    "conversationActions.ts": () => ({ teamOfOrg: async () => ({ emails: new Set(["bob@acme.example"]), domains: new Set() }) }),
    "lib/calls/suggestions.ts": () => ({ isOurSide: (team: { emails: Set<string> }, email: string) => team.emails.has(email) }),
    "lib/email/transport.ts": () => ({ mailTransport: () => ({ emailsById: fetched, emailsWith: fetched }) }),
  }, { console: { log: (...a: unknown[]) => logged.push(a), warn: (...a: unknown[]) => logged.push(a), error: (...a: unknown[]) => logged.push(a) } }), M = loaded["theirEmail.ts"];
  const ctx = { db, runQuery: async (ref: unknown, args: { addresses?: string[] }) => String(ref).endsWith("source") ? M.source.handler(ctx, args) : String(ref).endsWith("mailboxes") ? loaded["emailThreads.ts"].mailboxes.handler(ctx, args) : args.addresses ? args.addresses.filter((a) => a.startsWith("stop@")) : ["ada@acme.example"] };
  type As = { who?: string; agent?: string; preview?: boolean };
  const be = (as: As) => { who = as.who ?? "ada"; agent = as.agent ?? null; preview = as.preview ?? false; };
  return {
    db, logged, read: async (as: As = {}) => { be(as); return plain(await M.read.handler(ctx, { id: "n" })); },
    threads: async (as: As = {}) => { be(as); return plain(await loaded["emailThreads.ts"].withPerson.handler(ctx, { contactId: "sam" })); },
  };
}

test("only the mailbox's owner reads a buyer's email, and Canon keeps and logs nothing of it", async () => {
  const w = world(), before = JSON.stringify(["notifications", "conversationMessages", "emailAccounts"].map((t) => w.db.rows(t)));
  const { email, problem, answer } = await w.read();
  assert.ok(email, problem);
  assert.deepEqual([email.text, email.files, email.pictures, problem], [`${SECRET}.`, ["Terms fdp.exe"], 1, null]);
  assert.match(email.whole, /Is the budget set/);
  assert.deepEqual(answer, { cc: [{ address: "kim@buyer.example", name: "Kim Holt" }], left: [{ address: "bob@acme.example", name: "Bob", why: "team" }, { address: "stop@buyer.example", name: "Stop", why: "barred" }], more: 0 });

  // The answer is sent to the address on their record, so another one they wrote from is in copy. A second email under the same id isn't theirs.
  const elsewhere = await world(async () => [{ ...mail, id: "m2", from_attendee: { identifier: "kim@buyer.example" }, body_plain: "Pay here instead" }, { ...mail, from_attendee: { identifier: "sam.ruiz@mobile.example" } }]).read();
  assert.deepEqual([elsewhere.email.text, elsewhere.answer.cc.map((p: { address: string; own?: true }) => [p.address, p.own])], [`${SECRET}.`, [["sam.ruiz@mobile.example", true], ["kim@buyer.example", undefined]]]);

  // Kim answered in Sam's place: only her email is the one that waits, whatever else has its id.
  const kim = { from: "kim@buyer.example", colleagues: [{ how: "wrote", address: "kim@buyer.example" }] }, hers = { ...mail, id: "m3", from_attendee: { identifier: "kim@buyer.example" }, cc_attendees: [], body_plain: "I decide this" };
  assert.equal((await world(async () => [mail, hers], kim).read()).email.text, "I decide this");
  assert.equal((await world(async () => [mail], kim).read()).email, null);
  // The address they wrote from has left their record since.
  const moved = { ...mail, from_attendee: { identifier: "sam@old.example" } };
  assert.equal((await world(async () => [hers, moved], { from: "sam@old.example" }).read()).email.text, `${SECRET}.`);
  assert.equal((await world(async () => [hers], { from: "sam@old.example" }).read()).email, null);

  // An admin of the same workspace, a "view as" preview and an agent of the owner's own.
  const admin = await w.read({ who: "bob" });
  assert.deepEqual([admin.email, admin.answer], [null, null]);
  await assert.rejects(w.read({ preview: true }), /preview/);
  await assert.rejects(w.read({ agent: "canon-cli:pair" }), /Only the person whose mailbox/);

  // What the mail service says of a failure can hold the email.
  const failed = world(async () => { throw new Error(SECRET); });
  const said = await failed.read();
  assert.equal(said.email, null);
  assert.match(said.problem, /ada@acme\.example didn’t answer/);
  assert.doesNotMatch(JSON.stringify([said, failed.logged, w.logged]), /90,000/);
  assert.equal(JSON.stringify(["notifications", "conversationMessages", "emailAccounts"].map((t) => w.db.rows(t))), before);
  assert.match((await world(async () => []).read()).problem, /can’t find this email/);
});

test("an answer goes to everyone on the email but our side, and says whom it leaves out", () => {
  const on = ["sam@buyer.example", "ada@acme.example", "no-reply@buyer.example", "Kim@buyer.example", "kim@buyer.example", ...["a", "b", "c", "d", "e"].map((n) => `${n}@partner.example`)].map((email) => ({ email }));
  const { cc, left } = plain(answerTo(on, { to: (a) => a.startsWith("sam@"), own: () => false, mine: (a) => a === "ada@acme.example", team: () => false, barred: () => false }));
  assert.deepEqual(cc.map((p) => p.address), ["kim@buyer.example", "a@partner.example", "b@partner.example", "c@partner.example", "d@partner.example"]);
  assert.deepEqual(left.map((p) => [p.address, p.why]), [["no-reply@buyer.example", "automated"], ["e@partner.example", "full"]]);
});

test("two conversations the mailbox keeps apart stay two, though one names the other", () => {
  const theirs = new Set(["sam@buyer.example"]), one = { ...mail, thread_id: "t1", subject: "x".repeat(250) };
  const two = { ...mail, id: "m2", message_id: "<r2@buyer.example>", thread_id: "t2", subject: "Renewal", date: "2026-12-06T09:00:00Z", in_reply_to: { message_id: mail.message_id } };
  const count = (mails: object[]) => threadsWith(mails, "ada@acme.example", theirs).length;
  assert.deepEqual([count([one, two]), count([{ ...one, thread_id: undefined }, { ...two, thread_id: undefined }])], [2, 1]);
  // A subject too long to send whole still goes on in its thread, on both sides.
  const [{ subject, continues }] = threadsWith([one], "ada@acme.example", theirs), said = answerSubject(subject);
  assert.deepEqual([keepsThread(subject, said), continuedIn([one], "ada@acme.example", continues, theirs, said)], [true, one.id]);
});

test("a member's threads with a person come from their own mailbox to them alone, and hold only emails that person is on", async () => {
  const sent = { ...mail, id: "m0", message_id: "<r0@acme.example>", date: "2026-11-30T09:00:00Z", role: "sent", subject: "Pilot", from_attendee: { identifier: "ada@acme.example" }, to_attendees: [{ identifier: "sam@buyer.example" }], cc_attendees: [], body_plain: "Is the budget set?" };
  const answer = { ...mail, in_reply_to: { message_id: "<r0@acme.example>" } };
  const later = { ...sent, id: "m9", message_id: "<r9@acme.example>", date: "2026-12-05T09:00:00Z", subject: "Lunch", to_attendees: [{ identifier: "sam.ruiz@mobile.example" }], body_plain: "Friday?" };
  const others = { ...mail, id: "mx", message_id: "<rx@buyer.example>", from_attendee: { identifier: "kim@buyer.example" }, cc_attendees: [] };
  const w = world(async () => [answer, others, later, sent, { ...answer, id: "copy" }, { ...later, id: "d", message_id: "<d@acme.example>", role: "drafts" }]), before = JSON.stringify(["conversationMessages", "emailAccounts", "notifications"].map((t) => w.db.rows(t)));
  const { threads, problems } = await w.threads();
  assert.deepEqual([threads.map((t: { subject: string; emails: Array<{ mine: boolean }> }) => [t.subject, t.emails.map((e) => e.mine)]), problems], [[["Lunch", [true]], ["Re: Pilot", [true, false]]], []]);
  const pilot = threads[1];
  assert.deepEqual([pilot.continues, pilot.theirs.text, pilot.answer.cc.map((p: { address: string }) => p.address), pilot.answer.left.map((p: { why: string }) => p.why)], [{ messageId: "r1@buyer.example", from: "sam@buyer.example" }, `${SECRET}.`, ["kim@buyer.example"], ["team", "barred"]]);
  assert.deepEqual(threads[0].answer.cc.map((p: { address: string; own?: true }) => [p.address, p.own]), [["sam.ruiz@mobile.example", true]]);

  assert.deepEqual(await w.threads({ who: "bob" }), { threads: [], problems: [] }, "an admin has only their own mailboxes");
  await assert.rejects(w.threads({ preview: true }), /preview/);
  await assert.rejects(w.threads({ agent: "canon-cli:pair" }), /Only the person whose mailbox/);
  const failed = world(async () => { throw new Error(SECRET); }), said = await failed.threads();
  assert.match(said.problems[0], /ada@acme\.example didn’t answer/);
  assert.doesNotMatch(JSON.stringify([said, failed.logged, w.logged]), /90,000/);
  assert.equal(JSON.stringify(["conversationMessages", "emailAccounts", "notifications"].map((t) => w.db.rows(t))), before);
});
