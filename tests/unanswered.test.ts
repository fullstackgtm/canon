import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type Access } from "../convex/lib/access.ts";
import { answeredFor } from "../convex/lib/email/colleagues.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import type { ContactRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const DAY = 86_400_000;
const as = (real: Record<string, unknown>) => ({ ...real, requireUser: async (ctx: { user: unknown }) => ctx.user, getCurrentUser: async (ctx: { user: unknown }) => ctx.user });
const M = loadConvex(["unanswered.ts", "lib/unanswered.ts", "emailAccounts.ts", "observations.ts", "failedEmails.ts", "buyerEvents.ts", "suppressions.ts", "buyerReplies.ts", "colleagues.ts"], { "lib.ts": as }, { Date });
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

/** One member who emailed four days ago, a teammate, and what Home would bring up for each. */
async function workspace() {
  const orgId = "organizations:o";
  const user = (name: string) => ({ _id: `users:${name}`, orgId, email: `${name}@acme.example`, name, role: "admin", isActive: true });
  const db = memoryDb({ organizations: [{ _id: orgId }], moduleWakes: [{ _id: "moduleWakes:m", orgId, moduleId: "m", packageId: "p", plan: { version: 1, feeds: { buyers: { feed: "buyers.events" } } } }], users: [user("ada"), user("bob")], emailAccounts: [{ _id: "emailAccounts:a", orgId, userId: "users:ada", unipileAccountId: "local-a", address: "ada@acme.example", status: "ok" }] });
  // What buyers did is written in a mutation of its own.
  const barredAt: unknown[] = [];
  const runAfter = async (_ms: number, _ref: unknown, args: Record<string, unknown>) => { if (args.address) barredAt.push(args.at); if (args.events) await M["buyerEvents.ts"].tell.handler(ctx(), args); };
  const ctx = (name = "ada"): any => ({ db, user: db.rows("users").find((u) => u.name === name), auth: { getUserIdentity: async () => null }, scheduler: { runAfter } });
  const send = async (contactId: string, daysAgo = 4) => {
    const at = Date.now() - daysAgo * DAY;
    const sendId = await db.insert("emailSends", { orgId, userId: "users:ada", accountId: "emailAccounts:a", contactId, to: `${contactId}@buyer.example`, subject: "Pricing", state: "sending", at });
    await M["emailAccounts.ts"].finishSend.handler(ctx(), { sendId, ok: true, body: "Hello", providerId: "p1" });
    // Logged when it went out, not when this test runs.
    await db.patch(db.rows("observations").at(-1)!._id, { observedAt: at });
    return sendId;
  };
  const receive = (contactId: string, messageId: string, extra: Record<string, unknown> = {}) => M["emailAccounts.ts"].logReceived.handler(ctx(), {
    orgId, userId: "users:ada", contactId, from: `${contactId}@buyer.example`, to: "ada@acme.example", subject: "Re: Pricing", messageId, at: Date.now() - DAY, reply: "reply", ...extra,
  });
  const listed = async (name = "ada") => (plain(await M["unanswered.ts"].unanswered.handler(ctx(name), { now: Date.now() })) as Array<{ id: string; contactId: string; sentAt: number; failed: boolean; returned: boolean }>);
  const who = async (name?: string) => (await listed(name)).map((r) => r.contactId).sort();
  /** Who a module that asks was told has a dead address. */
  const toldDead = () => db.rows("feedItems").map((r) => r.data as { kind: string; person: string }).filter((d) => d.kind === "bounce").map((d) => d.person);
  return { db, orgId, ctx, send, receive, listed, who, toldDead, barredAt };
}

test("Home brings up only the member's own emails that nobody answered, and nobody who asked not to be written to", async () => {
  const w = await workspace();
  for (const c of ["silent", "answered", "bounced", "away", "back", "later", "intake", "enrolled", "colleague", "inbox"]) await w.send(c);
  await w.send("recent", 2);
  await w.receive("answered", "m1", { class: "interested" });
  await w.receive("bounced", "m2", { reply: "bounce", hardBounce: true });
  // An auto-reply is not an answer, but nobody is chased before the day they are back.
  await w.receive("away", "m3", { reply: "auto_reply", returnOn: "2999-01-01" });
  await w.receive("back", "m4", { reply: "auto_reply", returnOn: "2001-01-01" });
  await w.db.insert("sequenceEnrollments", { orgId: w.orgId, contactId: "enrolled", state: "active" });
  // A teammate's own email counts, even with the same subject minutes later.
  await w.db.insert("observations", { orgId: w.orgId, subject: { object: "contact", contactId: "colleague" }, observedAt: Date.now() - 4 * DAY + 600_000, body: { type: "email", key: "email:bob", event: { kind: "sent", userId: "users:bob", from: "", to: "", subject: "Pricing", body: "" } } });
  // Conversation intake reads the member's own copy, which is the same email, and a colleague's follow-up, which is not.
  for (const [contactId, userId] of [["silent", "users:ada"], ["inbox", "users:bob"]])
    await w.db.insert("observations", { orgId: w.orgId, subject: { object: "contact", contactId }, observedAt: Date.now(), occurredAt: Date.now() - 4 * DAY + 600_000, body: { type: "email", key: `email:msg:${userId}`, event: { kind: "message", direction: "out", userId, from: "", to: "", subject: "Pricing" } } });
  // One sent from the mailbox itself, which Canon has no text of.
  await w.db.insert("observations", { orgId: w.orgId, subject: { object: "contact", contactId: "gmail" }, observedAt: Date.now() - 4 * DAY, body: { type: "email", key: "email:msg:g1", event: { kind: "message", direction: "out", userId: "users:ada", from: "ada@acme.example", to: "gmail@buyer.example", subject: "Hello" } } });
  await w.db.insert("unansweredEmails", { orgId: w.orgId, userId: "users:ada", contactId: "gmail", key: "email:msg:g1", at: Date.now() - 4 * DAY, showAt: Date.now() - DAY, state: "waiting" });
  // Both said not now before the last email to them; conversation intake logged one of them first, without its class.
  await w.receive("later", "m5", { class: "not_now", at: Date.now() - 6 * DAY });
  await w.db.insert("observations", { orgId: w.orgId, subject: { object: "contact", contactId: "intake" }, observedAt: 1, occurredAt: Date.now() - 6 * DAY, body: { type: "email", key: "email:msg:m6", event: { kind: "message", direction: "in", userId: "users:ada", from: "", to: "", subject: "" } } });
  await w.receive("intake", "m6", { class: "not_now", at: Date.now() - 6 * DAY });

  assert.deepEqual(await w.who(), ["back", "bounced", "gmail", "silent"]);
  // Turned away, but nothing marked its address as dead, so nobody is told that it is.
  assert.deepEqual((await w.listed()).filter((r) => r.failed || r.returned).map((r) => [r.contactId, r.failed]), [["bounced", false]]);
  assert.deepEqual(await w.who("bob"), []);
  // A late notice about an address they had before says nothing about this email.
  await w.receive("recent", "m0", { reply: "bounce", hardBounce: true, bounceStatus: "5.1.1", bounced: "old@buyer.example" });
  assert.ok(!(await w.who()).includes("recent"));
  await w.receive("silent", "m8", { reply: "bounce", hardBounce: true, bounceStatus: "5.1.1", bounced: "old@buyer.example" });
  assert.equal((await w.listed()).find((r) => r.contactId === "silent")!.returned, false);
  assert.deepEqual(w.toldDead(), ["bounced"], "nor does it end their follow-ups");
  // An email that comes back is said at once, not after the wait, also when its mail server dates the notice a moment before the email.
  const failed = () => w.receive("recent", "m7", { reply: "bounce", hardBounce: true, at: Date.now() - 2 * DAY - 900 });
  await failed();
  const recent = (await w.listed()).find((r) => r.contactId === "recent")!;
  assert.equal(recent.returned, true);
  // The same notice delivered twice does not undo putting them off.
  await M["unanswered.ts"].putOff.handler(w.ctx(), { id: recent.id });
  await failed();
  assert.ok(!(await w.who()).includes("recent"));
});

