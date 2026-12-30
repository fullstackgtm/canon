import assert from "node:assert/strict";
import test from "node:test";
import { offerLines } from "../convex/lib/calendar/offers.ts";
import { bodyHtml, composeProblem } from "../convex/lib/email/compose.ts";
import { signEmailState, verifyEmailState } from "../convex/lib/email/state.ts";
import { signState } from "../convex/lib/linkedin/state.ts";
import { createUnipileClient, inThread, mailAccountOf } from "../convex/lib/linkedin/unipile.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { rehearsalOf, rehearsed } from "../convex/lib/rehearsal.ts";

test("Google, Microsoft and IMAP accounts are mail accounts, each with the address it sends from", () => {
  assert.deepEqual(
    mailAccountOf({ id: "a1", type: "GOOGLE_OAUTH", name: "Riley", sources: [{ status: "OK" }], connection_params: { mail: { username: "Riley@Acme.com" } } }),
    { id: "a1", provider: "google", status: "OK", address: "riley@acme.com", name: "Riley" },
  );
  // The shape developer.unipile.com/reference/accountscontroller_getaccountbyid documents for OUTLOOK: mail.mailbox_id is Outlook's own.
  assert.deepEqual(
    mailAccountOf({ id: "a4", type: "OUTLOOK", name: "Riley Park", sources: [{ status: "OK" }], connection_params: { mail: { id: "AAMkAD-fixture", username: "riley@example.org", mailbox_id: "mbx-fixture" } } }),
    { id: "a4", provider: "microsoft", status: "OK", address: "riley@example.org", name: "Riley Park" },
  );
  assert.equal(mailAccountOf({ id: "a2", type: "LINKEDIN", name: "x@y.com" }), null);
  // A mailbox elsewhere has two logins and no username. iCloud's incoming one is not the address.
  const imap = (smtp_user: string) => mailAccountOf({ id: "a5", type: "MAIL", name: "Riley", sources: [{ status: "OK" }], connection_params: { mail: { imap_host: "imap.mail.me.com", imap_port: 993, imap_user: "riley", smtp_host: "smtp.mail.me.com", smtp_port: 587, smtp_user } } });
  assert.deepEqual(imap("Riley@icloud.com"), { id: "a5", provider: "imap", status: "OK", address: "riley@icloud.com", name: "Riley" });
  assert.equal(imap("riley")?.address, null);
});

test("a send posts one multipart email with the idempotency key and returns Gmail's id", async () => {
  let seen: { url: string; headers: Record<string, string>; form: FormData } | null = null;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen = { url, headers: init.headers as Record<string, string>, form: init.body as FormData };
    return Response.json({ object: "EmailSent", tracking_id: "t1", provider_id: "p1" }, { status: 201 });
  }) as typeof fetch;
  const client = createUnipileClient({ apiKey: "k", dsn: "api1.unipile.com:13111", fetchImpl });
  const out = await client.sendEmail("acc", { to: { address: "sam@atlas.example", name: "Sam" }, subject: "Hi", html: "<p>Hello</p>", idempotencyKey: "send-1", cc: ["morgan@example.org"], files: [{ name: "Proposal.pdf", blob: new Blob(["%PDF-1.7"]) }] });
  assert.deepEqual(out, { providerId: "p1" });
  assert.equal(seen!.url, "https://api1.unipile.com:13111/api/v1/emails");
  assert.equal(seen!.headers["Idempotency-Key"], "send-1");
  assert.equal(seen!.form.get("account_id"), "acc");
  assert.deepEqual(JSON.parse(String(seen!.form.get("to"))), [{ identifier: "sam@atlas.example", display_name: "Sam" }]);
  assert.deepEqual(JSON.parse(String(seen!.form.get("cc"))), [{ identifier: "morgan@example.org" }]);
  const file = seen!.form.get("attachments") as File;
  assert.deepEqual([file.name, await file.text()], ["Proposal.pdf", "%PDF-1.7"]);
});

test("a second email joins the first one's thread, and goes out once as a new email only when that thread is lost", async () => {
  const sends = async (refusal: string | null) => {
    const seen: Array<[string | null, string]> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const replyTo = (init.body as FormData).get("reply_to") as string | null;
      seen.push([replyTo, (init.headers as Record<string, string>)["Idempotency-Key"]]);
      return replyTo && refusal ? Response.json({ type: refusal, status: 422 }, { status: 422 }) : Response.json({ provider_id: "p2" }, { status: 201 });
    }) as typeof fetch;
    const client = createUnipileClient({ apiKey: "k", dsn: "api1.unipile.com:13111", fetchImpl });
    const out = await inThread("p1", (replyTo, attempt) => client.sendEmail("acc", { to: { address: "sam@atlas.example" }, subject: "Re: Hi", html: "<p>Hello</p>", idempotencyKey: `s${attempt}`, replyTo }))
      .then((r) => r.threaded, () => "refused");
    return [out, seen];
  };
  assert.deepEqual(await sends(null), [true, [["p1", "s"]]]);
  assert.deepEqual(await sends("errors/parent_mail_not_found"), [false, [["p1", "s"], [null, "s:new"]]]);
  // Any other refusal may be about the email itself: never a second try.
  assert.deepEqual(await sends("errors/invalid_recipient"), ["refused", [["p1", "s"]]]);
});

