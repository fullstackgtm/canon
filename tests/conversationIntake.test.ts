import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { accessOf } from "../convex/lib/access.ts";
import { teamOf } from "../convex/lib/calls/suggestions.ts";
import { EMAIL_INTAKE_TEXT_VERSION } from "../convex/lib/conversations/consent.ts";
import { intakeMailOf, mailEventOf, mailVerdict, sentMailOf } from "../convex/lib/conversations/email.ts";
import { contactBySlug } from "../convex/lib/conversations/intake.ts";
import { ownerThreadWith, readableTexts, readableThread } from "../convex/lib/conversations/store.ts";
import { conversationRows, type ConversationSummary } from "../convex/lib/conversations/view.ts";
import { messageEntries } from "../convex/lib/email/history.ts";
import { loggedAway } from "../convex/lib/email/silence.ts";
import { linkedinMessageOf } from "../convex/lib/linkedin/inbound.ts";
import { createUnipileClient } from "../convex/lib/linkedin/unipile.ts";
import { linkedinEventOf } from "../convex/lib/signals/contactLog.ts";
import { recordTimeline } from "../convex/lib/timeline.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const M = loadConvex(["conversations.ts", "emailAccounts.ts", "conversationExtract.ts", "observations.ts"]);
/** The same modules with the signed-in member taken from `ctx.user`. */
const signedIn = loadConvex(["conversations.ts", "buyerReplies.ts"], { "lib.ts": (real) => ({ ...real, requireUser: async (ctx: { user: unknown }) => ctx.user, getCurrentUser: async (ctx: { user: unknown }) => ctx.user }) });
const jobFiles = loadConvex(["lib/runs.ts", "lib/jobPhases.ts"]);
const { isFillJob, jobEntry, jobShownTo } = { ...jobFiles["lib/runs.ts"], ...jobFiles["lib/jobPhases.ts"] } as unknown as {
  isFillJob: (job: unknown) => boolean; jobEntry: (job: unknown, now: number) => { status: string }; jobShownTo: (job: unknown, userId: string) => boolean;
};
/** Rows from the loaded modules' realm, as plain values. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
/** Active members of the test workspace, by id: intake reads only an active member's accounts. */
const members = (...ids: string[]) => ids.map((id) => ({ _id: `users:${id}`, orgId: "organizations:o", email: `${id}@acme.com`, isActive: true }));

test("the webhook parser keeps 1:1 messages either way and drops group chats and spam", () => {
  const base = {
    event: "message_received", account_type: "LINKEDIN", account_id: "acc", chat_id: "chat", message_id: "m1", message: "Can we talk Tuesday?",
    timestamp: "2026-10-20T10:00:00Z", account_info: { user_id: "me" },
    sender: { attendee_provider_id: "them", attendee_name: "Grace", attendee_profile_url: "https://www.linkedin.com/in/grace-h" },
    attendees: [{ attendee_provider_id: "them", attendee_name: "Grace" }],
  };
  assert.deepEqual(linkedinMessageOf(base), {
    accountId: "acc", chatId: "chat", messageId: "m1", direction: "in", at: Date.parse("2026-10-20T10:00:00Z"), from: "them",
    text: "Can we talk Tuesday?", counterpart: { providerId: "them", name: "Grace", profileUrl: "https://www.linkedin.com/in/grace-h" },
  });
  const sent = linkedinMessageOf({ ...base, is_sender: true, sender: { attendee_provider_id: "me" } });
  assert.deepEqual([sent?.direction, sent?.counterpart.providerId], ["out", "them"]);
  assert.equal(linkedinMessageOf({ ...base, attendees: [...base.attendees, { attendee_provider_id: "third" }] }), null);
  assert.equal(linkedinMessageOf({ ...base, folder: ["INBOX_LINKEDIN_SPAM"] }), null);
});

function setup(ingest = true) {
  const now = Date.now();
  const db = memoryDb({
    users: members("owner", "mate"),
    linkedinAccounts: [
      { _id: "linkedinAccounts:a", orgId: "organizations:o", userId: "users:owner", unipileAccountId: "u-a", status: "ok", publicIdentifier: "ada-rep", ingest },
      { _id: "linkedinAccounts:b", orgId: "organizations:o", userId: "users:mate", unipileAccountId: "u-b", status: "ok", publicIdentifier: "bob-rep" },
    ],
    linkedinEnrollments: [{ _id: "linkedinEnrollments:e", orgId: "organizations:o", senderAccountId: "linkedinAccounts:a", providerId: "them", contactId: "contact-grace" }],
  });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const call = (fn: string, args: Record<string, unknown>) => M["conversations.ts"][fn].handler(ctx, args);
  const msg = (id: string, direction = "in") => ({ messageId: id, direction, at: now - 1000, from: direction === "in" ? "them" : "me", text: `text of ${id}` });
  const store = (messages: ReturnType<typeof msg>[], extra: Record<string, unknown> = {}) =>
    call("storeLinkedin", { accountId: "linkedinAccounts:a", chatId: "chat", counterpart: { providerId: "them", name: "Grace", profileUrl: "https://linkedin.com/in/grace-h" }, messages, ...extra });
  const keys = () => db.rows("observations").map((o) => (o.body as { key: string }).key);
  return { db, ctx, call, msg, store, keys };
}

test("intake matches, stores once, logs the timeline without text, and keeps nothing for an account that did not opt in", async () => {
  const s = setup();
  assert.equal(await s.call("contactForProviderId", { accountId: "linkedinAccounts:a", providerId: "them" }), "contact-grace");
  assert.equal(contactBySlug("Grace-H", [{ id: "c1", values: { linkedinUrl: "https://www.linkedin.com/in/grace-h/" } }, { id: "c2", values: { linkedinUrl: "linkedin.com/in/grace-hopper" } }]), "c1");

  // Unmatched: stored with who they are, nothing on any timeline.
  assert.equal(await s.store([s.msg("m1")]), 1);
  assert.deepEqual(plain(s.db.rows("conversations").map((c) => [c.contactIds, (c.counterpart as { name: string }).name])), [[[], "Grace"]]);
  assert.deepEqual(s.keys(), []);

  // Matched later: earlier messages attach; a repeat is stored once; a cadence reply already logged is not logged twice.
  await s.db.insert("observations", { orgId: "organizations:o", subject: { object: "contact", contactId: "contact-grace" }, body: { type: "linkedin", key: "linkedin:reply:m3", event: { kind: "reply_received" } } });
  assert.equal(await s.store([s.msg("m1"), s.msg("m2", "out"), s.msg("m3")], { contactId: "contact-grace" }), 2);
  assert.deepEqual(s.keys().sort(), ["linkedin:msg:m1", "linkedin:msg:m2", "linkedin:reply:m3"]);
  assert.equal(s.db.rows("conversationMessages").length, 3);
  assert.doesNotMatch(JSON.stringify(s.db.rows("observations")), /text of/);
  assert.ok((s.db.rows("conversations")[0].extractDueAt as number) > Date.now() - 1000);

  // A chat with a teammate's account, and any chat on an account that did not opt in, keep nothing.
  assert.equal(await s.store([s.msg("m9")], { chatId: "team", counterpart: { providerId: "bob", profileUrl: "https://linkedin.com/in/bob-rep" } }), 0);
  const off = setup(false);
  assert.equal(await off.store([off.msg("m1")]), 0);
  assert.deepEqual([off.db.rows("conversations").length, off.db.rows("conversationMessages").length], [0, 0]);
});