test("a dead address is marked for the workspace only on a notice about an email its owner sent there, and a person can take the mark off", async () => {
  const w = await workspace();
  await w.send("gone");
  const F = M["failedEmails.ts"];
  const address = "gone@buyer.example";
  const notice = (to: string, at = Date.now() - DAY, orgId = w.orgId) => F.fromNotice.handler(w.ctx(), { orgId, userId: "users:ada", accountId: "emailAccounts:a", address: to, status: "5.1.1", at, contactIds: ["gone"] });
  const failed = (orgId = w.orgId) => F.failed.handler(w.ctx(), { orgId, email: "Gone@Buyer.example" });
  // Anyone can write a notice, so one about an address nobody here had written to by then is no proof.
  const at = Date.now() - DAY;
  assert.deepEqual([await notice("ceo@buyer.example"), await notice(address, Date.now() - 6 * DAY), await notice(address, at)], [false, false, true]);
  assert.deepEqual(w.barredAt, [at], "modules hear of it as of the notice, not of when Canon read it");
  assert.deepEqual([await failed(), await failed("organizations:other")], [true, false]);
  // The mark is the address's, never the person's: a rule with a contactId bars them at every address.
  assert.deepEqual(w.db.rows("suppressions").map((r) => [r.kind, r.value, r.source, r.contactId]), [["email", address, "bounce", undefined]]);
  await F.clear.handler(w.ctx(), { orgId: w.orgId, userId: "users:ada", address });
  // An old notice delivered again changes nothing.
  assert.deepEqual([await notice(address), await failed()], [false, false]);

  // One from their own mail program: only the person whose email it is can say that it came back.
  await w.send("told");
  const id = (await w.listed()).find((r) => r.contactId === "told")!.id;
  const sentAt = (await w.listed()).find((r) => r.contactId === "told")!.sentAt;
  await assert.rejects(F.reportBack.handler(w.ctx("bob"), { id, sentAt }));
  // The row moves on to the next email to them, so an open page can't mark that one.
  await assert.rejects(F.reportBack.handler(w.ctx(), { id, sentAt: sentAt - 1 }), /written to them again/);
  await F.reportBack.handler(w.ctx(), { id, sentAt });
  assert.equal((await w.listed()).find((r) => r.contactId === "told")!.failed, true);
  assert.deepEqual(w.toldDead(), ["told"]);
  // It works after all, so the row no longer asks for another address.
  await F.clear.handler(w.ctx(), { orgId: w.orgId, userId: "users:ada", address: "told@buyer.example" });
  assert.equal((await w.listed()).find((r) => r.contactId === "told")!.failed, false);
});

test("putting someone off or being done holds, is the member's alone, and lasts until they email that person again", async () => {
  const w = await workspace();
  await w.send("silent");
  await w.send("later");
  const id = async (contactId: string) => (await w.listed()).find((r) => r.contactId === contactId)!.id;
  const [silent, later] = [await id("silent"), await id("later")];
  await assert.rejects(M["unanswered.ts"].done.handler(w.ctx("bob"), { id: silent }));
  await M["unanswered.ts"].done.handler(w.ctx(), { id: silent });
  // An open page is told when each comes due: a live query does not run again because time passed.
  await w.send("fresh", 1);
  const waiting = plain(await M["unanswered.ts"].waiting.handler(w.ctx(), {})) as Array<{ showAt: number }>;
  assert.ok(waiting.length === 2 && waiting.some((r) => r.showAt > Date.now()));
  await M["unanswered.ts"].putOff.handler(w.ctx(), { id: later });
  assert.deepEqual(await w.who(), []);
  await w.send("silent", 3.5);
  assert.deepEqual(await w.who(), ["silent"]);
  assert.equal(w.db.rows("unansweredEmails").length, 3);
  await M["observations.ts"].eraseContact.handler(w.ctx(), { orgId: w.orgId, contactId: "silent" });
  assert.deepEqual(w.db.rows("unansweredEmails").map((r) => r.contactId), ["later", "fresh"]);
});