test("a draft posts the same email to the mailbox's drafts and sends nothing", async () => {
  let url = "";
  const fetchImpl = (async (u: string) => { url = u; return Response.json({ object: "DraftCreated", draft_id: "d1" }); }) as typeof fetch;
  const client = createUnipileClient({ apiKey: "k", dsn: "api1.unipile.com:13111", fetchImpl });
  assert.deepEqual(await client.createDraft("acc", { to: { address: "sam@atlas.example" }, subject: "Hi", html: "<p>Hello</p>" }), { draftId: "d1" });
  assert.equal(url, "https://api1.unipile.com:13111/api/v1/drafts");
});

test("a Gmail link state verifies only as itself, and not after it expires", async () => {
  const state = await signEmailState("key", { userId: "u", orgId: "o", expiresAt: 2_000 });
  assert.deepEqual(await verifyEmailState("key", state, 1_000), { userId: "u", orgId: "o", expiresAt: 2_000 });
  assert.equal(await verifyEmailState("key", state, 3_000), null);
  assert.equal(await verifyEmailState("other", state, 1_000), null);
  const linkedin = await signState("key", { userId: "u", orgId: "o", riskAcceptedAt: 1, riskTextVersion: "v", timezone: "UTC", expiresAt: 2_000 });
  assert.equal(await verifyEmailState("key", linkedin, 1_000), null);
});

test("compose refuses a missing address or a multi-line subject, and escapes the body into paragraphs", () => {
  assert.match(composeProblem({ to: null, subject: "Hi", body: "x" }) ?? "", /no email address/);
  assert.ok(composeProblem({ to: "sam@atlas.example", subject: "Hi\nBcc: x", body: "x" }));
  assert.equal(composeProblem({ to: "sam@atlas.example", subject: "Hi", body: "x" }), null);
  assert.equal(bodyHtml("Hi <b>Sam</b>,\nline two\n\nBest"), "<p>Hi &lt;b&gt;Sam&lt;/b&gt;,<br>line two</p>\n<p>Best</p>");
});

const accounts = loadConvex(["emailAccounts.ts"], { "lib.ts": (real) => ({ ...real, requireUser: async (ctx: { user: unknown }) => ctx.user }) })["emailAccounts.ts"];

test("an Outlook account links, sends under the same daily cap, and unlinks like a Gmail one", async () => {
  const db = memoryDb({ users: [{ _id: "users:riley", orgId: "organizations:o", email: "riley@example.org", isActive: true }] });
  const scheduled: string[] = [];
  const ctx = { db, auth: { getUserIdentity: async () => null }, user: { _id: "users:riley", orgId: "organizations:o" }, scheduler: { runAfter: async (_ms: number, fn: unknown) => void scheduled.push(String(fn)) } };
  const link = { userId: "users:riley", orgId: "organizations:o", unipileAccountId: "u-outlook", address: "riley@example.org", displayName: "Riley Park", status: "OK" };
  assert.deepEqual(JSON.parse(JSON.stringify(await accounts.connected.handler(ctx, { ...link, provider: "microsoft" }))), { ok: true });
  const [row] = db.rows("emailAccounts");
  assert.deepEqual([row.provider, row.address, row.status], ["microsoft", "riley@example.org", "ok"]);

  const now = Date.now();
  for (let i = 0; i < 100; i++) await db.insert("emailSends", { orgId: "organizations:o", accountId: row._id, userId: "users:riley", contactId: "c", to: "x@example.com", subject: "s", state: "sent", at: now - 1000 - i });
  await assert.rejects(accounts.claimSend.handler(ctx, { userId: "users:riley", orgId: "organizations:o", accountId: row._id, contactId: "c", to: "grace@example.com", subject: "Hi" }), /100 emails in the last 24 hours/);

  await accounts.disconnect.handler(ctx, { accountId: row._id });
  assert.equal((await db.get(row._id))?.status, "disconnected");
  assert.deepEqual(scheduled, ["internal.linkedinActions.deleteRemote"]);
});

