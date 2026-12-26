import assert from "node:assert/strict";
import test from "node:test";
import { offerLines } from "../convex/lib/calendar/offers.ts";
import { bodyHtml, composeProblem } from "../convex/lib/email/compose.ts";
import { signEmailState, verifyEmailState } from "../convex/lib/email/state.ts";
import { signState } from "../convex/lib/linkedin/state.ts";
import { createUnipileClient, inThread, mailAccountOf } from "../convex/lib/linkedin/unipile.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("only a Google or Microsoft account with a readable address is a mail account", () => {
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
  assert.equal(mailAccountOf({ id: "a3", type: "GOOGLE_OAUTH", name: "no address" }), null);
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