test("a LinkedIn message the member sent themselves waits like an email, and is one message when their linked account reads it too", async () => {
  const w = await workspace();
  const linkedin = async (contactId: string, daysAgo = 4) => {
    await M["unanswered.ts"].saveSentByHand.handler(w.ctx(), { contactId, body: "Hi, is routing still by hand?" });
    // Sent then, not when this test runs.
    const at = Date.now() - daysAgo * DAY, line = w.db.rows("observations").at(-1)!, row = w.db.rows("unansweredEmails").find((r) => r.contactId === contactId)!;
    await w.db.patch(line._id, { observedAt: at, body: { ...(line.body as object), key: `linkedin:own:${contactId}` } });
    await w.db.patch(row._id, { key: `linkedin:own:${contactId}`, at, showAt: at + 3 * DAY });
    return at;
  };
  const read = (contactId: string, at: number, direction: "in" | "out", userId = "users:ada") => w.db.insert("observations", {
    orgId: w.orgId, subject: { object: "contact", contactId }, observedAt: Date.now(), occurredAt: at, body: { type: "linkedin", key: `linkedin:msg:${contactId}:${at}`, event: { kind: "message", direction, userId } } });
  await linkedin("silent");
  await linkedin("recent", 1);
  // Read from the linked account a minute after they said so: the same message. An hour later is another one, and so is a teammate's.
  await read("copied", await linkedin("copied") + 60_000, "out");
  const twice = await linkedin("twice");
  await read("twice", twice + 60_000, "out");
  await read("twice", twice + 120_000, "out");
  await read("colleague", await linkedin("colleague") + 60_000, "out", "users:bob");
  await read("replied", await linkedin("replied") + DAY, "in");
  await linkedin("not-now");
  await w.receive("not-now", "m1", { class: "not_now", at: Date.now() - 6 * DAY });
  // Their address failing says nothing about a LinkedIn message.
  await linkedin("bounced");
  await w.receive("bounced", "m2", { reply: "bounce", hardBounce: true });
  assert.deepEqual(await w.who(), ["bounced", "copied", "silent"]);
  assert.ok((await w.listed()).every((r) => !r.failed && (r as { channel?: string }).channel === "linkedin"));

  // They say it was answered: on the timeline once, off Home, and not anyone else's to say.
  const { id, sentAt } = (await w.listed()).find((r) => r.contactId === "silent")! as unknown as { id: string; sentAt: number };
  const answered = (name?: string, at = sentAt) => M["unanswered.ts"].saveAnswered.handler(w.ctx(name), { id, sentAt: at });
  await assert.rejects(answered("bob"));
  await answered();
  await answered();
  assert.equal(w.db.rows("observations").filter((o) => (o.body as { event?: { kind?: string } }).event?.kind === "answered").length, 1);
  assert.deepEqual(await w.who(), ["bounced", "copied"]);
  // Writing to them again waits again.
  await linkedin("silent", 0);
  // The first answer, tried again now, is not one to the new message.
  await assert.rejects(answered(), /again since/);
  assert.equal(w.db.rows("unansweredEmails").find((r) => r.contactId === "silent")!.state, "waiting");
  await w.send("email");
  const email = (await w.listed()).find((r) => r.contactId === "email")! as unknown as { id: string; sentAt: number };
  await assert.rejects(M["unanswered.ts"].saveAnswered.handler(w.ctx(), { id: email.id, sentAt: email.sentAt }), /was an email/);
  // Pressed twice: one message.
  const own = () => w.db.rows("observations").filter((o) => (o.subject as { contactId: string }).contactId === "pressed").length;
  for (const body of ["Hi", "Hi", "Hello again"]) await M["unanswered.ts"].saveSentByHand.handler(w.ctx(), { contactId: "pressed", body });
  assert.equal(own(), 2);
  // The deal play's step this message did is behind them; one still to come keeps Home quiet.
  const step = (contactId: string, createdAt: number) => w.db.insert("dealPlaySteps", { orgId: w.orgId, contactId, channel: "linkedin", state: "planned", createdAt });
  await step("copied", Date.now() - 9 * DAY);
  await step("bounced", Date.now());
  assert.deepEqual((await w.who()).filter((c) => c !== "email"), ["copied"]);
});

test("a text the member sent from their own phone waits for an answer, which goes on the timeline in the buyer's words", async () => {
  const w = await workspace();
  const lines = (contactId: string) => w.db.rows("observations").filter((o) => (o.subject as { contactId: string }).contactId === contactId).map((o) => (o.body as { event: { kind: string; app: string; body: string } }).event).map((e) => [e.kind, e.app, e.body]);
  const text = async (contactId: string, app = "sms") => {
    await M["unanswered.ts"].saveSentByHand.handler(w.ctx(), { contactId, body: "Hi, is routing still by hand?", app });
    const row = w.db.rows("unansweredEmails").find((r) => r.contactId === contactId)!, line = w.db.rows("observations").at(-1)!;
    // Sent then, not when this test runs.
    const at = Date.now() - 4 * DAY, key = `text:own:${contactId}`;
    await w.db.patch(line._id, { observedAt: at, body: { ...(line.body as object), key } });
    await w.db.patch(row._id, { key, at, showAt: at + 3 * DAY });
  };
  for (const c of ["silent", "said", "first"]) await text(c, c === "said" ? "whatsapp" : "sms");
  await w.receive("silent", "m1", { reply: "bounce", hardBounce: true });
  const rows = await w.listed() as unknown as Array<{ id: string; contactId: string; sentAt: number; channel: string; app: string; failed: boolean }>;
  assert.deepEqual(rows.map((r) => [r.contactId, r.channel, r.app, r.failed]).sort(), [["first", "text", "sms", false], ["said", "text", "whatsapp", false], ["silent", "text", "sms", false]]);
  // Told twice: one answer, in the app the question went out in.
  const said = rows.find((r) => r.contactId === "said")!;
  for (let i = 0; i < 2; i++) await M["unanswered.ts"].saveAnswered.handler(w.ctx(), { id: said.id, sentAt: said.sentAt, body: "Yes, call me Tuesday" });
  assert.deepEqual(lines("said").slice(1), [["received", "whatsapp", "Yes, call me Tuesday"]]);
  // Written down as it came, from their page: nothing is left to ask.
  for (let i = 0; i < 2; i++) await M["unanswered.ts"].saveReceived.handler(w.ctx(), { contactId: "first", app: "sms", body: "Who is this?" });
  assert.deepEqual(lines("first").slice(1), [["received", "sms", "Who is this?"]]);
  assert.deepEqual(await w.who(), ["silent"]);
});