test("message text is shown to its owner and to roles that read their activity, metadata only to the rest", async () => {
  const s = setup();
  await s.store([s.msg("m1")], { contactId: "contact-grace" });
  const read = async (access: ReturnType<typeof accessOf>) => plain(await readableTexts(s.ctx as never, access, "organizations:o" as never, ["linkedin:msg:m1", "linkedin:msg:unknown"]));
  const ownOnly = [{ object: "note", visibility: "own" as const }];
  assert.deepEqual(await read(accessOf({ userId: "users:owner", role: "rep", rules: ownOnly })), { "linkedin:msg:m1": { text: "text of m1" } });
  assert.deepEqual(await read(accessOf({ userId: "users:mate", role: "rep" })), { "linkedin:msg:m1": { text: "text of m1" } });
  assert.deepEqual(await read(accessOf({ userId: "users:mate", role: "rep", rules: ownOnly })), { "linkedin:msg:m1": { hidden: true, ownerUserId: "users:owner" } });
});

test("a record's conversations merge threads, calls and meetings newest first, and a thread hides text from those who may not read it", async () => {
  const thread = (id: string, lastMessageAt: number): ConversationSummary => ({ id, channel: "linkedin", lastMessageAt, contactId: "c", counterpart: "Grace", ownerUserId: "users:owner", proposals: 0, suggestions: 0 });
  const rows = conversationRows([thread("t1", 30), thread("t2", 10), thread("t1", 30)], [
    { id: "m1", kind: "meeting", at: 20, title: "Kickoff", startAt: 20, ownerId: null },
    { id: "n1", kind: "note", at: 40, body: "not a conversation", ownerId: null },
    { id: "ahead", kind: "meeting", at: 60, title: "Next week", startAt: 60, ownerId: null },
    { id: "off", kind: "meeting", at: 25, title: "Called off", startAt: 25, outcome: "canceled", ownerId: null },
  ], 10, 50);
  assert.deepEqual(rows.map((r) => `${r.kind}:${r.id}`), ["conversation:t1", "meeting:m1", "conversation:t2"]);
  assert.equal(conversationRows([thread("t1", 30), thread("t2", 10)], [], 1).length, 1);

  const s = setup();
  await s.store([s.msg("m1"), s.msg("m2", "out")], { contactId: "contact-grace" });
  await s.store([s.msg("m3")], { contactId: "contact-grace" });
  // The record page finds the conversation through one link per contact, written once.
  assert.deepEqual(plain(s.db.rows("conversationContacts").map((r) => r.contactId)), ["contact-grace"]);
  const c = s.db.rows("conversations")[0] as never;
  const read = async (access: ReturnType<typeof accessOf>) => plain(await readableThread(s.ctx as never, access, c, 1));
  const ownOnly = [{ object: "note", visibility: "own" as const }];
  const mine = await read(accessOf({ userId: "users:owner", role: "rep", rules: ownOnly }));
  assert.deepEqual([mine.more, mine.messages.map((m: { text: string }) => m.text)], [true, ["text of m3"]]);
  const theirs = await read(accessOf({ userId: "users:mate", role: "rep", rules: ownOnly }));
  assert.deepEqual([theirs.messages[0].hidden, "text" in theirs.messages[0]], [true, false]);
});

test("an email is kept with its reply text when it is with someone outside the team, and not when it is internal, automated or bulk", () => {
  const team = teamOf(["ada@acme.com", "bob@acme.com"], []);
  const raw = {
    id: "e1", message_id: "<m1@hopper.io>", thread_id: "t1", date: "2026-10-20T10:00:00Z", role: "inbox", subject: "Pricing",
    from_attendee: { identifier: "Grace@Hopper.io", display_name: "Grace" }, to_attendees: [{ identifier: "ada@acme.com" }],
    body_plain: "Tuesday works.\n\nOn Mon, Ada wrote:\n> hi", headers: [{ name: "Received", value: "x" }],
  };
  const mail = intakeMailOf(raw, "ada@acme.com")!;
  assert.deepEqual([mail.direction, mail.from.email, mail.messageId, mail.threadId, mail.text], ["in", "grace@hopper.io", "m1@hopper.io", "t1", "Tuesday works."]);
  assert.deepEqual(mailVerdict(mail, "ada@acme.com", team), {
    keep: true, counterpart: { email: "grace@hopper.io", name: "Grace", domain: "hopper.io" }, participants: [{ email: "grace@hopper.io", name: "Grace" }],
  });
  const verdict = (extra: Record<string, unknown>) => mailVerdict(intakeMailOf({ ...raw, ...extra }, "ada@acme.com")!, "ada@acme.com", team);
  const sent = { role: "sent", from_attendee: { identifier: "ada@acme.com" } };
  assert.deepEqual(verdict({ ...sent, to_attendees: [{ identifier: "bob@acme.com" }] }), { keep: false, reason: "team" });
  assert.equal(verdict({ ...sent, to_attendees: [{ identifier: "grace@gmail.com" }] }).keep, true);
  assert.deepEqual(verdict({ headers: [{ name: "List-Unsubscribe", value: "<mailto:u@hopper.io>" }] }), { keep: false, reason: "automated" });
  assert.deepEqual(verdict({ from_attendee: { identifier: "no-reply@hopper.io" } }), { keep: false, reason: "automated" });
  // The inbox's own out-of-office answer; its own sequence email carries a list header and is still theirs.
  assert.deepEqual(verdict({ ...sent, to_attendees: [{ identifier: "grace@gmail.com" }], headers: [{ name: "Auto-Submitted", value: "auto-replied" }] }), { keep: false, reason: "automated" });
  assert.equal(verdict({ ...sent, to_attendees: [{ identifier: "grace@gmail.com" }], headers: [{ name: "List-Unsubscribe", value: "<mailto:u@acme.com>" }] }).keep, true);
  assert.deepEqual(verdict({ ...sent, to_attendees: Array.from({ length: 11 }, (_, i) => ({ identifier: `p${i}@hopper.io` })) }), { keep: false, reason: "bulk" });
  assert.equal(intakeMailOf({ ...raw, role: "drafts" }, "ada@acme.com"), null);
  assert.deepEqual(mailEventOf({ event: "mail_sent", account_id: "acc", email_id: "e1" }), { accountId: "acc", emailId: "e1" });
});

test("an Outlook email, in the shape Unipile documents for every provider, is read as the same email from Gmail", () => {
  const team = teamOf(["ada@example.com"], []);
  const common = {
    message_id: "<m1@mail.example.org>", date: "2026-10-20T10:00:00Z", role: "inbox", subject: "Pricing",
    from_attendee: { identifier: "grace@example.org", display_name: "Grace" }, to_attendees: [{ identifier: "ada@example.com" }],
    in_reply_to: { message_id: "<m0@mail.example.com>", id: "u-m0" }, body_plain: "Tuesday works.\n\nOn Mon, Ada wrote:\n> hi",
  };
  const gmail = intakeMailOf({ ...common, id: "g1", type: "GOOGLE_OAUTH", thread_id: "t1", folders: ["INBOX"], headers: [] }, "ada@example.com")!;
  // developer.unipile.com/reference/mailscontroller_getmail: Outlook adds provider_immutable_id and categories; thread_id is optional.
  const outlook = intakeMailOf({ ...common, id: "o1", type: "OUTLOOK", folders: ["Inbox"], provider_immutable_id: "AAkALg-fixture", categories: [] }, "ada@example.com")!;
  assert.deepEqual({ ...outlook, emailId: "g1", providerIds: ["g1"], threadId: "t1" }, gmail);
  assert.deepEqual(mailVerdict(outlook, "ada@example.com", team), mailVerdict(gmail, "ada@example.com", team));
  for (const folder of ["Sent Items", "Deleted Items", "Junk Email", "Drafts"]) {
    const mail = intakeMailOf({ ...common, id: "o2", type: "OUTLOOK", folders: [folder], role: "unknown" }, "ada@example.com");
    assert.equal(folder === "Sent Items" ? mail?.direction : mail, folder === "Sent Items" ? "out" : null, folder);
  }
});