test("a confirmed send keeps its agent on the timeline even after the pairing is revoked", async () => {
  const issuer = "https://service.test";
  const mail = loadConvex(["emailAccounts.ts"], {}, { process: { env: { CANON_SERVICE_JWT_ISSUER: issuer } } })["emailAccounts.ts"];
  const db = memoryDb({
    organizations: [{ _id: "org" }],
    users: [{ _id: "u", clerkUserId: "member", role: "admin", orgId: "org", isActive: true }],
    cliTokens: [{ _id: "pair", userId: "u", orgId: "org", requesterLabel: "nightly-sync" }],
    emailAccounts: [{ _id: "mail", userId: "u", orgId: "org", status: "ok", address: "sender@example.test", unipileAccountId: "local-test" }],
  });
  const ctx = () => ({ db, auth: { getUserIdentity: async () => ({ subject: "member", issuer, azp: "canon-cli:pair", canon_cli_token: "pair" }) } });
  const input = { accountId: "mail", userId: "u", orgId: "org", contactId: "c", to: "someone@example.test", subject: "Hi" };
  const { sendId } = await mail.claimSend.handler(ctx(), input);
  await db.patch("pair", { revokedAt: 1 });
  await mail.finishSend.handler(ctx(), { sendId, ok: true, body: "Hello" });
  const event = JSON.parse(JSON.stringify(db.rows("observations")[0].body)).event;
  assert.equal(event.userId, "u");
  assert.deepEqual(event.via, { client: "canon-cli:pair", name: "nightly-sync" });
  await assert.rejects(mail.claimSend.handler(ctx(), input), /Not authenticated/);
});

/** Ada's deal and mailbox; Bob, a rep who sees only his own deals; and a file each of them attached. */
function dealMail() {
  const as = (real: Record<string, unknown>) => ({ ...real, requireUser: async (ctx: { user: unknown }) => ctx.user, getCurrentUser: async (ctx: { user: unknown }) => ctx.user });
  const M = loadConvex(["emailAccounts.ts", "dealEmails.ts", "meetingOffers.ts", "observations.ts", "lib/email/canonSends.ts"], { "lib.ts": as });
  const user = (name: string, orgId = "o") => ({ _id: name, orgId, email: `${name}@acme.example`, name, role: "rep", isActive: true });
  const file = (id: string, extra: Record<string, unknown> = {}) => ({ _id: id, orgId: "o", userId: "ada", dealId: "stream", storageId: `bytes-${id}`, name: `${id}.pdf`, bytes: 10, at: 1, ...extra });
  const db = memoryDb({
    organizations: [{ _id: "o" }, { _id: "other" }], users: [user("ada"), user("bob"), user("eve", "other")],
    rolePermissions: [{ _id: "rules", orgId: "o", role: "rep", rules: [{ object: "deal", visibility: "own", unowned: false }] }],
    canonEntities: [{ _id: "stream", orgId: "o", projectionTable: "deals", projectionId: "deal" }], deals: [{ _id: "deal", orgId: "o", primaryRepId: "ada" }],
    emailAccounts: [{ _id: "mail", userId: "ada", orgId: "o", status: "ok", address: "ada@acme.example", unipileAccountId: "local-a" }, { _id: "bobs", userId: "bob", orgId: "o", status: "ok", address: "bob@acme.example", unipileAccountId: "local-b" }],
    suppressions: [{ _id: "s", orgId: "o", kind: "email", value: "stop@buyer.example", source: "manual", state: "active" }],
    emailFiles: [file("proposal"), file("theirs", { userId: "bob" }), file("elsewhere", { dealId: "another" })],
  });
  const stored = new Set(["bytes-proposal", "bytes-theirs", "bytes-elsewhere"]);
  const ctx = (name = "ada") => ({ db, user: db.rows("users").find((u) => u._id === name), auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async (_ms: number, fn: unknown, args: unknown) => void (String(fn).endsWith(".heard") && heard.push(args)) }, storage: { delete: async (id: string) => void stored.delete(id) } });
  const heard: unknown[] = [];
  const claim = async (onDeal: Record<string, unknown> = {}, who = "ada") => {
    const before = db.checkpoint();
    try {
      return await M["emailAccounts.ts"].claimSend.handler(ctx(who), { userId: who, orgId: "o", accountId: who === "ada" ? "mail" : "bobs", contactId: "buyer", to: "sam@buyer.example", subject: "Proposal", onDeal: { dealId: "stream", cc: [], files: [], body: "Attached.", ...onDeal } });
    } catch (cause) {
      db.rollback(before);
      throw cause;
    }
  };
  const fileFor = (who: string, orgId = "o") => M["dealEmails.ts"].fileFor.handler(ctx(who), { orgId, userId: who, fileId: "proposal" });
  return { M, db, stored, heard, ctx, claim, fileFor };
}