test("follow-ups that ended unanswered bring back someone who answered an older email, not someone whose answer is read late", async () => {
  const w = await workspace();
  const { handBack } = M["lib/unanswered.ts"] as unknown as { handBack: (...args: unknown[]) => Promise<void> };
  const started = Date.now() - 20 * DAY;
  for (const c of ["before", "late"]) await w.send(c, 60);
  await w.receive("before", "m1", { at: Date.now() - 59 * DAY });
  // Their last nudge went out after an answer Canon has yet to read.
  await w.send("nudged", 8);
  for (const c of ["before", "late", "nudged", "unseen"]) {
    await handBack(w.ctx(), w.orgId, "users:ada", c, started);
    await w.db.patch(w.db.rows("unansweredEmails").find((r) => r.contactId === c)!._id, { showAt: Date.now() - DAY });
  }
  assert.deepEqual(await w.who(), ["before", "late", "nudged", "unseen"]);
  for (const c of ["late", "nudged"]) await w.receive(c, `m2-${c}`, { at: Date.now() - 10 * DAY });
  assert.deepEqual(await w.who(), ["before", "unseen"]);
  // The last email, sent from their own mailbox, is read after the follow-ups ended, and then an answer to an earlier one.
  const { awaitAnswer } = M["lib/unanswered.ts"] as unknown as { awaitAnswer: (...args: unknown[]) => Promise<void> };
  await awaitAnswer(w.ctx(), { orgId: w.orgId, userId: "users:ada", contactId: "unseen", key: "email:msg:last", at: Date.now() - 5 * DAY });
  const row = w.db.rows("unansweredEmails").find((r) => r.contactId === "unseen")!;
  assert.deepEqual([row.key, row.startedAt, typeof row.endedAt], ["email:msg:last", started, "number"]);
  // An out-of-office a CRM logged says so in its own words, not in the subject it answers or the email it quotes.
  const logged = (contactId: string, body: string) => w.db.insert("observations", { orgId: w.orgId, subject: { object: "contact", contactId }, observedAt: Date.now() - DAY, body: { type: "email", key: `crm:${contactId}`, event: { kind: "logged", provider: "hubspot", direction: "inbound", from: "", to: "", subject: "Re: Out of office cover", body } } });
  await w.send("ooo");
  await w.send("spoke");
  await logged("ooo", "I'm away until 2999-01-08.");
  await logged("spoke", "Sure.\n\nOn Mon, Nov 2 Ada wrote:\n> I'm away until 2999-01-08.");
  assert.deepEqual((await w.listed()).filter((r) => ["ooo", "spoke"].includes(r.contactId)).length, 0);
  const said = async (id: string) => (await M["lib/unanswered.ts"] as any).sentEmail(w.ctx(), w.db.rows("unansweredEmails").find((r) => r.contactId === id)!);
  assert.deepEqual([(await said("ooo")).silence.answered, (await said("spoke")).silence.answered], [false, true]);
});

test("an email whose mailbox Canon could not read since is not called silent", async () => {
  const w = await workspace();
  await w.send("silent");
  const stop = { orgId: w.orgId, userId: "users:ada", kind: "mailbox", ref: "emailAccounts:a", address: "ada@acme.example", since: Date.now() - DAY, openedAt: Date.now() - DAY };
  const id = await w.db.insert("connectionStops", stop);
  const unread = async () => (await w.listed() as unknown as Array<{ unread: { address: string; until: number | null } | null }>)[0].unread;
  assert.deepEqual([(await unread())?.address, (await unread())?.until], ["ada@acme.example", null]);
  // It works again: the days it missed count until they are read, and only for an email sent before they ended.
  await w.db.patch(id, { endedAt: Date.now(), missed: { from: stop.since, to: Date.now() - 1 } });
  assert.equal(typeof (await unread())?.until, "number");
  await w.db.patch(id, { missed: { from: Date.now() - 9 * DAY, to: Date.now() - 8 * DAY } });
  assert.equal(await unread(), null);
  // Days given up on count too, seen or not.
  await w.db.patch(id, { missed: undefined, lost: [{ from: stop.since, to: Date.now() - 1, seen: true }] });
  assert.equal(typeof (await unread())?.until, "number");
  // Another mailbox of theirs holds no answer to it.
  await w.db.patch(id, { endedAt: undefined, missed: undefined, lost: undefined, ref: "emailAccounts:other" });
  assert.equal(await unread(), null);
});

test("a second email joins a thread only from the same mailbox, to the same address, under its subject", async () => {
  const w = await workspace();
  const after = await w.send("silent");
  const next = { userId: "users:ada", orgId: w.orgId, accountId: "emailAccounts:a", to: "silent@buyer.example", subject: "Re: Pricing", after };
  const joins = async (change: Record<string, unknown> = {}) => (await M["emailAccounts.ts"].draftAccount.handler(w.ctx(), { ...next, ...change })).replyTo;
  await w.db.insert("emailAccounts", { _id: "emailAccounts:b", orgId: w.orgId, userId: "users:ada", unipileAccountId: "local-b", address: "ada@other.example", status: "ok" });
  await w.db.insert("emailAccounts", { _id: "emailAccounts:bob", orgId: w.orgId, userId: "users:bob", unipileAccountId: "local-c", address: "bob@acme.example", status: "ok" });
  assert.deepEqual([await joins(), await joins({ subject: "Pricing" })], ["p1", "p1"]);
  assert.deepEqual([await joins({ subject: "Something else" }), await joins({ to: "new@buyer.example" }), await joins({ accountId: "emailAccounts:b" }), await joins({ userId: "users:bob", accountId: "emailAccounts:bob" })], [null, null, null, null]);
});