test("email intake logs each email once without text, and leaves Canon's sends and live replies to their own lines", async () => {
  const db = memoryDb({
    users: members("owner"),
    emailAccounts: [
      { _id: "emailAccounts:g", orgId: "organizations:o", userId: "users:owner", unipileAccountId: "u-g", address: "ada@acme.com", status: "ok", ingest: true },
      { _id: "emailAccounts:off", orgId: "organizations:o", userId: "users:owner", unipileAccountId: "u-off", address: "ada2@acme.com", status: "ok" },
    ],
    observations: [{ orgId: "organizations:o", subject: { object: "contact", contactId: "contact-grace" }, body: { type: "email", key: "email:received:m2", event: { kind: "received" } } }],
  });
  const scheduled: string[] = [];
  const ctx = { db, scheduler: { runAfter: async (_ms: number, fn: unknown) => { scheduled.push(String(fn)); } } };
  const mail = (id: string, direction: "in" | "out", extra: Record<string, unknown> = {}) =>
    ({ messageId: id, direction, at: Date.now() - 1000, from: direction === "in" ? "grace@hopper.io" : "ada@acme.com", to: "grace@hopper.io", subject: "Pricing", text: `text of ${id}`, viaCanon: false, ...extra });
  const store = (messages: unknown[], extra: Record<string, unknown> = {}) => M["conversations.ts"].storeEmail.handler(ctx, {
    accountId: "emailAccounts:g", threadId: "t1", subject: "Pricing", counterpart: { email: "grace@hopper.io", domain: "hopper.io" },
    participants: [{ email: "grace@hopper.io" }], contacts: [{ email: "grace@hopper.io", contactId: "contact-grace" }], live: false, messages, ...extra,
  });
  const keys = () => db.rows("observations").map((o) => (o.body as { key: string }).key).sort();

  // A received email the reply path logged, and one Canon sent, get no second line.
  assert.equal(await store([mail("m1", "out"), mail("m2", "in"), mail("m3", "out", { viaCanon: true })]), 3);
  assert.deepEqual(keys(), ["email:msg:m1", "email:received:m2"]);
  // A webhook's received email is the reply path's to log; a reply without Unipile's thread joins its parent's.
  assert.equal(await store([mail("m4", "in", { references: ["m1"] })], { live: true }), 1);
  assert.equal(await store([mail("m5", "in", { inReplyTo: "m1" })], { threadId: null }), 1);
  assert.deepEqual(keys(), ["email:msg:m1", "email:msg:m5", "email:received:m2"]);
  assert.deepEqual(plain(db.rows("conversations").map((c) => [c.channel, c.externalThreadId, c.contactIds, c.subject])), [["email", "msg:m1", ["contact-grace"], "Pricing"]]);
  assert.doesNotMatch(JSON.stringify(db.rows("observations")), /text of/);
  const owner = accessOf({ userId: "users:owner", role: "rep", rules: [{ object: "note", visibility: "own" as const }] });
  assert.deepEqual(plain(await readableTexts(ctx as never, owner, "organizations:o" as never, ["email:received:m2", "email:sent-elsewhere"])), { "email:received:m2": { text: "text of m2" } });
  assert.equal(await store([mail("m9", "in")], { accountId: "emailAccounts:off" }), 0);

  // The reply path keeps no text, and skips an email intake already logged while its reply still wakes the plays.
  const log = (messageId: string, over = {}) => M["emailAccounts.ts"].logReceived.handler(ctx, {
    orgId: "organizations:o", userId: "users:owner", contactId: "contact-grace", from: "grace@hopper.io", to: "ada@acme.com", subject: "Re: Pricing",
    messageId, at: Date.now(), body: "secret reply", reply: "reply", class: "interested", ...over,
  });
  await log("m6");
  await log("m5");
  assert.deepEqual(keys(), ["email:msg:m1", "email:msg:m5", "email:received:m2", "email:received:m6", "gmail:m6"]);
  assert.doesNotMatch(JSON.stringify(db.rows("observations")), /secret/);
  assert.equal(scheduled.filter((f) => f === "internal.dealPlayKeeper.onReply").length, 2);
  // Intake's line has no text to read, so the reply path tells it that this was an out-of-office.
  assert.equal(await store([mail("m7", "in", { inReplyTo: "m1" })], { threadId: null }), 1);
  await log("m7", { reply: "auto_reply", class: undefined, returnOn: "2027-01-07" });
  const away = db.rows("observations").find((o) => (o.body as { key: string }).key === "email:msg:m7")!;
  assert.deepEqual(plain(loggedAway(away.body as never, Date.now(), null)), { returnOn: "2027-01-07" });
  assert.deepEqual(messageEntries([away as never], {}, "users:owner"), [], "an out-of-office is nothing they said");
  const m5 = db.rows("observations").find((o) => (o.body as { key: string }).key === "email:msg:m5")!;
  assert.equal((m5.body as { event: { class?: string } }).event.class, "interested", "the timeline says what Home does");
  // A lead someone has since said is none is no longer one.
  const lead = () => recordTimeline([], plain(db.rows("observations")), []).some((i) => i.kind === "hot_lead");
  const m6 = db.rows("observations").find((o) => (o.body as { key: string }).key === "email:received:m6")! as unknown as { _id: string; body: { event: object } };
  assert.equal(lead(), true);
  await db.patch(m6._id, { body: { ...m6.body, event: { ...m6.body.event, class: "not_now" } } });
  assert.equal(lead(), false);
});