test("an email from a deal goes only from someone who sees it, to nobody on a do-not-contact list, with the sender's own files", async () => {
  const w = dealMail();
  await assert.rejects(w.claim({ cc: ["morgan@acme.example", "stop@buyer.example"] }), (e: { data: { message: string } }) => /stop@buyer\.example can't be in copy/.test(e.data.message));
  // Nor may a draft carry them: the mailbox sends it without asking Canon again.
  const draft = (to: string, cc: string[]) => w.M["emailAccounts.ts"].draftAccount.handler(w.ctx(), { userId: "ada", orgId: "o", accountId: "mail", to, subject: "Proposal", onDeal: { dealId: "stream", cc, files: ["proposal"], body: "Attached." } });
  await assert.rejects(draft("sam@buyer.example", ["stop@buyer.example"]), (e: { data: { message: string } }) => /can't be in copy/.test(e.data.message));
  await assert.rejects(draft("stop@buyer.example", []), (e: { data: { message: string } }) => Boolean(e.data.message));
  assert.equal((await draft("sam@buyer.example", [])).files.length, 1);
  // Nor an answer to everyone on a buyer's email, which is on no deal; the one that goes says who was in copy.
  const answer = (cc: string[]) => w.M["emailAccounts.ts"].claimSend.handler(w.ctx(), { userId: "ada", orgId: "o", accountId: "mail", contactId: "buyer", to: "sam@buyer.example", subject: "Re: Pilot", body: "Yes.", cc });
  await assert.rejects(answer(["stop@buyer.example"]), (e: { data: { message: string } }) => /can't be in copy/.test(e.data.message));
  const { sendId } = await answer(["kim@buyer.example"]);
  await w.M["emailAccounts.ts"].finishSend.handler(w.ctx(), { sendId, ok: true, body: "Yes." });
  assert.match(JSON.stringify(w.db.rows("observations").at(-1)!.body), /"cc":\["kim@buyer.example"\]/);
  await assert.rejects(w.claim({}, "bob"), /Deal not found/);
  for (const id of ["theirs", "elsewhere"]) await assert.rejects(w.claim({ files: [id] }), /no longer here/);
  // Until it is sent, a file is its uploader's alone.
  assert.equal(await w.fileFor("bob"), null);
  assert.equal((await w.fileFor("ada"))?.name, "proposal.pdf");
});

test("an email the mailbox never confirmed is not sent again until its sender says it didn't go, and one that went takes its file for good", async () => {
  const w = dealMail();
  const first = await w.claim({ cc: ["morgan@acme.example"], files: ["proposal"] });
  await assert.rejects(w.claim(), /still going out/);
  await w.M["emailAccounts.ts"].finishSend.handler(w.ctx(), { sendId: first.sendId, ok: false, unconfirmed: true, body: "Attached." });
  await assert.rejects(w.claim(), /never confirmed/);
  assert.equal(w.db.rows("observations").length, 0);
  await assert.rejects(w.M["dealEmails.ts"].settle.handler(w.ctx("bob"), { sendId: first.sendId, went: true }), /isn't yours/);

  // Handed back, a file has a new day: the job from when it was attached leaves it.
  const { draft } = await w.M["dealEmails.ts"].settle.handler(w.ctx(), { sendId: first.sendId, went: false });
  assert.deepEqual([draft.body, draft.cc[0], draft.files[0].name, (await w.db.get("proposal"))?.usedAt], ["Attached.", "morgan@acme.example", "proposal.pdf", undefined]);
  await w.M["dealEmails.ts"].dropUnused.handler(w.ctx(), { fileId: "proposal" });

  const second = await w.claim({ cc: ["morgan@acme.example"], files: ["proposal"] });
  await w.M["emailAccounts.ts"].finishSend.handler(w.ctx(), { sendId: second.sendId, ok: false, unconfirmed: true, body: "Attached." });
  // Sent on Monday, answered on Tuesday, confirmed now: it went on Monday, and it was answered.
  const monday = Date.now() - 2 * 86_400_000;
  await w.db.patch(second.sendId, { at: monday });
  await w.db.insert("observations", { orgId: "o", seq: 1, subject: { object: "contact", contactId: "buyer" }, observedAt: monday + 3_600_000, body: { type: "email", key: "email:received:r1", event: { kind: "received", userId: "ada", from: "sam@buyer.example", to: "ada@acme.example", subject: "Re: Proposal", messageId: "r1", reply: "reply" } } });
  await w.M["dealEmails.ts"].settle.handler(w.ctx(), { sendId: second.sendId, went: true });
  const { event } = JSON.parse(JSON.stringify(w.db.rows("observations").at(-1)!.body));
  const onDeal = await w.M["dealEmails.ts"].forDeal.handler(w.ctx(), { dealId: "stream" });
  assert.deepEqual([onDeal.log[0].occurredAt, Object.values(onDeal.answers)[0]], [monday, "answered"]);
  assert.deepEqual([event.dealId, event.cc, event.files], ["stream", ["morgan@acme.example"], [{ id: "proposal", name: "proposal.pdf", bytes: 10 }]]);
  await assert.rejects(w.claim({ files: ["proposal"] }), /already went with another email/);
  // The day-old cleanup leaves a sent file; a rep who can't see the deal and another workspace never get it.
  await w.M["dealEmails.ts"].dropUnused.handler(w.ctx(), { fileId: "proposal" });
  assert.equal((await w.fileFor("ada"))?.name, "proposal.pdf");
  assert.deepEqual([await w.fileFor("bob"), await w.fileFor("eve", "other")], [null, null]);

  // Erasing the person deletes the file that went to them, and its bytes.
  await w.M["observations.ts"].eraseContact.handler(w.ctx(), { orgId: "o", contactId: "buyer" });
  assert.equal(w.db.rows("emailFiles").some((f) => f._id === "proposal"), false);
  assert.equal(w.stored.has("bytes-proposal"), false);
});

test("a mailbox that tells Canon of an email it never confirmed settles it, to exactly the people it was sent to", async () => {
  const w = dealMail();
  const { sendId } = await w.claim({ cc: ["morgan@acme.example"], files: ["proposal"] });
  await w.M["emailAccounts.ts"].finishSend.handler(w.ctx(), { sendId, ok: false, unconfirmed: true, body: "Attached." });
  const { sentByCanon } = w.M["lib/email/canonSends.ts"] as unknown as { sentByCanon: (...args: unknown[]) => Promise<boolean> };
  const told = (messageId: string, to: string[]) => sentByCanon(w.ctx(), { _id: "mail", orgId: "o", userId: "ada" }, { messageId, subject: "Proposal", at: Date.now(), to });
  assert.equal(await told("own@mail", ["sam@buyer.example"]), false);
  assert.equal(await told("canon@mail", ["sam@buyer.example", "morgan@acme.example"]), true);
  assert.deepEqual(JSON.parse(JSON.stringify(w.heard)), [{ sendId }]);
  // "It didn't go", said before Canon had caught up, can't hand it back to be sent twice.
  assert.equal((await w.M["dealEmails.ts"].settle.handler(w.ctx(), { sendId, went: false })).draft, null);
  await w.M["emailAccounts.ts"].heard.handler(w.ctx(), { sendId });
  assert.deepEqual([(await w.db.get(sendId))?.state, w.db.rows("observations").length], ["sent", 1]);
});

test("a meeting's invitation goes once: while its end is unknown nothing more about that meeting goes, and saying it went holds that number", async () => {
  const w = dealMail(), accounts = w.M["emailAccounts.ts"];
  const invite = (sequence: number, startAt = 1) => accounts.claimSend.handler(w.ctx(), { userId: "ada", orgId: "o", accountId: "mail", contactId: "buyer", to: "sam@buyer.example", subject: "Invitation", body: "See you then.",
    invitation: { meetingId: "meeting", method: "REQUEST", sequence, title: "Sam and Ada", startAt, endAt: startAt + 1 } });
  const first = await invite(1);
  await assert.rejects(invite(1), /still going out/);
  await accounts.finishSend.handler(w.ctx(), { sendId: first.sendId, ok: false, unconfirmed: true, body: "See you then." });
  await assert.rejects(invite(2, 5), /never confirmed/);
  // Said not to have gone, it is made again from its meeting; said to have gone, it is on the timeline and not sent again.
  assert.deepEqual(JSON.parse(JSON.stringify(await w.M["dealEmails.ts"].settle.handler(w.ctx(), { sendId: first.sendId, went: false }))), { draft: null, went: false });
  const second = await invite(1);
  await accounts.finishSend.handler(w.ctx(), { sendId: second.sendId, ok: false, unconfirmed: true, body: "See you then." });
  await w.M["dealEmails.ts"].settle.handler(w.ctx(), { sendId: second.sendId, went: true });
  assert.deepEqual([w.db.rows("observations").length, (await w.db.get(second.sendId))?.state], [1, "sent"]);
  await assert.rejects(invite(1), /already been told/);
  // The meeting moved between reading it and sending: the ledger is the last word.
  await assert.rejects(accounts.claimSend.handler(w.ctx(), { userId: "ada", orgId: "o", accountId: "mail", contactId: "buyer", to: "sam@buyer.example", subject: "Invitation", body: "Hi", meetingVersion: 1,
    invitation: { meetingId: "elsewhere", method: "REQUEST", sequence: 1, title: "Sam and Ada", startAt: 1, endAt: 2 } }), /just changed/);
  await invite(2, 5);
});

test("times offered stay the ones the buyer has until newer ones are known to have gone, and only one of them becomes a meeting", async () => {
  const w = dealMail(), offers = w.M["meetingOffers.ts"], accounts = w.M["emailAccounts.ts"];
  const [monday, tuesday, wednesday] = [4, 5, 6].map((d) => Date.UTC(2027, 0, d, 15));
  const write = async (times: number[], ok: boolean) => {
    const offer = { times, minutes: 30, zone: "UTC" }, body = offerLines(offer), { sendId } = await w.claim({ body });
    await accounts.finishSend.handler(w.ctx(), { sendId, ok, ...(ok ? {} : { unconfirmed: true }), body, offer });
    return sendId;
  };
  const open = async () => JSON.parse(JSON.stringify((await offers.open.handler(w.ctx(), { contactIds: ["buyer"] })).map((o: { times: number[]; unsure: boolean }) => [o.times, o.unsure])));
  await write([monday, wednesday], true);
  const lost = await write([tuesday], false);
  assert.deepEqual((await open()).sort((a: unknown[], b: unknown[]) => Number(a[1]) - Number(b[1])), [[[monday, wednesday], false], [[tuesday], true]]);
  await w.M["dealEmails.ts"].settle.handler(w.ctx(), { sendId: lost, went: false });
  assert.deepEqual(await open(), [[[monday, wednesday], false]]);
  const found = await write([tuesday, wednesday], false);
  // A draft saved meanwhile takes nothing from the email that did go after all.
  const offer = { times: [monday], minutes: 30, zone: "UTC" };
  await offers.keep.handler(w.ctx(), { contactId: "buyer", offer, body: offerLines(offer), draft: true });
  await w.M["dealEmails.ts"].settle.handler(w.ctx(), { sendId: found, went: true });
  assert.deepEqual((await open()).filter((o: [number[], boolean]) => !o[1]), [[[tuesday, wednesday], false]]);
  const next = { times: [tuesday, wednesday], minutes: 30, zone: "UTC" };
  await offers.keep.handler(w.ctx(), { contactId: "buyer", offer: next, body: offerLines(next) });
  assert.deepEqual(await open(), [[[tuesday, wednesday], false]]);
  const [{ _id: offerId }] = w.db.rows("meetingOffers"), take = (startAt: number) => offers.take.handler(w.ctx(), { offerId, startAt });
  await take(tuesday);
  await take(tuesday);
  await assert.rejects(take(wednesday), /already taken/);
});

/** Ada's mailbox with Sam's reply waiting in it: what each email or draft she writes was posted as, by the id it continues. */
async function answering(o: { mails?: unknown[] | Error; refuse?: string; subject?: string; accountId?: string; action?: "sendToContact" | "draftToContact"; from?: string | null; /** A colleague of theirs answered later, under the same subject. */ colleague?: boolean; /** The reply the message box shows. */ reply?: string | { messageId: string; from: string } | null; /** They wrote again since, to the second mailbox. */ again?: boolean; /** An own mailbox, not one linked through Unipile. */ own?: boolean; /** Tried before a person is asked to approve it. */ rehearse?: boolean } = {}) {
  const posts: Array<string | null> = [], asked: string[] = [];
  const post = async (_account: string, { replyTo = null }: { replyTo?: string | null }) => {
    posts.push(replyTo);
    if (replyTo && o.refuse) throw new (M["lib/linkedin/unipile.ts"] as unknown as { UnipileError: new (status: number, type: string) => Error }).UnipileError(422, o.refuse);
    return { providerId: "sent", draftId: "draft" };
  };
  const client = { sendEmail: post, createDraft: post, emailsById: async (_account: string, id: string) => { asked.push(id); if (o.mails instanceof Error) throw o.mails; return o.mails ?? [mailOf("theirs", "sam@buyer.example")]; } };
  const ada = { _id: "ada", orgId: "o", email: "ada@acme.example", name: "Ada", role: "rep", isActive: true };
  const M = loadConvex(["emailActions.ts", "emailAccounts.ts", "lib/linkedin/unipile.ts"], {
    "lib.ts": (real) => ({ ...real, requireUser: async () => ada, getCurrentUser: async () => ada }),
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: "o", userId: "ada", access: undefined }), callerClient: () => ({ getContact: async () => ({ id: "sam", fullName: "Sam", email: "sam@buyer.example" }), listRegister: async () => ({ rows: [{ id: "sam", values: { email: "sam@buyer.example", additionalEmails: ["sam@home.example"] } }] }) }) }),
    "linkedinActions.ts": (real) => ({ ...real, convexSiteUrl: () => "https://canon.example" }),
    "lib/email/transport.ts": () => ({ mailTransport: () => client }),
  });
  const box = (id: string, address: string) => ({ _id: id, userId: "ada", orgId: "o", status: "ok", address, unipileAccountId: `${o.own ? "own" : "uni"}-${id}` });
  const db = memoryDb({
    organizations: [{ _id: "o" }], users: [ada], emailAccounts: [box("mail", "ada@acme.example"), box("second", "ada@second.example")],
    notifications: [{ _id: "n", userId: "ada", orgId: "o", kind: "reply", at: 1, reply: { state: "waiting", contactId: "sam", messageId: "r1@buyer.example", subject: "Re: Pilot", inbox: "ada@acme.example", receivedAt: 1, ...(o.from === null ? {} : { from: o.from ?? "sam@buyer.example" }) } },
      ...(o.colleague ? [{ _id: "later", userId: "ada", orgId: "o", kind: "reply", at: 2, reply: { state: "waiting", contactId: "sam", messageId: "r2@buyer.example", subject: "Re: Pilot", inbox: "ada@acme.example", receivedAt: 2, from: "kim@buyer.example", colleagues: [{ how: "wrote", address: "kim@buyer.example" }] } }] : []),
      ...(o.again ? [{ _id: "again", userId: "ada", orgId: "o", kind: "reply", at: 3, reply: { state: "waiting", contactId: "sam", messageId: "r3@buyer.example", subject: "Re: Pilot", inbox: "ada@second.example", receivedAt: 3, from: "sam@buyer.example" } }] : [])],
  });
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => undefined } };
  const run = (ref: unknown, args: unknown) => M["emailAccounts.ts"][String(ref).split(".").pop()!].handler(ctx, args);
  if (o.rehearse) {
    const changes: string[] = [];
    // The real rollback is Convex's: here the change itself is left out.
    const runMutation = async (_ref: unknown, { fn }: { fn: string }) => { changes.push(fn); throw rehearsed({}); };
    const error = await M["emailActions.ts"].sendToContact.handler({ runQuery: run, runMutation, storage: {} }, { accountId: "mail", contactId: "sam", subject: o.subject ?? "Re: Pilot", body: "Here it is.", rehearse: true }).then(() => null, (e: unknown) => e);
    return [rehearsalOf(error) ? "would run" : (error as { data?: unknown }).data, posts, changes.length] as const;
  }
  const { threaded } = await M["emailActions.ts"][o.action ?? "sendToContact"].handler({ runQuery: run, runMutation: run, storage: {} }, { accountId: o.accountId ?? "mail", contactId: "sam", subject: o.subject ?? "Re: Pilot", body: "Here it is.", ...("reply" in o ? { reply: o.reply } : {}) });
  return [threaded, posts, asked.length];
}
const mailOf = (id: string, from: string) => ({ id: `u-${id}`, provider_id: id, message_id: "<r1@buyer.example>", date: "2026-12-01T10:00:00Z", role: "inbox", folders: ["INBOX"], subject: "Re: Pilot", from_attendee: { identifier: from }, to_attendees: [{ identifier: "ada@acme.example" }], body_plain: "Send me something." });