test("a do-not-contact number leaves a person out even when the member's role hides it, and so does a planned task but not one left long ago", async () => {
  const store = createMemoryRecordStore();
  await store.putContacts("org", ["free", "barred"].map((id, i) => ({ id, fullName: id, email: `${id}@buyer.example`, phone: `+1 415 555 012${i}`, linkedinUrl: `https://www.linkedin.com/in/${id}?trk=${"x".repeat(600)}`, ownerId: "u", status: "new", updatedAt: 1 }) as ContactRow));
  const access = accessOf({ userId: "u", role: "rep", rules: [{ object: "contact", fields: [{ apiName: "phone", level: "hidden" }] }, { object: "call", fields: [{ apiName: "contactId", level: "hidden" }] }] });
  let due = "2024-01-05";
  const empty = async (_ws: string, queries: readonly { object: string }[]) => queries.map(({ object }) => ({ rows: object === "task" ? [{ id: "t", title: "Follow up", createdAt: 1, values: { dueDate: due, status: "not_started" } }] : [], total: 0, nextCursor: null, projectedThrough: {} })) as never;
  const all = { ...createFakeRecordClient({ store }), listBatch: empty };
  const H = loadConvex(["unanswered.ts", "suppressions.ts"], {
    "lib.ts": (real) => ({ ...real, agentClientOf: async () => null }),
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: "org", userId: "u", access }), clientFor: () => all, callerClient: () => scopedRecordClient(all, [access], async () => null) }),
  });
  const db = memoryDb({ dialerDoNotCall: [{ _id: "dialerDoNotCall:1", orgId: "org", number: "+14155550121", addedAt: 1 }] });
  const runQuery = async (ref: unknown, args: unknown) => {
    const name = String(ref);
    if (name.endsWith("checkIdentifiers")) return H["suppressions.ts"].checkIdentifiers.handler({ db }, args);
    if (name.endsWith("unanswered.unanswered")) return ["free", "barred"].map((id) => ({ id, contactId: id, subject: "Pricing", sentAt: 1, own: false, failed: false, returned: false, backOn: null, to: `${id}@buyer.example` }));
    return name.endsWith("targetsOf") ? { t: ["free"] } : name.endsWith("aboutRecords") ? ["t"] : [];
  };
  const { rows } = plain(await H["unanswered.ts"].forHome.handler({ runQuery }, {}));
  assert.deepEqual(rows.map((r: { contactId: string; phone: string | null }) => [r.contactId, r.phone]), [["free", null]]);
  assert.doesNotMatch(JSON.stringify(rows), /415/);
  // Asked before an email is written, also for one that goes out of their own mail program.
  await db.insert("suppressions", { orgId: "org", kind: "email", value: "barred@buyer.example", source: "dnc", state: "active", updatedAt: 1 });
  const mayContact = async (contactId: string) => plain(await H["suppressions.ts"].mayContact.handler({ runQuery }, { contactId }));
  // Their role hides phone numbers.
  const phone = { to: null, may: "none" }, text = phone;
  const linkedin = async (contactId: string) => { const { to, may } = (await mayContact(contactId)).linkedin; return [to !== null, may]; };
  const without = ({ linkedin: _, ...ways }: Record<string, unknown>) => ways;
  // LinkedIn is no way round a list they are on under an address or number.
  assert.deepEqual([await linkedin("free"), await linkedin("barred")], [[true, "open"], [false, "barred"]]);
  assert.deepEqual([without(await mayContact("free")), without(await mayContact("barred"))], [{ email: { to: "free@buyer.example", may: "open" }, phone, text }, { email: { to: null, may: "barred", why: ["dnc"] }, phone, text }]);
  await db.insert("suppressions", { orgId: "org", kind: "email", value: "free@buyer.example", source: "unsubscribe", state: "active", updatedAt: 1 });
  assert.deepEqual((await mayContact("free")).email, { to: "free@buyer.example", may: "person", why: ["unsubscribe"] });
  assert.deepEqual(await linkedin("free"), [true, "person"]);
  // However long the tracking after their profile's address is.
  await db.insert("suppressions", { orgId: "org", kind: "linkedin", value: "https://www.linkedin.com/in/free", source: "dnc", state: "active", updatedAt: 1 });
  assert.deepEqual(await linkedin("free"), [false, "barred"]);
  due = new Date(Date.now() + DAY).toISOString().slice(0, 10);
  assert.deepEqual(plain(await H["unanswered.ts"].forHome.handler({ runQuery }, {})).rows, []);
});

test("who may be texted: a stop on calls stops texts, and a number opens no chat until its country is known", async () => {
  const store = createMemoryRecordStore();
  const contact = (id: string, phone: string, extra: object = {}) => ({ id, fullName: id, phone, ownerId: "u", status: "new", updatedAt: 1, ...extra }) as ContactRow;
  await store.putAccounts("org", [{ id: "berlin", name: "Berlin", country: "Germany", phone: "+49 30 901820", updatedAt: 1 }] as never);
  await store.putContacts("org", [contact("open", "+44 7700 900123"), contact("stopped", "+44 7700 900124"), contact("home", "0151 23456789", { accountId: "berlin" }), contact("nowhere", "07700 900125"), contact("office", "030 901820", { accountId: "berlin" }), contact("desk", "+44 7700 900126 ext 4"), contact("trunk", "+44 (0)7700 900124"), contact("listed", "07700 900127")]);
  const all = createFakeRecordClient({ store });
  let rules: object[] = [];
  const H = loadConvex(["suppressions.ts"], {
    "lib.ts": (real) => ({ ...real, agentClientOf: async () => null }),
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: "org", userId: "u", access: accessOf({ userId: "u", role: "rep", rules } as never) }), clientFor: () => all, callerClient: (_: unknown, caller: { access: Access }) => scopedRecordClient(all, [caller.access], async () => null) }),
  });
  const db = memoryDb({ dialerDoNotCall: [{ _id: "dialerDoNotCall:1", orgId: "org", number: "+447700900124", addedAt: 1 }, { _id: "dialerDoNotCall:2", orgId: "org", number: "+447700900127", addedAt: 1 }] });
  const runQuery = async (ref: unknown, args: unknown) => (String(ref).endsWith("checkIdentifiers") ? H["suppressions.ts"].checkIdentifiers.handler({ db }, args) : null);
  const text = async (contactId: string, country?: string) => { const { to, may, problem } = plain(await H["suppressions.ts"].mayContact.handler({ runQuery }, { contactId, country })).text; return [to, may, problem ?? null]; };
  assert.deepEqual(await text("open"), ["+447700900123", "open", null]);
  assert.deepEqual(await text("stopped"), [null, "barred", null]);
  assert.deepEqual(await text("home"), ["+4915123456789", "open", null]);
  assert.deepEqual(await text("nowhere"), [null, "open", "country"]);
  assert.deepEqual(await text("office"), [null, "open", "company"]);
  assert.deepEqual(await text("desk"), [null, "open", "line"]);
  // A role that can't see the company's number isn't told that this is it.
  rules = [{ object: "account", fields: [{ apiName: "phone", level: "hidden" }] }];
  assert.deepEqual(await text("office"), [null, "open", "line"]);
  // Nor is one that can't see the company, or whose it is.
  for (const hidden of [{ object: "account", visibility: "own", unowned: false }, { object: "contact", fields: [{ apiName: "accountId", level: "hidden" }] }]) {
    rules = [hidden];
    assert.deepEqual(await text("office"), [null, "open", "line"]);
    assert.deepEqual(await text("home"), [null, "open", "country"]);
  }
  rules = [];
  // However it is written, and whoever says which country it is in, the list holds the number in full.
  assert.deepEqual(await text("trunk"), [null, "barred", null]);
  assert.deepEqual(await text("nowhere", "GB"), ["+447700900125", "open", null]);
  assert.deepEqual(await text("listed", "GB"), [null, "barred", null]);
});