test("a buyer's reply is told once to the inbox's owner, and waits on Home until they answer or mark it done", async () => {
  const db = memoryDb({
    users: members("owner", "mate").map((u) => ({ ...u, name: u._id, role: "admin" })),
    emailAccounts: [{ _id: "emailAccounts:g", orgId: "organizations:o", userId: "users:owner", unipileAccountId: "u-g", address: "ada@acme.com", status: "ok" }],
    // Conversation intake logged m1 before the reply path saw it.
    observations: [{ orgId: "organizations:o", subject: { object: "contact", contactId: "contact-grace" }, body: { type: "email", key: "email:msg:m1", event: { kind: "received" } } }],
  });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const receive = (messageId: string, extra: Record<string, unknown> = {}) => M["emailAccounts.ts"].logReceived.handler(ctx, {
    orgId: "organizations:o", userId: "users:owner", contactId: "contact-grace", from: "grace@hopper.io", to: "ada@acme.com",
    subject: "Re: Pricing", messageId, at: Date.now(), body: "secret reply", reply: "reply", ...extra,
  });
  const told = () => db.rows("notifications").map((n) => [n.userId, n.subject, n.badge, (n.reply as { messageId: string }).messageId]);
  const waiting = async (user: string) => plain(await signedIn["buyerReplies.ts"].waitingInFull.handler({ ...ctx, user: db.rows("users").find((u) => u._id === user) }, {})) as Array<{ ids: string[]; contactId: string; class: string | null }>;
  const done = (user: string, ids: string[]) => signedIn["buyerReplies.ts"].done.handler({ ...ctx, user: db.rows("users").find((u) => u._id === user) }, { ids });

  await receive("m1", { class: "interested" });
  await receive("m1", { class: "interested" });
  await receive("m2");
  // Redelivered after a merge gave the person another id.
  await receive("m2", { contactId: "contact-survivor" });
  assert.deepEqual(told(), [["users:owner", "A buyer replied", "Reply", "m1"], ["users:owner", "A buyer replied", "Reply", "m2"]]);
  // Not a buyer's reply: out of office, a bounce, a teammate, and mail that answers nothing from someone never written to.
  await receive("m3", { reply: "auto_reply" });
  await receive("m4", { reply: "bounce" });
  await receive("m5", { from: "mate@acme.com" });
  await receive("m6", { subject: "Our newsletter" });
  assert.equal(told().length, 2);
  assert.doesNotMatch(JSON.stringify(db.rows("notifications")), /secret|Grace|Hopper"/);

  // One entry for the person, the owner's alone to see and to finish.
  const [entry] = await waiting("users:owner");
  assert.deepEqual([entry.contactId, entry.class, entry.ids.length], ["contact-grace", null, 2]);
  // What a page watches names nobody: the owner may have lost sight of the person since.
  assert.deepEqual(plain(await signedIn["buyerReplies.ts"].waiting.handler({ ...ctx, user: db.rows("users")[0] }, {})), entry.ids);
  // The bell reads the names when it opens, from the people its viewer sees at that moment.
  const named = async (user: string, sees: string[]) => {
    const as = { ...ctx, user: db.rows("users").find((u) => u._id === user) };
    const rows: Record<string, unknown> = { "contact-grace": { id: "contact-grace", title: "Grace Hopper", accountId: "hopper", values: {} }, hopper: { id: "hopper", title: "Hopper", values: {} } };
    const records = { requireCaller: async () => ({ orgId: "organizations:o", access: accessOf({ userId: user, role: "admin" }) }), callerClient: () => ({
      listRegister: async (_org: string, _object: string, q: { filter: Array<{ value: string[] }> }) => ({ rows: q.filter[0].value.filter((id) => sees.includes(id)).map((id) => rows[id]) }),
    }) };
    const bell = loadConvex(["buyerReplies.ts"], { "lib.ts": (real) => ({ ...real, getCurrentUser: async (c: { user: unknown }) => c.user }), "records.ts": (real) => ({ ...real, ...records }) })["buyerReplies.ts"];
    return plain(await bell.named.handler({ runQuery: (_fn: unknown, args: unknown) => bell.toldOf.handler(as, args) }, { ids: entry.ids })) as Array<Record<string, unknown>>;
  };
  assert.deepEqual((await named("users:owner", ["contact-grace", "hopper"])).map((n) => [n.name, n.company]), [["Grace Hopper", "Hopper"], ["Grace Hopper", "Hopper"]]);
  assert.deepEqual([(await named("users:owner", ["contact-grace"]))[0].company, await named("users:owner", ["hopper"]), await named("users:mate", ["contact-grace", "hopper"])], [null, [], []]);
  assert.deepEqual([await waiting("users:mate"), await done("users:mate", entry.ids)], [[], 0]);
  assert.equal((await waiting("users:owner")).length, 1);
  assert.equal(await done("users:owner", entry.ids), 2);
  assert.deepEqual(await waiting("users:owner"), []);

  // An email from Canon answers what had arrived when it was sent, not a reply that lands while it goes out. After it,
  // a message that starts a new thread is a reply too.
  await receive("m7");
  const sendId = await db.insert("emailSends", { orgId: "organizations:o", userId: "users:owner", accountId: "emailAccounts:g", contactId: "contact-grace", to: "grace@hopper.io", subject: "Re: Pricing", state: "sending", at: Date.now() });
  await receive("m8", { subject: "One more thing", inReplyTo: "sent-1" });
  const late = db.rows("notifications").find((n) => (n.reply as { messageId: string }).messageId === "m8")!;
  await db.patch(late._id, { at: Date.now() + 1000 });
  await M["emailAccounts.ts"].finishSend.handler(ctx, { sendId, ok: true, body: "Tuesday?" });
  assert.deepEqual((await waiting("users:owner")).map((r) => r.ids), [[late._id]]);
  await receive("m9", { subject: "Our newsletter" });
  assert.equal((await waiting("users:owner"))[0].ids.length, 2);

  await M["observations.ts"].eraseContact.handler(ctx, { orgId: "organizations:o", contactId: "contact-grace" });
  assert.deepEqual(db.rows("notifications"), []);
});

test("an email sent from Gmail itself answers and waits once, whatever else tells Canon of it", async () => {
  const db = memoryDb({
    users: members("owner").map((u) => ({ ...u, name: u._id, role: "admin" })),
    emailAccounts: [{ _id: "emailAccounts:g", orgId: "organizations:o", userId: "users:owner", unipileAccountId: "u-g", address: "ada@acme.com", status: "ok", ingest: true }],
  });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const now = Date.now(), MIN = 60_000;
  const receive = (messageId: string, at: number) => M["emailAccounts.ts"].logReceived.handler(ctx, {
    orgId: "organizations:o", userId: "users:owner", contactId: "contact-grace", from: "grace@hopper.io", to: "ada@acme.com", subject: "Re: Pricing", messageId, at, reply: "reply",
  });
  const event = { event: "mail_sent", account_id: "u-g", email_id: "e1", message_id: "<s1@mail>", subject: "Re: Pricing", body: "secret answer", date: new Date(now - 5 * MIN).toISOString(), to_attendees: [{ identifier: "Grace@Hopper.io" }], cc_attendees: [], folders: ["SENT"], role: "sent", origin: "external" };
  const sent = async (change: Record<string, unknown> = {}, awaits = true, addressed = true) => {
    const mail = sentMailOf({ ...event, ...change });
    if (!mail) return;
    const { accountId: _a, inReplyTo, cc, ...rest } = mail;
    await M["emailAccounts.ts"].logSent.handler(ctx, { ...rest, to: [...rest.to, ...cc], ...(inReplyTo ? { inReplyTo } : {}), accountId: "emailAccounts:g", people: [{ contactId: "contact-grace", address: "grace@hopper.io", addressed }], awaits });
  };
  const waiting = () => db.rows("notifications").flatMap((n) => { const r = n.reply as { state: string; messageId: string }; return r.state === "waiting" ? [r.messageId] : []; });
  const keys = () => db.rows("observations").map((o) => (o.body as { key: string }).key).filter((k) => !k.startsWith("email:received:"));

  // Canon hears of r1 after the member answered it in Gmail; r2 came later and still waits.
  await receive("r1", now - 10 * MIN);
  await receive("r2", now - 2 * MIN);
  await sent();
  assert.deepEqual(waiting(), ["r2"]);
  await receive("r0", now - 8 * MIN);
  assert.deepEqual(waiting(), ["r2"]);
  // Conversation intake stores the same email, and the event comes twice, after the member was done with it.
  await M["conversations.ts"].storeEmail.handler(ctx, {
    accountId: "emailAccounts:g", threadId: null, subject: "Re: Pricing", counterpart: { email: "grace@hopper.io" }, participants: [], contacts: [{ email: "grace@hopper.io", contactId: "contact-grace" }], live: true,
    messages: [{ messageId: "s1@mail", direction: "out", at: now - 5 * MIN, from: "ada@acme.com", to: "grace@hopper.io", subject: "Re: Pricing", text: "secret answer", viaCanon: false }],
  });
  await db.patch(db.rows("unansweredEmails")[0]._id, { state: "done" });
  await sent();
  assert.deepEqual(keys(), ["email:msg:s1@mail"]);
  assert.equal(db.rows("unansweredEmails")[0].state, "done");
  assert.doesNotMatch(JSON.stringify(db.rows("observations")), /secret/);

  // Canon's own send raises the event too, before or after Canon has Unipile's id for it, and whatever Unipile calls its origin.
  await db.insert("emailSends", { orgId: "organizations:o", userId: "users:owner", accountId: "emailAccounts:g", contactId: "contact-grace", to: "grace@hopper.io", subject: "Next steps", state: "sending", at: now - 3000 });
  await sent({ message_id: "<c1@mail>", subject: "Next steps", date: new Date(now - 1000).toISOString() });
  await db.insert("emailSends", { orgId: "organizations:o", userId: "users:owner", accountId: "emailAccounts:g", contactId: "contact-grace", to: "old@hopper.io", subject: "Other", state: "sent", providerId: "p9", at: now - 3000 });
  await sent({ message_id: "<c2@mail>", subject: "Rewritten", provider_id: "p9", date: new Date(now - 1000).toISOString() });
  assert.deepEqual([keys(), waiting()], [["email:msg:s1@mail"], ["r2"]]);
  // A draft still in the mailbox is not sent; one Canon saved there and the member sent is, also as Unipile's own.
  await sent({ message_id: "<d1@mail>", role: "drafts", folders: ["DRAFT"] });
  await sent({ message_id: "<d1@mail>", subject: "Drafted", origin: "unipile", date: new Date(now - 1000).toISOString() });
  assert.deepEqual([keys(), waiting()], [["email:msg:s1@mail", "email:msg:d1@mail"], []]);
  assert.deepEqual(db.rows("unansweredEmails").map((r) => [r.key, r.state]), [["email:msg:d1@mail", "waiting"]]);

  // A send is one email. Once the mailbox has told of it, the member's next one in the thread is theirs, minutes later
  // or before Canon's own is heard of; intake keeps Canon's off the timeline too, whatever Unipile calls its origin.
  const before = keys().length;
  const send = (subject: string, at: number) => db.insert("emailSends", { orgId: "organizations:o", userId: "users:owner", accountId: "emailAccounts:g", contactId: "contact-grace", to: "grace@hopper.io", subject, state: "sent", at });
  const at = (ms: number) => ({ date: new Date(now + ms).toISOString() });
  await send("Terms", now - 50 * MIN);
  await M["conversations.ts"].storeEmail.handler(ctx, {
    accountId: "emailAccounts:g", threadId: null, subject: "Terms", counterpart: { email: "grace@hopper.io" }, participants: [], contacts: [{ email: "grace@hopper.io", contactId: "contact-grace" }], live: true,
    messages: [{ messageId: "t1@mail", direction: "out", at: now - 50 * MIN + 2000, from: "ada@acme.com", to: "grace@hopper.io", subject: "Terms", text: "from Canon", viaCanon: false }],
  });
  await sent({ message_id: "<t1@mail>", subject: "Terms", ...at(-50 * MIN + 2000) });
  assert.equal(keys().length, before);
  await sent({ message_id: "<t2@mail>", subject: "Terms", ...at(-45 * MIN) });
  assert.deepEqual(keys().slice(before), ["email:msg:t2@mail"]);
  await send("Re: Dates", now - 30 * MIN);
  await receive("r3", now - 28 * MIN);
  await sent({ message_id: "<t3@mail>", subject: "Re: Dates", in_reply_to: { message_id: "<r3>" }, ...at(-26 * MIN) });
  await sent({ message_id: "<t4@mail>", subject: "Re: Dates", ...at(-30 * MIN + 2000) });
  assert.deepEqual([keys().slice(before), waiting()], [["email:msg:t2@mail", "email:msg:t3@mail"], []]);

  // The member's second email in the thread, heard of before Canon's own, is theirs by its date.
  await send("Next", now - 40 * MIN);
  await sent({ message_id: "<n2@mail>", subject: "Next", ...at(-36 * MIN) });
  await sent({ message_id: "<n1@mail>", subject: "Next", ...at(-40 * MIN + 2000) });
  assert.deepEqual(keys().slice(before + 2), ["email:msg:n2@mail"]);

  // One Canon sent from a deal with someone in copy is Canon's to exactly those people.
  await db.insert("emailSends", { orgId: "organizations:o", userId: "users:owner", accountId: "emailAccounts:g", contactId: "contact-grace", to: "grace@hopper.io", cc: ["cfo@hopper.io"], subject: "Proposal", state: "sending", at: now - 21 * MIN });
  await sent({ message_id: "<p1@mail>", subject: "Proposal", cc_attendees: [{ identifier: "cfo@hopper.io" }], ...at(-21 * MIN + 2000) }, false);
  assert.ok(!keys().includes("email:msg:p1@mail"));

  // Any other email Canon sends is to one person, so an email to two is the member's own.
  await send("Plan", now - 20 * MIN);
  await sent({ message_id: "<t5@mail>", subject: "Plan", cc_attendees: [{ identifier: "cfo@hopper.io" }], ...at(-19 * MIN) }, false);
  assert.equal(keys().at(-1), "email:msg:t5@mail");

  // An email the person was only copied on answers nothing, whichever Canon hears of first.
  await sent({ message_id: "<cc@mail>", subject: "Intro", ...at(0) }, false, false);
  await receive("r4", now - 500);
  assert.deepEqual([keys().at(-1), waiting()], ["email:msg:cc@mail", ["r4"]]);
  // One sent to them does, also when intake logs it first and Canon hears of the reply last.
  await M["conversations.ts"].storeEmail.handler(ctx, {
    accountId: "emailAccounts:g", threadId: null, subject: "Re: Intro", counterpart: { email: "grace@hopper.io" }, participants: [], contacts: [{ email: "grace@hopper.io", contactId: "contact-grace" }], live: true,
    messages: [{ messageId: "i1@mail", direction: "out", at: Date.now(), from: "ada@acme.com", to: "grace@hopper.io", direct: ["grace@hopper.io"], subject: "Re: Intro", text: "secret answer", viaCanon: false }],
  });
  await receive("r5", now - 400);
  assert.deepEqual([keys().at(-1), waiting()], ["email:msg:i1@mail", ["r4"]]);
});

test("two teammates' inboxes keep their own copy of one email, and a live email logs every contact but the sender's", async () => {
  const db = memoryDb({
    users: members("ada", "bob"),
    emailAccounts: [
      { _id: "emailAccounts:ada", orgId: "organizations:o", userId: "users:ada", unipileAccountId: "u-a", address: "ada@acme.com", status: "ok", ingest: true },
      { _id: "emailAccounts:bob", orgId: "organizations:o", userId: "users:bob", unipileAccountId: "u-b", address: "bob@acme.com", status: "ok", ingest: true },
    ],
  });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const store = (accountId: string, live: boolean, from: string, contacts: Array<{ email: string; contactId: string }>) => M["conversations.ts"].storeEmail.handler(ctx, {
    accountId, threadId: null, subject: "Pricing", counterpart: { email: from }, participants: [], contacts, live,
    messages: [{ messageId: "m1", direction: "in", at: Date.now() - 1000, from, to: "ada@acme.com, bob@acme.com, grace@hopper.io", subject: "Pricing", text: "text of m1", viaCanon: false }],
  });
  const grace = { email: "grace@hopper.io", contactId: "contact-grace" };

  // From someone unmatched, live: the reply path logs no one, so the matched recipient gets the line from intake.
  assert.equal(await store("emailAccounts:ada", true, "stranger@hopper.io", [grace]), 1);
  assert.equal(await store("emailAccounts:bob", true, "stranger@hopper.io", [grace]), 1);
  assert.equal(await store("emailAccounts:bob", true, "stranger@hopper.io", [grace]), 0);
  assert.deepEqual(db.rows("observations").map((o) => (o.body as { key: string }).key), ["email:msg:m1"]);

  const own = (userId: string) => accessOf({ userId, role: "rep", rules: [{ object: "note", visibility: "own" as const }] });
  const read = async (userId: string) => plain(await readableTexts(ctx as never, own(userId), "organizations:o" as never, ["email:msg:m1"]));
  assert.deepEqual([await read("users:ada"), await read("users:bob")], [{ "email:msg:m1": { text: "text of m1" } }, { "email:msg:m1": { text: "text of m1" } }]);
  await M["conversations.ts"].eraseRead.handler(ctx, { accountRef: "emailAccounts:ada" });
  assert.deepEqual([await read("users:ada"), await read("users:bob")], [{ "email:msg:m1": { hidden: true, ownerUserId: "users:bob" } }, { "email:msg:m1": { text: "text of m1" } }]);
  // A drafted answer is written from the asker's own copy, never a teammate's.
  const drafts = (userId: string) => ownerThreadWith(ctx as never, "organizations:o" as never, userId as never, "m1", 10);
  assert.deepEqual([(await drafts("users:ada")).length, (await drafts("users:bob")).length], [0, 1]);
});

test("a mailbox whose owner left the workspace is not read by the webhook, the backfill, the daily pass or extraction", async () => {
  const db = memoryDb({
    users: [
      { _id: "users:ada", orgId: "organizations:o", email: "ada@acme.com", isActive: true },
      { _id: "users:gone", orgId: "organizations:o", email: "gone@acme.com", isActive: false },
    ],
    emailAccounts: ["ada", "gone"].map((id) => ({ _id: `emailAccounts:${id}`, orgId: "organizations:o", userId: `users:${id}`, unipileAccountId: `u-${id}`, address: `${id}@acme.com`, status: "ok", ingest: true, ingestSince: 1, ingestBackfilledAt: 2 })),
    conversations: [{ _id: "conversations:c", orgId: "organizations:o", ownerUserId: "users:gone", channel: "email", accountRef: "emailAccounts:gone", externalThreadId: "msg:m0", counterpart: {}, contactIds: [], extractDueAt: 1 }],
  });
  const scheduled: string[] = [];
  const ctx = { db, scheduler: { runAfter: async (_ms: number, fn: unknown, args: { accountId?: string; userId?: string }) => { scheduled.push(`${String(fn)} ${args.accountId ?? args.userId ?? ""}`); } } };
  const call = (fn: string, args: Record<string, unknown>) => M["conversations.ts"][fn].handler(ctx, args);
  assert.deepEqual(plain(await call("emailIntakeAccount", { unipileAccountId: "u-gone" })), null);
  assert.equal(await call("storeEmail", {
    accountId: "emailAccounts:gone", threadId: "t1", subject: "Pricing", counterpart: { email: "grace@hopper.io" }, participants: [], contacts: [], live: true,
    messages: [{ messageId: "m1", direction: "in", at: 1, from: "grace@hopper.io", to: "gone@acme.com", subject: "Pricing", text: "secret", viaCanon: false }],
  }), 0);
  assert.deepEqual(plain(await call("backfillState", { accountId: "emailAccounts:gone" })), { run: false });
  Object.assign(process.env, { UNIPILE_API_KEY: "k", UNIPILE_DSN: "api.test:1" });
  try {
    await call("reconcile", {});
  } finally {
    delete process.env.UNIPILE_API_KEY;
    delete process.env.UNIPILE_DSN;
  }
  assert.deepEqual(scheduled, ["internal.conversationActions.backfillEmail emailAccounts:ada", "internal.conversationExtract.resume users:ada"]);
  assert.deepEqual(plain(await M["conversationExtract.ts"].context.handler(ctx, { conversationId: "conversations:c" })), { skip: "owner is no longer a member" });
  assert.equal(db.rows("conversationMessages").length, 0);
});

test("erasing a person erases the conversations they were on, with their address", async () => {
  const db = memoryDb({
    users: [{ _id: "users:owner", orgId: "organizations:o", email: "ada@acme.com", isActive: true }],
    emailAccounts: [{ _id: "emailAccounts:g", orgId: "organizations:o", userId: "users:owner", unipileAccountId: "u-g", address: "ada@acme.com", status: "ok", ingest: true }],
  });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  await M["conversations.ts"].storeEmail.handler(ctx, {
    accountId: "emailAccounts:g", threadId: "t1", subject: "Pricing", counterpart: { email: "grace@hopper.io", name: "Grace", domain: "hopper.io" },
    participants: [{ email: "grace@hopper.io", name: "Grace" }], contacts: [{ email: "grace@hopper.io", contactId: "contact-grace" }], live: false,
    messages: [
      { messageId: "m1", direction: "out", at: 1, from: "ada@acme.com", to: "grace@hopper.io", subject: "Pricing", text: "sent through Canon", viaCanon: true },
      { messageId: "m2", direction: "in", at: 2, from: "grace@hopper.io", to: "ada@acme.com", subject: "Pricing", text: "Tuesday works", viaCanon: false },
    ],
  });
  assert.match(JSON.stringify(db.rows("conversations")), /grace@hopper\.io/);
  await M["observations.ts"].eraseContact.handler(ctx, { orgId: "organizations:o", contactId: "contact-grace" });
  assert.deepEqual(["conversations", "conversationMessages", "conversationContacts"].map((t) => db.rows(t).length), [0, 0, 0]);
  assert.doesNotMatch(JSON.stringify(["conversations", "conversationMessages", "conversationContacts", "observations"].map((t) => db.rows(t))), /grace@hopper\.io|Tuesday works|through Canon/);
});

test("an unlinked account's reads can still be deleted, and a long chat's backfill resumes inside it (issue #920)", async () => {
  const since = Date.now() - 90 * 86_400_000;
  const db = memoryDb({
    users: members("owner"),
    linkedinAccounts: [
      { _id: "linkedinAccounts:gone", orgId: "organizations:o", userId: "users:owner", status: "disconnected", profileName: "Ada", ingest: true },
      { _id: "linkedinAccounts:a", orgId: "organizations:o", userId: "users:owner", status: "ok", ingest: true, ingestSince: since },
    ],
    conversations: [{ _id: "conversations:c", orgId: "organizations:o", accountRef: "linkedinAccounts:gone", channel: "linkedin", externalThreadId: "chat", contactIds: [] }],
  });
  const scheduled: string[] = [];
  const ctx = { db, auth: { getUserIdentity: async () => null }, user: { _id: "users:owner", orgId: "organizations:o", role: "rep" }, scheduler: { runAfter: async (_ms: number, fn: unknown) => { scheduled.push(String(fn)); } } };
  const call = (fn: string, args: Record<string, unknown>) => signedIn["conversations.ts"][fn].handler(ctx, args);
  assert.deepEqual(plain(await call("unlinkedReads", { channel: "linkedin" })), [{ _id: "linkedinAccounts:gone", label: "Ada", on: true }]);
  await assert.rejects(call("setIntake", { accountId: "linkedinAccounts:gone", on: true, textVersion: "2026-12-24" }));
  await call("deleteRead", { accountId: "linkedinAccounts:gone" });
  assert.equal((await db.get("linkedinAccounts:gone"))?.ingest, false);
  assert.deepEqual(scheduled, ["internal.conversations.eraseRead"]);

  // A chat with more messages than a step reads keeps its place; the pass ends only after every chat is read.
  const advance = (args: Record<string, unknown>) => call("backfillAdvance", { accountId: "linkedinAccounts:a", since, ...args });
  const resume = { next: 2, chat: { id: "chat", providerId: "them", cursor: "msgs-p4" } };
  await advance({ cursor: "chats-p1", resume });
  let row = await db.get("linkedinAccounts:a");
  assert.deepEqual(plain([row?.ingestBackfillCursor, row?.ingestBackfillResume, row?.ingestBackfilledAt ?? null]), ["chats-p1", resume, null]);
  await advance({ cursor: "chats-p2" });
  await advance({ cursor: null });
  row = await db.get("linkedinAccounts:a");
  assert.deepEqual([row?.ingestBackfillCursor, row?.ingestBackfillResume, typeof row?.ingestBackfilledAt], [undefined, undefined, "number"]);

  const urls: string[] = [];
  const client = createUnipileClient({ apiKey: "k", dsn: "api.test:1", fetchImpl: (async (url: string) => {
    urls.push(url);
    return Response.json({ items: [{ id: "m1", sender_id: "them", text: "hi", timestamp: "2026-10-20T10:00:00Z" }], cursor: "msgs-p5" });
  }) as typeof fetch });
  const read = await client.chatMessages("chat", since, 1, "msgs-p4");
  assert.deepEqual([read.messages.length, read.cursor, urls[0].includes("cursor=msgs-p4")], [1, "msgs-p5", true]);
});

test("an inbox's 90-day read is a tray job its owner alone sees, also when it began before jobs existed", async () => {
  const since = Date.UTC(2026, 6, 27);
  const db = memoryDb({
    users: members("owner"),
    emailAccounts: [{ _id: "emailAccounts:a", orgId: "organizations:o", userId: "users:owner", status: "ok", address: "ada@acme.test", ingest: true, ingestSince: since }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => null }, user: { _id: "users:owner", orgId: "organizations:o", role: "rep" }, scheduler: { runAfter: async () => {} } };
  const call = (fn: string, args: Record<string, unknown>) => signedIn["conversations.ts"][fn].handler(ctx, args);
  const job = async () => (await db.rows("backgroundJobs"))[db.rows("backgroundJobs").length - 1];

  // Mid-backfill with no job: the next step makes one, counting what it read from then on.
  await call("backfillAdvance", { accountId: "emailAccounts:a", since, cursor: "p2", read: 97, reachedAt: Date.UTC(2026, 8, 22) });
  let j = await job();
  assert.deepEqual(plain([j.kind, j.userId, j.status, j.detail, j.href]), ["conversation_intake", "users:owner", "processing", "Read 97 more emails, back to Sep 22", "/dashboard/integrations/gmail"]);
  assert.deepEqual([jobShownTo(j, "users:owner"), jobShownTo(j, "users:mate"), isFillJob(j)], [true, false, false]);
  // The gap to the next step is not a stall.
  assert.equal(jobEntry(j, Date.now() + 11 * 60_000).status, "processing");

  await call("backfillAdvance", { accountId: "emailAccounts:a", since, cursor: null, read: 3 });
  j = await job();
  assert.deepEqual(plain([j.status, typeof (await db.get("emailAccounts:a"))?.ingestBackfilledAt]), ["completed", "number"]);
  // A later pass (the daily reconcile) makes no job.
  await call("backfillAdvance", { accountId: "emailAccounts:a", since, cursor: null, read: 1 });
  assert.equal(db.rows("backgroundJobs").length, 1);

  // Agreeing to a newer text while it reads starts no second read, also when agreed twice.
  for (let i = 0; i < 2; i++) await call("setIntake", { accountId: "emailAccounts:a", on: true, textVersion: EMAIL_INTAKE_TEXT_VERSION });
  const agreed = await db.get("emailAccounts:a");
  assert.deepEqual(plain([agreed?.ingestTextVersion, agreed?.ingestSince, typeof agreed?.ingestBackfilledAt, db.rows("backgroundJobs").length]), [EMAIL_INTAKE_TEXT_VERSION, since, "number", 1]);

  // Turning reading off and on starts a fresh job; turning it off closes it; a step that fails says why.
  await call("setIntake", { accountId: "emailAccounts:a", on: false });
  await call("setIntake", { accountId: "emailAccounts:a", on: true, textVersion: EMAIL_INTAKE_TEXT_VERSION });
  assert.deepEqual(plain([db.rows("backgroundJobs").length, (await job()).status]), [2, "processing"]);
  await call("backfillAdvance", { accountId: "emailAccounts:a", since: (await db.get("emailAccounts:a"))?.ingestSince, cursor: null, stop: true, error: "Reading this inbox stopped: Unipile said no." });
  assert.deepEqual(plain([(await job()).status, (await job()).error]), ["failed", "Reading this inbox stopped: Unipile said no."]);
  await call("setIntake", { accountId: "emailAccounts:a", on: false });
  assert.equal((await job()).status, "failed");
});

test("without ChatGPT a mailbox lists the people on both sides of it once, a press lends them Claude, and accepting one tells Home where they stand", async () => {
  const DAY = 86_400_000, now = Date.now();
  const thread = (id: string, email: string, extra: Record<string, unknown> = {}) => ({
    _id: `conversations:${id}`, orgId: "organizations:o", ownerUserId: "users:owner", channel: "email", accountRef: "emailAccounts:g", externalThreadId: `msg:${id}`,
    counterpart: { email, name: undefined, domain: email.endsWith("gmail.com") ? undefined : email.split("@")[1] }, participants: [{ email, ...(id === "dana" ? { name: "Dana Reyes" } : {}) }], contactIds: [], lastMessageAt: now - DAY, extractDueAt: now - 1, ...extra,
  });
  const mail = (id: string, conversation: string, direction: "in" | "out", daysAgo: number, them: string, subject = "Pilot", text = "Could you send the proposal?") => ({
    _id: `conversationMessages:${id}`, orgId: "organizations:o", conversationId: `conversations:${conversation}`, externalMessageId: id, direction, at: now - daysAgo * DAY, subject, text,
    from: direction === "in" ? them : "owner@acme.com", to: direction === "in" ? "owner@acme.com" : them,
  });
  const db = memoryDb({
    organizations: [{ _id: "organizations:o" }],
    users: members("owner", "mate").map((u) => ({ ...u, role: "rep", name: u._id })),
    emailAccounts: [{ _id: "emailAccounts:g", orgId: "organizations:o", userId: "users:owner", unipileAccountId: "u-g", address: "owner@acme.com", status: "ok", ingest: true, ingestBackfilledAt: now },
      { _id: "emailAccounts:off", orgId: "organizations:o", userId: "users:owner", unipileAccountId: "u-off", address: "old@acme.com", status: "ok", ingest: false }],
    conversations: [
      thread("dana", "dana@globex.example"), thread("lee", "lee@globex.example"), thread("sam", "sam@gmail.com"),
      // Wrote to them and never heard back; written to and only answered by a machine; a teammate; already in Canon; dismissed before; answered only from another inbox.
      thread("cold", "seller@pitch.example"), thread("away", "ana@initech.example"), thread("mate", "mate@acme.com"), thread("known", "kim@known.example"), thread("no", "max@no.example"),
      thread("split", "pat@split.example"), thread("split2", "pat@split.example", { accountRef: "emailAccounts:off", extractDueAt: undefined }), thread("dana2", "dana@globex.example", { accountRef: "emailAccounts:off", extractDueAt: undefined }),
    ],
    conversationMessages: [
      mail("d1", "dana", "out", 3, "dana@globex.example"), mail("d2", "dana", "in", 1, "dana@globex.example"),
      mail("l1", "lee", "in", 5, "lee@globex.example"), mail("l2", "lee", "out", 4, "lee@globex.example, mate@acme.com"),
      mail("s1", "sam", "in", 5, "sam@gmail.com"), mail("s2", "sam", "out", 4, "sam@gmail.com"),
      mail("c1", "cold", "in", 1, "seller@pitch.example"),
      mail("a1", "away", "out", 3, "ana@initech.example"), mail("a2", "away", "in", 2, "ana@initech.example", "Automatic reply: Pilot"),
      mail("m1", "mate", "in", 2, "mate@acme.com"), mail("m2", "mate", "out", 1, "mate@acme.com"),
      mail("k1", "known", "in", 2, "kim@known.example"), mail("k2", "known", "out", 1, "kim@known.example"),
      mail("n1", "no", "in", 2, "max@no.example"), mail("n2", "no", "out", 1, "max@no.example"),
      mail("p1", "split", "in", 2, "pat@split.example"), mail("p2", "split2", "out", 1, "pat@split.example"),
    ],
    callSuggestions: [["contact", "max@no.example"], ["account", "no.example"]].map(([kind, key]) => ({ _id: `callSuggestions:${kind}`, orgId: "organizations:o", userId: "users:mate", kind, key, status: "dismissed", values: {} })),
  });
  const L = loadConvex(["conversationPeople.ts", "conversationExtract.ts", "conversations.ts", "callSuggestions.ts", "emailAccounts.ts"], {
    "lib.ts": (real) => ({ ...real, requireUser: async () => db.rows("users")[0], getCurrentUser: async () => db.rows("users")[0], currentMemberInOrg: async () => db.rows("users")[0], agentClientOf: async () => null }),
    "records.ts": (real) => ({ ...real, clientFor: () => ({}) }),
    "associations.ts": (real) => ({ ...real, knownTo: async () => ({ emails: new Set(["kim@known.example"]), domains: new Set(["known.example"]) }) }),
  }, { process: { env: { TOKEN_ENCRYPTION_KEY: "test-encryption-key" } } });
  const queue: Array<[string, unknown]> = [];
  const run = (fn: unknown, args: unknown): Promise<unknown> => { const [, file, name] = String(fn).split("."); return L[`${file}.ts`][name].handler(ctx, args); };
  const ctx = { db, runQuery: run, runMutation: run, scheduler: { runAfter: async (_ms: number, fn: unknown, args: unknown) => void queue.push([String(fn), args]) } };
  /** Run what was scheduled in these modules, until nothing more is. */
  const settle = async () => { while (queue.length) { const [fn, args] = queue.shift()!; if (/conversationPeople|startDue|resume|matchPerson/.test(fn)) await run(fn, args); } };
  const pending = () => db.rows("callSuggestions").filter((s) => s.status === "pending");
  const said = () => plain(pending().map((s) => [s.key, (s.values as { name: string }).name, (s.spoke as { by: string }).by]));
  const skipped = (id: string) => db.rows("conversations").find((c) => c._id === `conversations:${id}`)!.extractSkipped;

  await run("internal.conversationExtract.startDue", {});
  await settle();
  assert.deepEqual(said(), [
    ["globex.example", "Globex", "them"], ["dana@globex.example", "Dana Reyes", "them"], ["lee@globex.example", "lee@globex.example", "you"], ["sam@gmail.com", "sam@gmail.com", "you"],
  ]);
  assert.ok(pending().every((s) => !(s.values as { title?: string }).title && s.kind !== "deal"));
  assert.deepEqual(["cold", "split", "away", "mate", "dana"].map(skipped), ["only one side wrote", "only one side wrote", "only one side wrote", "only one side wrote", "its people are listed"]);

  // A press takes threads one by one; one it couldn't read is given back, and no timer takes it up on that plan.
  const first = await run("internal.conversationExtract.claimNext", {}) as { conversationId: string; lease: number; was: string };
  assert.equal((await run("api.conversationExtract.findings", {}) as { pressable: number }).pressable, 4);
  await run("internal.conversationExtract.giveBack", { ...first, failed: false });
  assert.equal((await run("api.conversationExtract.findings", {}) as { pressable: number }).pressable, 5);
  assert.equal(await run("internal.conversationExtract.startDue", {}), 0);

  // What a plan reads there later adds to the person waiting: no second suggestion, and none for who was turned down.
  await run("internal.callSuggestions.record", { orgId: "organizations:o", userId: "users:owner", conversationId: "conversations:lee", fromInbox: true, reason: "suggested", suggestions: [
    { kind: "contact", key: "lee@globex.example", values: { name: "Lee Wong", email: "lee@globex.example", title: "CFO" }, evidence: "I run finance here" }, { kind: "contact", key: "max@no.example", values: { name: "Max" } },
  ] });
  assert.deepEqual(pending().filter((s) => s.kind === "contact").map((s) => (s.values as { name: string }).name), ["Dana Reyes", "Lee Wong", "sam@gmail.com"]);

  // Accepted: the thread is theirs, a reply waits for its answer without a notice, and an unanswered email waits for theirs.
  const accept = async (key: string, contactId: string) => {
    const s = pending().find((x) => x.key === key)!;
    await run("internal.callSuggestions.finish", { orgId: "organizations:o", userId: "users:owner", created: [{ id: s._id, recordId: contactId }] });
    await settle();
  };
  await accept("dana@globex.example", "contact-dana");
  await accept("lee@globex.example", "contact-lee");
  assert.deepEqual(plain(db.rows("conversations").filter((c) => (c.contactIds as string[]).length).map((c) => c.contactIds)), [["contact-dana"], ["contact-lee"]]);
  assert.deepEqual(db.rows("notifications").map((n) => [(n.reply as { contactId: string }).contactId, (n.reply as { messageId: string }).messageId, typeof n.readAt]), [["contact-dana", "d2", "number"]]);
  assert.deepEqual(db.rows("unansweredEmails").map((e) => [e.contactId, e.state]), [["contact-lee", "waiting"]]);

  // ChatGPT connected afterwards takes over what was only listed; Claude has nothing left to press for.
  await db.insert("chatgptAuth", { userId: "users:owner", status: "connected", connectedAt: now });
  assert.ok(await run("internal.conversationExtract.resume", { userId: "users:owner" }) as number >= 5);
  assert.equal(await run("internal.conversationExtract.claimNext", {}), null);
});

test("a cadence's message echoed back by intake shows once on the timeline", () => {
  const e = { _id: "linkedinEnrollments:e", cadenceId: "linkedinCadences:c", contactId: "contact-grace" } as never;
  const sent = linkedinEventOf({ event: "sent", id: "linkedinEnrollments:e" as never, messageId: "lm1" }, e, [], { enrollmentId: "linkedinEnrollments:e" as never, cadenceId: "linkedinCadences:c" as never, step: 1, text: "Hi Grace" });
  assert.equal(sent?.event.kind === "message_sent" && sent.event.messageId, "lm1");
  const log = [
    { seq: 1, observedAt: 1, body: { type: "linkedin" as const, ...sent! } },
    { seq: 2, observedAt: 2, occurredAt: 2, body: { type: "linkedin" as const, key: "linkedin:msg:lm1", event: { kind: "message" as const, direction: "out" as const } } },
    { seq: 3, observedAt: 3, occurredAt: 3, body: { type: "linkedin" as const, key: "linkedin:msg:lm2", event: { kind: "message" as const, direction: "out" as const } } },
  ];
  assert.deepEqual(recordTimeline([], log, []).map((i) => (i.kind === "linkedin" ? i.key : i.kind)), ["linkedin:msg:lm2", sent!.key]);
  // So does one the member said they sent themselves, and only the nearest of theirs.
  const own = [
    { seq: 1, observedAt: 600_000, body: { type: "linkedin" as const, key: "linkedin:own:600000", event: { kind: "sent" as const, userId: "users:u" as never, body: "Hi" } } },
    ...["users:u", "users:u", "users:mate"].map((userId, i) => ({ seq: 2 + i, observedAt: 9e6, occurredAt: [540_000, 60_000, 599_000][i], body: { type: "linkedin" as const, key: `linkedin:msg:${i}`, event: { kind: "message" as const, direction: "out" as const, userId: userId as never } } })),
  ];
  assert.deepEqual(recordTimeline([], own, []).map((i) => (i.kind === "linkedin" ? i.key : i.kind)), ["linkedin:own:600000", "linkedin:msg:2", "linkedin:msg:1"]);
  // "They answered" is hidden once that member's account has read the answer, not by one from before they wrote.
  const reply = (at: number, userId = "users:u") => ({ seq: 5, observedAt: 9e6, occurredAt: at, body: { type: "linkedin" as const, key: "linkedin:msg:in", event: { kind: "message" as const, direction: "in" as const, userId: userId as never } } });
  const answered = { seq: 6, observedAt: 800_000, body: { type: "linkedin" as const, key: "linkedin:answered", event: { kind: "answered" as const, userId: "users:u" as never } } };
  const shown = (line: ReturnType<typeof reply>) => recordTimeline([], [own[0]!, line, answered], []).some((i) => i.kind === "linkedin" && i.key === "linkedin:answered");
  assert.deepEqual([shown(reply(700_000)), shown(reply(500_000)), shown(reply(700_000, "users:mate"))], [false, true, true]);
});

test("conversationMessages is read only where the permission check lives", () => {
  const root = join(import.meta.dirname, "../convex");
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return f === "_generated" ? [] : statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
  const readers = files(root).filter((f) => readFileSync(f, "utf8").includes("\"conversationMessages\"")).map((f) => relative(root, f)).sort();
  // conversations.ts writes and erases messages but never returns their text, devSeed.ts writes local fixtures;
  // moduleMe.ts counts the caller's own messages for Pull and never returns their text; store.ts is the one read that does.
  assert.deepEqual(readers, ["conversations.ts", "devSeed.ts", "lib/conversations/store.ts", "moduleMe.ts"]);
});