test("an email tried before a person is asked says why it can't go, and never goes", async () => {
  assert.deepEqual(await answering({ rehearse: true }), ["would run", [], 1]);
  assert.deepEqual(await answering({ rehearse: true, subject: " " }), ["Write a subject.", [], 0]);
});

test("an answer goes on in the thread of the buyer's email as the mailbox has it now, and once as a new email when it can't", async () => {
  // Anyone who was on an email can send another under its Message-ID: only the one its writer sent is continued.
  const spoof = mailOf("spoof", "kim@buyer.example");
  assert.deepEqual(await answering({ mails: [spoof, mailOf("theirs", "sam@buyer.example")] }), [true, ["theirs"], 1]);
  assert.deepEqual(await answering({ action: "draftToContact" }), [true, ["theirs"], 1]);
  // A colleague who wrote in their place, or another address of theirs.
  assert.deepEqual(await answering({ mails: [mailOf("theirs", "sam@home.example")], from: "sam@home.example" }), [true, ["theirs"], 1]);
  // An old notice doesn't say which address of theirs it was.
  assert.deepEqual(await answering({ mails: [spoof, mailOf("theirs", "sam@home.example")], from: null }), [true, ["theirs"], 1]);
  // What they wrote is what the box shows, so a colleague's later email doesn't take its place.
  assert.deepEqual(await answering({ own: true, colleague: true }), [true, ["r1@buyer.example"], 0]);
  // The box says which reply it shows: that one and no other is answered, and only a reply of this person's.
  assert.deepEqual([await answering({ again: true, reply: "n" }), await answering({ again: true, reply: "again" })], [[true, ["theirs"], 1], [false, [null], 0]]);
  assert.deepEqual([await answering({ reply: null }), await answering({ colleague: true, reply: "later" })], [[false, [null], 0], [false, [null], 0]]);
  // An email of a thread they picked, their own too: from its writer, with this person on it and under its subject, else a new email.
  const picked = (from: string) => ({ messageId: "r1@buyer.example", from }), ours = { ...mailOf("ours", "ada@acme.example"), role: "sent", folders: ["SENT"], to_attendees: [{ identifier: "sam@home.example" }] };
  assert.deepEqual(await answering({ mails: [spoof, mailOf("theirs", "sam@home.example")], reply: picked("sam@home.example") }), [true, ["theirs"], 1]);
  assert.deepEqual(await answering({ mails: [spoof, ours], reply: picked("ada@acme.example") }), [true, ["ours"], 1]);
  assert.deepEqual(await answering({ mails: [spoof], reply: picked("kim@buyer.example") }), [false, [null], 1]);
  assert.deepEqual(await answering({ mails: [ours], reply: picked("ada@acme.example"), subject: "Prices" }), [false, [null], 1]);
  assert.deepEqual(await answering({ own: true, reply: picked("ada@acme.example") }), [true, ["r1@buyer.example"], 0]);
  // An agent shows none: it answers the latest.
  assert.deepEqual([await answering({ again: true }), await answering({ again: true, accountId: "second" })], [[false, [null], 0], [true, ["theirs"], 1]]);
  for (const mails of [[], [spoof], new Error("no answer")]) assert.deepEqual(await answering({ mails }), [false, [null], 1]);
  assert.deepEqual(await answering({ refuse: "errors/parent_mail_not_found" }), [false, ["theirs", null], 1]);
  await assert.rejects(answering({ refuse: "errors/invalid_recipient" }), /rejected/);
  // An own mailbox continues by the Message-ID itself, with nothing to look up.
  assert.deepEqual([await answering({ own: true }), await answering({ own: true, action: "draftToContact" })], [[true, ["r1@buyer.example"], 0], [true, ["r1@buyer.example"], 0]]);
  assert.deepEqual([await answering({ subject: "Prices" }), await answering({ accountId: "second" })], [[false, [null], 0], [false, [null], 0]]);
});