/** A workspace where two records of one person, a colleague who shares their number, and nobody on any list. */
async function people() {
  const w = await workspace();
  const { db, orgId, ctx } = w;
  for (const id of ["dana", "dana2", "colleague"]) {
    const entity = await db.insert("canonEntities", { orgId, entityType: "contact" });
    await db.insert("canonExternalIds", { orgId, entityId: entity, provider: "record:contact", externalId: id });
    await db.insert("canonExternalIds", { orgId, entityId: entity, provider: "email", externalId: `${id}@buyer.example` });
  }
  const entityOf = (id: string) => db.rows("canonExternalIds").find((x) => x.externalId === id)!.entityId as string;
  const S = M["suppressions.ts"];
  const phone = "+14155550123";
  const onFile = (id: string) => ({ email: `${id}@buyer.example`, phone, linkedinUrl: `https://www.linkedin.com/in/${id}` });
  const barred = async (identifiers: Record<string, string>, purpose = "manual_action") => {
    const [rules] = plain(await S.checkIdentifiers.handler(ctx(), { orgId, purpose, identifiers: [identifiers] }));
    return ["email", "voice", "linkedin"].filter((c) => rules[c].blocked);
  };
  const actor = (name = "ada") => ({ orgId, actor: `users:${name}` });
  const record = (contactId: string, channels: string[], file = onFile(contactId)) => S.saveRecord.handler(ctx("bob"), { ...actor("bob"), contactId, onFile: file, others: { emails: [`alt.${contactId}@home.example`], phones: [] }, channels });
  const release = (contactId: string, seen = Date.now()) => S.saveRelease.handler(ctx(), { ...actor(), onFile: {}, contactId, seen });
  const lift = (contactId: string, name = "ada") => S.saveLift.handler(ctx(name), { ...actor(name), contactId, onFile: onFile(contactId) });
  const waiting = async () => (plain(await M["buyerReplies.ts"].waitingInFull.handler(ctx(), {})) as Array<{ contactId: string; class: string | null; backOn: string | null }>);
  const ruled = async (contactId: string) => plain(await S.readFor.handler(ctx(), { orgId, contactId, onFile: onFile(contactId) }));
  return { ...w, entityOf, phone, onFile, barred, record, release, lift, waiting, ruled };
}
const ALL = ["email", "voice", "linkedin"];

test("a stop Canon reads holds the person at once, once per message, until a person says whether they meant it", async () => {
  const w = await people();
  await w.send("dana");
  // Mail that answers nobody here holds nobody.
  await w.receive("colleague", "<cold@buyer.example>", { subject: "Hello", class: "unsubscribe" });
  assert.deepEqual(await w.barred({ contactId: "colleague" }), []);
  // Before the email that waits now.
  const stop = () => w.receive("dana", "<stop@buyer.example>", { class: "unsubscribe", at: Date.now() - 10 * DAY });
  await stop();
  assert.deepEqual([await w.barred({ contactId: "dana" }), await w.barred({ email: "dana@buyer.example" }), await w.barred({ contactId: "dana" }, "system_notice")], [ALL, ALL, []]);
  assert.deepEqual((await w.ruled("dana")).rules.voice.state, "held");
  assert.deepEqual(await w.who(), []);
  // Misread: they can be answered and brought up again, and the same message read again holds nobody.
  await w.release("dana");
  assert.deepEqual([await w.barred({ contactId: "dana" }), (await w.waiting()).map((r) => r.class)], [[], [null]]);
  await stop();
  assert.deepEqual(await w.barred({ contactId: "dana" }), []);
  await assert.rejects(w.release("dana"), /no unconfirmed stop/);
  assert.deepEqual(await w.who(), ["dana"]);
  // They say it again, and it is confirmed: that outlasts the hold, and the reply is dealt with.
  await w.receive("dana", "<stop2@buyer.example>", { class: "unsubscribe" });
  await w.record("dana", ALL);
  assert.deepEqual([await w.barred({ contactId: "dana" }), await w.waiting()], [ALL, []]);
  await assert.rejects(w.release("dana"));
  const { rules, mayLift } = await w.ruled("dana");
  assert.deepEqual([rules.email.state, rules.email.by, mayLift], ["recorded", "bob", true]);
});

test("recording one way of a stop leaves the rest held, and only what was read is released", async () => {
  const w = await people();
  await w.send("dana");
  await w.receive("dana", "<stop@buyer.example>", { class: "unsubscribe" });
  await w.record("dana", ["voice"]);
  assert.deepEqual([await w.barred({ contactId: "dana" }), (await w.waiting()).length], [ALL, 1]);
  // Another stop came in since the one on their screen.
  await assert.rejects(w.release("dana", 1), /asked again/);
  await w.release("dana");
  assert.deepEqual(await w.barred({ contactId: "dana" }), ["voice"]);
  // Their address was changed before anyone confirmed: the one they wrote from stays barred too.
  await w.receive("dana", "<stop2@buyer.example>", { class: "unsubscribe" });
  await w.db.patch(w.db.rows("canonExternalIds").find((x) => x.externalId === "dana@buyer.example")!._id as string, { externalId: "new@home.example" });
  await w.record("dana", ALL, { ...w.onFile("dana"), email: "new@home.example" });
  assert.deepEqual([await w.barred({ email: "dana@buyer.example" }), await w.barred({ email: "new@home.example" })], [ALL, ALL]);
});

test("do not contact follows the person through a new address, a merge and its undo, not to a colleague on the same number", async () => {
  const w = await people();
  await w.record("dana", ["email", "linkedin"]);
  // A changed address, a number that was never recorded, and someone else.
  assert.deepEqual([await w.barred({ contactId: "dana", email: "new@home.example", phone: w.phone }), await w.barred({ contactId: "colleague", phone: w.phone })], [["email", "linkedin"], []]);
  await w.record("dana", ["voice"]);
  assert.deepEqual(await w.barred({ contactId: "colleague", ...w.onFile("colleague") }), ["voice"]);
  // Merged away: whoever they are now is held, under either address.
  await w.db.patch(w.entityOf("dana"), { mergedInto: w.entityOf("dana2") });
  assert.deepEqual([await w.barred({ contactId: "dana2" }), await w.barred({ email: "dana2@buyer.example" })], [ALL, ALL]);
  // Recorded again while merged, then undone: neither is free.
  await w.record("dana2", ALL);
  await w.db.patch(w.entityOf("dana"), { mergedInto: undefined });
  assert.deepEqual([await w.barred({ contactId: "dana" }), await w.barred({ contactId: "dana2" })], [ALL, ALL]);
  // In copy, under another address of theirs.
  assert.deepEqual(await w.barred({ email: "alt.dana@home.example" }), ALL);
  // Imported again under a new record with the same address.
  assert.deepEqual(await w.barred({ contactId: "imported", email: "dana@buyer.example" }), ALL);
});