test("a file goes to a person without a deal, from whoever attached it for them, and nobody who can't see them opens it", async () => {
  const w = dealMail(), accounts = w.M["emailAccounts.ts"], emails = w.M["dealEmails.ts"];
  await w.db.insert("emailFiles", { _id: "guide", orgId: "o", userId: "ada", contactId: "buyer", storageId: "bytes-guide", name: "guide.pdf", bytes: 10, at: 1 });
  w.stored.add("bytes-guide");
  const send = (contactId: string, files: string[]) => accounts.claimSend.handler(w.ctx(), { userId: "ada", orgId: "o", accountId: "mail", contactId, to: "sam@buyer.example", subject: "Re: Pilot", body: "Here it is.", cc: [], onDeal: { cc: [], files, body: "Here it is." } });
  const refused = async (sending: Promise<unknown>, why: RegExp) => { const before = w.db.checkpoint(); await assert.rejects(sending, why); w.db.rollback(before); };
  // Attached for one person, or on a deal, it goes nowhere else.
  await refused(send("someone", ["guide"]), /no longer here/);
  await refused(send("buyer", ["proposal"]), /no longer here/);
  await refused(w.claim({ files: ["guide"] }), /no longer here/);

  const first = await send("buyer", ["guide"]);
  await accounts.finishSend.handler(w.ctx(), { sendId: first.sendId, ok: false, unconfirmed: true, body: "Here it is." });
  await refused(send("buyer", []), /never confirmed/);
  const open = (name: string) => emails.unconfirmed.handler(w.ctx(name), { contactId: "buyer" });
  assert.deepEqual([(await open("ada")).length, (await open("bob")).length], [1, 0]);
  // For a role that sees only its own people, their record service says whether this is one of them.
  const { rules } = w.db.rows("rolePermissions")[0] as unknown as { rules: unknown[] };
  await w.db.patch("rules", { rules: [...rules, { object: "contact", visibility: "own", unowned: false }] });
  assert.equal(await open("ada"), null);
  const admitted = async (ids: string[]) => { const { pending, value } = await emails.unconfirmedFor.handler(w.ctx(), { contactId: "buyer", admitted: ids }); return [pending.length, value.length]; };
  const { pending: [sight] } = await emails.unconfirmedFor.handler(w.ctx(), { contactId: "buyer", admitted: [] });
  assert.deepEqual([await admitted([]), await admitted([sight.recordId])], [[1, 0], [0, 1]]);
  await w.db.patch("rules", { rules });

  const { draft } = await emails.settle.handler(w.ctx(), { sendId: first.sendId, went: false });
  assert.equal(draft.files[0].name, "guide.pdf");

  // Attached for someone merged into them since, it goes to them, and is theirs also once the merge is undone.
  await w.db.patch("guide", { contactId: "old" });
  for (const [id, more] of [["old", { mergedInto: "sbuyer" }], ["buyer", {}]] as const) await w.db.insert("canonEntities", { _id: `s${id}`, orgId: "o", entityType: "contact", projectionTable: "recordContacts", projectionId: id, ...more });
  const second = await send("buyer", ["guide"]);
  await w.db.patch("sold", { mergedInto: undefined });
  await accounts.finishSend.handler(w.ctx(), { sendId: second.sendId, ok: true, body: "Here it is." });
  const { event } = JSON.parse(JSON.stringify(w.db.rows("observations").at(-1)!.body));
  assert.deepEqual([event.dealId, event.files], [undefined, [{ id: "guide", name: "guide.pdf", bytes: 10 }]]);
  // The caller's own client says whether they see the person it went to.
  const asks = async (who: string, orgId = "o") => (await emails.fileFor.handler(w.ctx(who), { orgId, userId: who, fileId: "guide" }))?.contactId;
  assert.deepEqual([await asks("bob"), await asks("eve", "other")], ["buyer", undefined]);
  await w.M["observations.ts"].eraseContact.handler(w.ctx(), { orgId: "o", contactId: "buyer" });
  assert.equal(w.stored.has("bytes-guide"), false);
});

test("an email on a deal takes its copies and files from the deal alone, each file once", () => {
  const { copiesOf } = loadConvex(["lib/email/deal.ts"])["lib/email/deal.ts"] as unknown as typeof import("../convex/lib/email/deal.ts");
  assert.deepEqual(structuredClone(copiesOf({ cc: ["a@x.example"], files: ["f"], deal: { files: ["g", "g"] } })), { cc: [], files: ["g"] });
  assert.deepEqual(structuredClone(copiesOf({ cc: ["a@x.example"], files: ["f"] })), { cc: ["a@x.example"], files: ["f"] });
});