test("only an admin lets someone be contacted again, and only them", async () => {
  const w = await people();
  await w.record("dana", ALL);
  await w.record("colleague", ["email"]);
  await w.db.patch("users:bob", { role: "rep" });
  await assert.rejects(w.lift("dana", "bob"), /can't do this/);
  await w.db.insert("suppressions", { orgId: w.orgId, kind: "email", value: "dana@buyer.example", source: "unsubscribe", state: "active", addedAt: 1, updatedAt: 1 });
  await w.lift("dana");
  // What they did themselves stays: no automated email.
  assert.deepEqual([await w.barred({ contactId: "dana", ...w.onFile("dana") }), await w.barred({ email: "dana@buyer.example" }, "automated_outreach"), await w.barred({ contactId: "colleague" })], [[], ["email"], ["email"]]);
  // Settings lists the person and their address apart: lifting the address leaves the person, lifting the person takes both.
  await w.record("dana", ["email"]);
  const lift = (kind: string) => M["suppressions.ts"].lift.handler(w.ctx(), { id: w.db.rows("suppressions").find((r) => r.kind === kind && String(r.value).startsWith("dana") && r.source === "manual")!._id });
  await lift("email");
  assert.deepEqual(await w.barred({ contactId: "dana" }), ["email"]);
  await lift("person_email");
  assert.deepEqual(await w.barred({ contactId: "dana" }), []);
});

test("a not now keeps the day the buyer named, and a stop holds whichever copy of it is read", async () => {
  const w = await people();
  await w.send("dana");
  await w.receive("dana", "<later@buyer.example>", { class: "not_now", backOn: "2027-03-01" });
  assert.deepEqual((await w.waiting()).map((r) => [r.class, r.backOn]), [["not_now", "2027-03-01"]]);
  assert.deepEqual(await w.barred({ contactId: "dana" }), []);
  // Another mailbox read what this one could not.
  await w.receive("dana", "<both@buyer.example>");
  await w.receive("dana", "<both@buyer.example>", { class: "unsubscribe" });
  assert.deepEqual(await w.barred({ contactId: "dana" }), ALL);
});

test("a colleague's answer is tied to the member's own email, ends the silence, and says nothing else of the person emailed", async () => {
  const w = await workspace(), A = M["emailAccounts.ts"];
  const answered = async (messageIds: string[], from: string, userId = "users:ada") => {
    const email = plain(await A.answered.handler(w.ctx(), { orgId: w.orgId, userId, messageIds })) as { contactIds: string[]; on: string[]; others: boolean } | null;
    return email && (answeredFor(email.contactIds.map((id) => ({ id, addresses: [`${id}@${{ ann: "one", ben: "two" }[id] ?? "buyer"}.example`] })), email, (a) => a.endsWith("@acme.example"), from)?.id ?? null);
  };
  const jane = "jane@buyer.example";
  await w.db.patch(await w.send("tom"), { messageId: "first@acme" });
  await w.send("other");
  // The forwarded email's own id is unknown; the first one's stands in References.
  assert.deepEqual([await answered(["forward@buyer", "first@acme"], jane), await answered(["nobody-knows@buyer"], jane), await answered(["first@acme"], jane, "users:bob")], ["tom", null, null]);
  // One sent from the mailbox itself to two companies is about the one the writer is at, whichever way its line lists them, else nobody.
  const line = (contactId: string, key: string, from: string, to: string) => w.db.insert("observations", { orgId: w.orgId, subject: { object: "contact", contactId }, observedAt: 1, body: { type: "email", key: `email:msg:${key}`, event: { kind: "message", direction: "out", userId: "users:ada", from, to, subject: "Hi" } } });
  for (const contactId of ["ann", "ben"]) await line(contactId, "both@acme", "ada@acme.example", "ann@one.example, ben@two.example");
  assert.deepEqual([await answered(["both@acme"], "x@two.example"), await answered(["both@acme"], "x@three.example")], ["ben", null]);
  // Only one of them is in Canon, and the answer is from the other's company.
  await line("ann", "half@acme", "ada@acme.example", "ann@one.example, zed@two.example");
  await w.db.patch(await w.send("cy"), { messageId: "copied@acme", cc: ["ben@two.example"] });
  assert.deepEqual([await answered(["half@acme"], "x@two.example"), await answered(["copied@acme"], "x@two.example"), await answered(["copied@acme"], jane)], [null, null, "cy"]);
  // Logged from Sent, where the address of someone not in Canon is not kept: another company's answer is about nobody.
  const sent = (messageId: string, others?: true) => A.logSent.handler(w.ctx(), { accountId: w.db.rows("emailAccounts").find((a) => a.userId === "users:ada")!._id, messageId, subject: "Hi", at: Date.now(), to: [], providerIds: [],
    people: [{ contactId: "ann", address: "ann@one.example", addressed: true }], awaits: false, ...(others ? { others } : {}) });
  await sent("mixed@acme", true);
  await sent("alone@acme");
  assert.deepEqual([await answered(["mixed@acme"], "x@two.example"), await answered(["mixed@acme"], "x@one.example"), await answered(["alone@acme"], "x@two.example")], [null, "ann", "ann"]);
  // Two buyers at one mail provider are strangers: an answer from there is not put on either.
  const strangers = [{ addresses: ["uwe@web.de"] }, { addresses: ["jo@one.example"] }];
  assert.equal(answeredFor(strangers, { on: ["uwe@web.de", "jo@one.example"], others: false }, () => false, "ina@web.de"), undefined);
  // A teammate's email that the member's inbox was copied on is not the member's.
  await line("ann", "bobs@acme", "bob@acme.example", "ann@one.example");
  assert.equal(await answered(["bobs@acme"], "x@one.example"), null);

  assert.ok((await w.who()).includes("tom"));
  const wrote = { how: "wrote", address: jane, name: "Jane Doe", class: "unsubscribe" };
  await w.receive("tom", "jane-1", { from: jane, colleague: true, colleagues: [wrote] });
  await w.receive("tom", "jane-1", { from: jane, colleague: true, colleagues: [wrote] });
  assert.deepEqual(await w.who(), ["cy", "other"]);
  const waiting = async () => plain(await M["buyerReplies.ts"].waitingInFull.handler(w.ctx(), {})) as Array<{ contactId: string; wrote: boolean; class: string | null; colleagues: Array<{ id: string; name: string }> }>;
  const [row, ...more] = await waiting();
  assert.deepEqual([more.length, row.contactId, row.wrote, row.class, row.colleagues.map((c) => c.name)], [0, "tom", false, null, ["Jane Doe"]]);
  // The stop is Jane's alone.
  assert.deepEqual(w.db.rows("suppressions").map((r) => [r.kind, r.value, r.contactId]), [["email", "jane@buyer.example", undefined]]);
  // Whoever adds Jane, by whatever way, can say it was misread, and the same email read again holds nobody.
  const onFile = { email: jane };
  await M["suppressions.ts"].saveRelease.handler(w.ctx(), { orgId: w.orgId, actor: "users:ada", contactId: "jane", onFile, seen: Date.now() });
  await w.receive("tom", "jane-1", { from: jane, colleague: true, colleagues: [wrote] });
  assert.deepEqual(w.db.rows("suppressions").map((r) => r.state), ["lifted"]);
});

test("adding a colleague settles whoever led there, and a colleague's own answer waits as theirs", async (t) => {
  const w = await workspace();
  await w.send("tom");
  // The only mutation it runs logs the reply on the colleague's own record.
  const runMutation = (_ref: unknown, args: unknown) => M["emailAccounts.ts"].logReceived.handler(w.ctx(), args);
  const settle = (args: Record<string, unknown>) => M["colleagues.ts"].settle.handler({ ...w.ctx(), runMutation }, { firstId: "tom", ...args });
  const waiting = async () => (plain(await M["buyerReplies.ts"].waitingInFull.handler(w.ctx(), {})) as Array<{ contactId: string; wrote: boolean; class: string | null; colleagues: Array<{ id: string; name: string }> }>)
    .map((r) => [r.contactId, r.wrote, r.class, r.colleagues.map((c) => c.name)]);
  await w.receive("tom", "tom-1", { at: Date.now() - DAY - 1000 });
  await w.receive("tom", "tom-2", { colleagues: [{ how: "copied", address: "alex@buyer.example", name: "Alex Kim" }, { how: "named", name: "Priya Shah" }] });
  const id = w.db.rows("notifications").at(-1)!._id;
  await settle({ id, address: "alex@buyer.example", contactId: "alex" });
  assert.deepEqual(await waiting(), [["tom", true, null, ["Priya Shah"]]]);
  await settle({ id, name: "Priya Shah", contactId: "priya" });
  assert.deepEqual(await waiting(), []);
  await w.receive("tom", "jane-1", { from: "jane@buyer.example", colleague: true, colleagues: [{ how: "wrote", address: "jane@buyer.example", name: "Jane Doe", class: "interested" }] });
  await settle({ id: w.db.rows("notifications").at(-1)!._id, address: "jane@buyer.example", contactId: "jane" });
  assert.deepEqual(await waiting(), [["jane", true, "interested", []]]);
  // A stop asks about them from the moment they are held, so the answer to it is not taken for an old one.
  await w.receive("tom", "lee-1", { from: "lee@buyer.example", colleague: true, colleagues: [{ how: "wrote", address: "lee@buyer.example", class: "unsubscribe" }] });
  const lee = w.db.rows("notifications").at(-1)!;
  await w.db.patch(lee._id, { at: Date.now() - 1000 });
  // A mutation's clock stands still.
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  await settle({ id: lee._id, address: "lee@buyer.example", contactId: "lee" });
  await M["suppressions.ts"].saveRelease.handler(w.ctx(), { orgId: w.orgId, actor: "users:ada", contactId: "lee", onFile: {}, seen: (await w.db.get(lee._id))!.at });
});
