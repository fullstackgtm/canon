/** A mailbox signed in to with Google or Microsoft (convex/mailboxSignIn.ts): whose sign-in it is, the tokens' life, the send that may have gone, and that no email is lost however it is read. */
import assert from "node:assert/strict";
import test from "node:test";
import { GRAPH_PLACE, graphWire } from "../convex/lib/email/graphWire.ts";
import { parseMime } from "../convex/lib/emailLog/mime.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { googleStandIn } from "./googleStandIn.ts";
import { microsoftStandIn } from "./microsoftStandIn.ts";

const FILES = ["emailAccounts.ts", "ownMailbox.ts", "ownMailboxActions.ts", "mailboxSignIn.ts", "mailboxSignInActions.ts"] as const;
const SITE = "https://crm.acme.example";

const STAND_INS = { google: googleStandIn, microsoft: microsoftStandIn };
type Provider = keyof typeof STAND_INS;
const tableOf = { google: "googleMailApps", microsoft: "microsoftApps" } as const;

/** An install whose member Riley may set the app up, talking to a stand-in for Google or Microsoft. */
function install<P extends Provider>(provider: P) {
  const there = STAND_INS[provider]() as ReturnType<(typeof STAND_INS)[P]>;
  Object.assign(process.env, { APP_ENVIRONMENT: "selfhost", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), SITE_URL: SITE });
  const modules = loadConvex(FILES, {
    "lib.ts": (real) => ({ ...real, requireUser: async (ctx: any) => ctx.user, getCurrentUser: async (ctx: any) => ctx.user, requireCap: async (ctx: any) => ctx.user }),
  }, { fetch: (url: string, init: RequestInit) => there.answer(url, init), Buffer, URLSearchParams, setTimeout: (run: () => void) => setTimeout(run, 20) });
  const riley = { _id: "users:riley", orgId: "organizations:o", name: "Riley", email: "riley@acme.example", role: "admin", isActive: true };
  const sam = { ...riley, _id: "users:sam", name: "Sam", email: "sam@acme.example" };
  const db = memoryDb({ users: [riley, sam] });
  const ctx: any = { db, user: riley, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => undefined }, storage: { get: async () => null } };
  const run = (ref: unknown, args: unknown) => { const [, file, name] = String(ref).split("."); return modules[`${file}.ts`][name].handler(ctx, args); };
  Object.assign(ctx, { runQuery: run, runMutation: run, runAction: run });
  const call = (name: string, args: unknown = {}): any => run(`internal.${name}`, args);
  const setUp = (clientSecret = there.secret) => call("mailboxSignInActions.saveApp", { provider, clientId: there.clientId, clientSecret, ...("tenantId" in there ? { directory: { tenantId: there.tenantId, personal: false } } : {}) });
  const link = async (address?: string) => {
    const url = new URL((await call("mailboxSignInActions.startLink", { provider, ...(address ? { address } : {}) })).url);
    return { provider, state: url.searchParams.get("state")!, code: there.accept(url) };
  };
  const credentials = (): any => db.rows("mailboxCredentials")[0];
  const account = (): any => db.rows("emailAccounts")[0];
  const email = (over = {}) => ({ accountId: account().unipileAccountId, to: { address: "sam@atlas.example" }, subject: "Hi", html: "<p>Hello</p>", replyTo: null, cc: [], files: [], ...over });
  return { there, ctx, db, riley, sam, call, setUp, link, credentials, account, email };
}

for (const provider of ["google", "microsoft"] as const) test(`a sign-in with ${provider} links the mailbox of whoever started it, once, and nothing about it reaches a browser`, async () => {
  const { there, ctx, db, sam, riley, call, setUp, link, credentials, account } = install(provider);
  assert.equal((await setUp("wrong")).field, "secret");
  assert.deepEqual({ ...await setUp() }, { ok: true });

  const begun = await link();
  // Someone else, and the same person in another workspace, can't finish it, and don't use it up. Nor does it end at the other provider.
  for (const other of [sam, { ...riley, orgId: "organizations:other" }]) {
    ctx.user = other;
    assert.equal((await call("mailboxSignInActions.finishLink", begun)).why, "ended");
  }
  ctx.user = riley;
  assert.equal((await call("mailboxSignInActions.finishLink", { ...begun, provider: provider === "google" ? "microsoft" : "google" })).why, "ended");
  assert.equal((await call("mailboxSignInActions.finishLink", begun)).why, null);
  assert.equal((await call("mailboxSignInActions.finishLink", begun)).why, "ended");
  assert.deepEqual([account().provider, account().address, account().status, credentials().signIn], [provider, "riley@acme.example", "ok", provider]);
  assert.equal(there.mails.length, 1);

  const kept = JSON.stringify([credentials(), db.rows(tableOf[provider])]);
  for (const secret of [...there.access, ...there.refresh, there.secret]) assert.ok(!kept.includes(secret));
  const seen = JSON.stringify([await call("emailAccounts.mine"), await call("mailboxSignIn.setup", { provider })]);
  assert.ok(![credentials().password, credentials().access.token, (db.rows(tableOf[provider])[0] as any).clientSecret].some((sealed) => seen.includes(sealed)));

  // Linked again, it has to be the same mailbox. One unlinked while its owner was signing in stays unlinked.
  there.address = "someone.else@acme.example";
  assert.equal((await call("mailboxSignInActions.finishLink", await link("riley@acme.example"))).why, "other_mailbox");
  there.address = "riley@acme.example";
  const late = await link("riley@acme.example");
  await new Promise((resolve) => setTimeout(resolve, 2));
  await call("emailAccounts.disconnect", { accountId: account()._id });
  assert.equal((await call("mailboxSignInActions.finishLink", late)).why, "unlinked");
  assert.deepEqual(db.rows("mailboxCredentials"), []);
});

for (const provider of ["google", "microsoft"] as const) test(`a person's emails read from ${provider} say which conversation it keeps each in`, async () => {
  const { there, call, setUp, link, account } = install(provider);
  await setUp();
  await call("mailboxSignInActions.finishLink", await link());
  const pilot = there.deliver("Sam <sam@atlas.example>", "Pilot", "Is the pilot on?"), renewal = there.deliver("Sam <sam@atlas.example>", "Renewal", "Another matter", { inReplyTo: pilot.messageId });
  // The mailbox keeps the second apart, though it names the first.
  if ("threadId" in renewal) renewal.threadId = renewal.id;
  const got = await call("ownMailboxActions.withPerson", { accountId: account().unipileAccountId, addresses: ["sam@atlas.example"], limit: 30 });
  const mails = (got.value ?? got) as Array<{ message_id: string; thread_id?: string }>, threadOf = (m: { messageId: string }) => mails.find((x) => x.message_id.includes(m.messageId))?.thread_id;
  assert.deepEqual([threadOf(pilot), threadOf(renewal)], [pilot.id, renewal.id]);
});

test("a token that ran out is renewed and kept, also by two reads at once, and a refusal says who can fix it", async () => {
  const { there: microsoft, ctx, riley, call, setUp, link, db, credentials, account } = install("microsoft");
  await setUp();
  await call("mailboxSignInActions.finishLink", await link());
  const read = () => call("ownMailboxActions.fresh", { accountId: account().unipileAccountId });
  const expire = () => { microsoft.access.clear(); return db.patch(credentials()._id, { access: { ...credentials().access, until: 0 } }); };

  await expire();
  const first = credentials().password;
  assert.deepEqual((await Promise.all([read(), read()])).map((r) => r.ok), [true, true]);
  assert.notEqual(credentials().password, first);
  // Microsoft may end a token as soon as it was traded: whichever read comes second takes what the first one stored.
  await expire();
  const used = credentials().password;
  const answer = microsoft.answer;
  microsoft.answer = async function (url, init) {
    const out = await answer.call(this, url, init);
    const spent = new URLSearchParams(String(init?.body)).get("refresh_token");
    if (spent && out.ok) microsoft.refresh.delete(spent);
    return out;
  };
  assert.deepEqual((await Promise.all([read(), read()])).map((r) => r.ok), [true, true]);
  assert.notEqual(credentials().password, used);
  await expire();
  assert.equal((await read()).ok, true);

  // The install's secret ran out: no member has to sign in again, and a new one lets the mailbox read at once.
  await expire();
  microsoft.secret = "a-newer-secret";
  assert.equal((await read()).problem, "app");
  await db.patch(credentials()._id, { failures: 1, nextAt: Infinity });
  await setUp();
  assert.ok(credentials().nextAt <= Date.now());
  assert.equal((await read()).ok, true);

  // Removed, the app stops every mailbox at once, also with a token that would last. Back again, its owner is told to sign in.
  await call("mailboxSignIn.removeApp", { provider: "microsoft" });
  const stops = async () => {
    const { problem, host } = await read();
    await call("ownMailbox.checked", { accountId: account().unipileAccountId, linkedAt: credentials().linkedAt, problem, host });
    // What a screen asks of its owner: null is to link it again.
    const fix = async (role: string) => { ctx.user = { ...riley, role }; return (await call("emailAccounts.mine")).accounts[0].fix; };
    return [problem, account().status, await fix("rep"), await fix("admin")];
  };
  assert.deepEqual(await stops(), ["app", "credentials", "admin", "app"]);
  const { statusReason } = account(), signedIn = [...microsoft.refresh];
  await setUp();
  await expire();
  microsoft.refresh.clear();
  assert.deepEqual(await stops(), ["signin", "credentials", null, null]);
  assert.notEqual(account().statusReason, statusReason);
  signedIn.forEach((t) => microsoft.refresh.add(t));
  assert.equal((await read()).ok, true);
  // The app is replaced while a token is on its way from the one before: that token is neither used nor good later.
  await expire();
  const through = microsoft.answer, { clientId } = db.rows("microsoftApps")[0] as any;
  const appIs = (id: string) => db.patch(db.rows("microsoftApps")[0]._id, { clientId: id });
  microsoft.answer = async function (url, init) { const out = await through.call(this, url, init); if (url.includes("/token")) await appIs("another"); return out; };
  assert.equal((await read()).problem, "app");
  microsoft.answer = through;
  assert.equal((await call("ownMailbox.connection", { accountId: account().unipileAccountId })).access, null);
  await appIs(clientId);
  assert.equal((await read()).ok, true);
  // Its owner took Canon's access away.
  await expire();
  microsoft.refresh.clear();
  assert.equal((await read()).problem, "signin");
});

test("a send Microsoft never confirmed is made once, and found in Sent by its own id even under a new Message-ID", async () => {
  const { there: microsoft, call, setUp, link, db, account, email } = install("microsoft");
  await setUp();
  await call("mailboxSignInActions.finishLink", await link());
  const claim = { userId: "users:riley", orgId: "organizations:o", accountId: account()._id, contactId: "c", to: "sam@atlas.example", subject: "Hi", body: "Hello" };
  const { sendId } = await call("emailAccounts.claimSend", claim);
  Object.assign(microsoft, { renames: true, sending: "silent", asked: [] });
  assert.equal((await call("ownMailboxActions.send", { key: sendId, ...email() })).problem, "unconfirmed");
  assert.equal(microsoft.asked.filter((a) => a.endsWith("/send")).length, 1);
  await call("emailAccounts.finishSend", { sendId, ok: false, unconfirmed: true, body: "Hello" });
  await assert.rejects(call("emailAccounts.claimSend", claim), /may have gone out/);

  const { sent } = (await call("ownMailboxActions.fresh", { accountId: account().unipileAccountId })).value;
  // The test email went in the same second, so either may come first.
  const { mail, at } = sent.mails.find((m: any) => m.mail.message_id.endsWith("@prod.outlook.example"));
  await call("ownMailbox.settle", { accountId: account().unipileAccountId, messageId: mail.message_id, body: mail.body_plain, draft: { id: mail.id, at } });
  assert.equal((await db.get(sendId))?.state, "sent");

  // Refused, it is known not to have gone, and leaves no draft behind.
  const other = await call("emailAccounts.claimSend", { ...claim, subject: "Again" });
  microsoft.sending = 403;
  assert.equal((await call("ownMailboxActions.send", { key: other.sendId, ...email({ subject: "Again" }) })).problem, "blocked");
  assert.equal(microsoft.mails.filter((m) => m.folder === "drafts").length, 0);
});

test("a person's own notice goes through Microsoft to themselves, linking says so, and Canon doesn't read it back", async (t) => {
  const before = process.env.CONVEX_SITE_URL;
  process.env.CONVEX_SITE_URL = SITE;
  t.after(() => { if (before === undefined) delete process.env.CONVEX_SITE_URL; else process.env.CONVEX_SITE_URL = before; });
  const { there: microsoft, call, setUp, link, account } = install("microsoft");
  await setUp();
  await call("mailboxSignInActions.finishLink", await link());
  const mimes = () => microsoft.mails.map((m) => parseMime(Buffer.from(m.mime, "latin1"), {}));
  assert.match(mimes()[0].text, /your own reminders/);
  // Exchange may give it another Message-ID on its way.
  microsoft.renames = true;
  assert.equal((await call("ownMailboxActions.sendNotice", { accountId: account().unipileAccountId, key: "k", subject: "1 task is due today", text: "Finish it." })).ok, true);
  const notice = microsoft.mails[1];
  assert.deepEqual(mimes()[1].to.map((a) => a.email), ["riley@acme.example"]);
  microsoft.file("inbox", notice.mime, notice.messageId);
  microsoft.deliver("jane@atlas.example", "Yes", "Hello");
  const { inbox, sent } = (await call("ownMailboxActions.fresh", { accountId: account().unipileAccountId })).value;
  const subjects = (read: any): string[] => [...read.mails].flatMap((m) => m.mail ? [m.mail.subject] : []);
  assert.deepEqual(subjects(inbox), ["Yes"]);
  assert.ok(!subjects(sent).includes("1 task is due today"));

  microsoft.sending = 403;
  assert.equal((await call("ownMailboxActions.sendNotice", { accountId: account().unipileAccountId, key: "k2", subject: "Another", text: "Finish it." })).problem, "blocked");
  assert.equal(account().status, "credentials");
});

test("a folder at Microsoft is read to its end without losing an email, however many share a second and wherever a read stops", async () => {
  const microsoft = microsoftStandIn(), realFetch = globalThis.fetch, start = Date.UTC(2026, 10, 3);
  microsoft.access.add("t");
  // Runs of 1 to 9 emails in the same second, two seconds apart: 45 in all.
  for (let run = 1; run <= 9; run++) for (let i = 0; i < run; i++) microsoft.deliver("jane@atlas.example", `${run}.${i}`, "Hello", { at: start + run * 2_000 });
  globalThis.fetch = ((url: string, init: RequestInit) => microsoft.answer(url, init)) as typeof fetch;
  try {
    const wire = graphWire({ accountId: "own-1", address: "riley@acme.example", name: null, token: async () => "t" });
    for (const limit of [1, 4, 7, 100]) for (const stopAfter of [1, 3, Infinity]) {
      let place = { uidValidity: GRAPH_PLACE, lastUid: start }, reads = 0;
      const seen: string[] = [];
      for (let more = true; more;) {
        const { inbox } = await wire.fresh({ inbox: place, sent: null, since: start }, limit);
        assert.ok(++reads < 100, "every read gets further");
        // As ownMailbox.check moves on: one email at a time, and no further than where it stopped.
        for (const m of inbox.mails.slice(0, stopAfter)) { seen.push(m.mail!.subject); place = { ...place, lastUid: m.uid }; }
        more = inbox.more || inbox.mails.length > stopAfter;
      }
      assert.deepEqual([seen.length, new Set(seen).size], [45, 45], `limit ${limit}, stopping after ${stopAfter}`);
    }
    // More than a read's worth just came, and then one that bears an earlier time than those already read.
    const now = Math.floor(Date.now() / 1_000) * 1_000;
    for (let i = 0; i < 12; i++) microsoft.deliver("jane@atlas.example", `new.${i}`, "Hello", { at: now - 60_000 + i * 2_000 });
    const from = { uidValidity: GRAPH_PLACE, lastUid: now - 10 * 60_000 };
    const first = (await wire.fresh({ inbox: from, sent: null, since: start }, 4)).inbox;
    assert.deepEqual([first.mails.length, first.more], [12, false]);
    microsoft.deliver("jane@atlas.example", "late", "Hello", { at: now - 90_000 });
    const second = (await wire.fresh({ inbox: { ...from, lastUid: first.mails.at(-1)!.uid }, sent: null, since: start }, 4)).inbox;
    assert.ok(second.mails.some((m) => m.mail!.subject === "late"));
    microsoft.mails.splice(45);
    // Pages of past mail, newest first, go on from a second in the same way.
    const past: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await wire.past({ afterMs: start, limit: 4, ...(cursor ? { cursor } : {}) });
      past.push(...page.items.map((m) => m.subject));
      cursor = page.cursor ?? undefined;
    } while (cursor);
    assert.deepEqual([past.length, new Set(past).size], [45, 45]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a Google sign-in that can't hold a mailbox up links nothing, and one that can is renewed until its owner ends it", async () => {
  const { there: google, call, setUp, link, db, credentials, account } = install("google");
  await setUp();
  const finish = async () => (await call("mailboxSignInActions.finishLink", await link())).why;
  const all = google.scopes;
  // One of the two permissions left unticked, or an app in testing, whose sign-ins end in a week.
  for (const scopes of [all.slice(0, 1), all.slice(1)]) assert.equal(await finish.call(Object.assign(google, { scopes })), "partly");
  Object.assign(google, { scopes: all, endsIn: 604_799 });
  assert.equal(await finish(), "short");
  assert.deepEqual([db.rows("mailboxCredentials").length, google.mails.length], [0, 0]);
  google.endsIn = null;
  assert.equal(await finish(), null);

  const read = () => call("ownMailboxActions.fresh", { accountId: account().unipileAccountId });
  const expire = () => { google.access.clear(); return db.patch(credentials()._id, { access: { ...credentials().access, until: 0 } }); };
  // A renewal brings no new way in: the one Canon has stays.
  for (let i = 0; i < 2; i++) { await expire(); assert.equal((await read()).ok, true); }
  // Turned away for asking too fast, a read asks again. An administrator who blocks the app is told apart from its owner who took it back.
  google.limited = 2;
  assert.equal((await read()).ok, true);
  google.stopped = { status: 403, reason: "accessNotConfigured" };
  assert.equal((await read()).problem, "api_off");
  google.stopped = null;
  await expire();
  google.refresh.clear();
  assert.equal((await read()).problem, "signin");
});

test("a send Google never confirmed is made once, and found in Sent under the Message-ID Google gave it, which answers then name", async () => {
  const { there: google, call, setUp, link, db, account, email } = install("google");
  await setUp();
  await call("mailboxSignInActions.finishLink", await link());
  const claim = { userId: "users:riley", orgId: "organizations:o", accountId: account()._id, contactId: "c", to: "sam@atlas.example", subject: "Hi", body: "Hello" };
  const { sendId } = await call("emailAccounts.claimSend", claim);
  Object.assign(google, { renames: true, sending: "silent", asked: [] });
  assert.equal((await call("ownMailboxActions.send", { key: sendId, ...email() })).problem, "unconfirmed");
  assert.equal(google.asked.filter((a) => a === "POST /messages/send").length, 1);
  await call("emailAccounts.finishSend", { sendId, ok: false, unconfirmed: true, body: "Hello" });
  await assert.rejects(call("emailAccounts.claimSend", claim), /may have gone out/);

  const { sent } = (await call("ownMailboxActions.fresh", { accountId: account().unipileAccountId })).value;
  const [{ mail }] = sent.mails.slice(-1);
  assert.match(mail.message_id, /@mail\.gmail\.com$/);
  await call("ownMailbox.settle", { accountId: account().unipileAccountId, messageId: mail.message_id, canonId: mail.canon_id, body: mail.body_plain });
  assert.deepEqual([(await db.get(sendId))?.state, (await db.get(sendId))?.providerId], ["sent", mail.message_id]);

  // Confirmed, the id it went under is known at once, and an answer to the buyer joins their thread.
  google.sending = "ok";
  const asked = google.deliver("sam@atlas.example", "Re: Hi", "When?", { inReplyTo: google.mails.at(-1)!.messageId });
  const other = await call("emailAccounts.claimSend", { ...claim, subject: "Re: Hi" });
  const went = await call("ownMailboxActions.send", { key: other.sendId, ...email({ subject: "Re: Hi", replyTo: asked.messageId }) });
  assert.deepEqual([went.value.providerId, google.mails.at(-1)!.threadId], [google.mails.at(-1)!.messageId, asked.threadId]);
  google.sending = 403;
  assert.equal((await call("ownMailboxActions.send", { key: other.sendId, ...email({ subject: "Third" }) })).problem, "blocked");
});

test("a Gmail folder is read to its end without losing an email, also after Google forgot where Canon was", async () => {
  const google = googleStandIn(), start = Date.UTC(2026, 10, 3);
  google.access.add("t");
  const { "lib/email/gmailWire.ts": { gmailWire, timePlace } } = loadConvex(["lib/email/gmailWire.ts"], {}, { fetch: (url: string, init: RequestInit) => google.answer(url, init), Buffer, URLSearchParams, setTimeout: (run: () => void) => setTimeout(run, 0) }) as any;
  const wire = gmailWire({ accountId: "own-1", address: "riley@acme.example", name: null, token: async () => "t" });
  const begin = (await wire.places()).inbox;
  // Runs of 1 to 9 emails that came at once, two seconds apart: 45 in all.
  for (let run = 1; run <= 9; run++) google.together(() => { for (let i = 0; i < run; i++) google.deliver("jane@atlas.example", `${run}.${i}`, "Hello", { at: start + run * 2_000 }); });
  const readAll = async (from: any, limit: number, stopAfter: number) => {
    let place = from, reads = 0;
    const seen: string[] = [];
    for (let more = true; more;) {
      const { inbox } = await wire.fresh({ inbox: place, sent: null, since: start }, limit);
      assert.ok(++reads < 100, "every read gets further");
      // As ownMailbox.check moves on: one email at a time, and no further than where it stopped.
      place = inbox.place;
      for (const m of inbox.mails.slice(0, stopAfter)) { if (m.mail) seen.push(m.mail.subject); place = { ...place, lastUid: m.uid }; }
      more = inbox.more || inbox.mails.length > stopAfter;
    }
    return { seen, place };
  };
  const byTime = timePlace(start);
  for (const from of [begin, byTime]) for (const limit of [1, 4, 100]) for (const stopAfter of [1, 3, Infinity]) {
    const { seen } = await readAll(from, limit, stopAfter);
    assert.deepEqual([seen.length, new Set(seen).size], [45, 45], `${from.uidValidity}, limit ${limit}, stopping after ${stopAfter}`);
  }
  // Read to its end, only what is new comes: one taken out of spam too, and nothing its owner deleted.
  const { place } = await readAll(byTime, 100, Infinity);
  const end = (await wire.fresh({ inbox: place, sent: null, since: start }, 100)).inbox.place;
  const spam = google.deliver("jane@atlas.example", "from spam", "Hello", { label: "SPAM" });
  google.move(google.deliver("jane@atlas.example", "deleted", "Hello"), ["TRASH"]);
  google.move(spam, ["INBOX"]);
  assert.deepEqual((await readAll(end, 100, Infinity)).seen, ["from spam"]);
  // Away for weeks: Google no longer knows the place, and the folder is read by time.
  google.forgets = Infinity;
  assert.equal((await readAll(end, 100, Infinity)).seen.length, 46);
  const past: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await wire.past({ afterMs: start, limit: 4, ...(cursor ? { cursor } : {}) });
    past.push(...page.items.map((m: any) => m.subject));
    cursor = page.cursor ?? undefined;
  } while (cursor);
  assert.deepEqual([past.length, new Set(past).size], [46, 46]);
});

test("a mailbox linked before sign-ins were told apart reads on as it was, and one moved from an app password to Google misses nothing", async () => {
  const { there: google, call, setUp, link, db, riley, credentials, account } = install("google");
  await setUp();
  const own = { orgId: riley.orgId, userId: riley._id, address: "riley@acme.example", name: "Riley", password: "sealed", startedAt: Date.now() };
  await call("ownMailbox.save", { ...own, imapHost: "imap.gmail.com", smtpHost: "smtp.gmail.com", smtpPort: 465, place: { uidValidity: "7", lastUid: 40 }, sent: { uidValidity: "8", lastUid: 9 } });
  const connection = () => call("ownMailbox.connection", { accountId: account().unipileAccountId });
  assert.deepEqual([account().provider, (await connection()).signIn, (await connection()).servers.imapHost], ["google", null, "imap.gmail.com"]);
  // What came after the last read over IMAP.
  google.deliver("jane@atlas.example", "In between", "Hello", { at: Date.now() - 60_000 });
  const before = account()._id;
  assert.equal((await call("mailboxSignInActions.finishLink", await link("riley@acme.example"))).why, null);
  assert.deepEqual([account()._id, db.rows("emailAccounts").length, credentials().imapHost], [before, 1, undefined]);
  // Also when it is linked once more before that was read.
  assert.equal((await call("mailboxSignInActions.finishLink", await link("riley@acme.example"))).why, null);
  const { inbox } = (await call("ownMailboxActions.fresh", { accountId: account().unipileAccountId })).value;
  assert.deepEqual([...inbox.mails].map((m: any) => m.mail.subject), ["In between"]);
  // Linked again after Google forgot the place, with nothing read since: read from when it was first linked, not from now.
  const day = 86_400_000;
  await db.patch(credentials()._id, { uidValidity: "gmail-history", lastUid: 1_999, linkedAt: Date.now() - 3 * day, since: undefined });
  google.deliver("jane@atlas.example", "While Canon was off", "Hello", { at: Date.now() - 2 * day });
  google.forgets = Infinity;
  assert.equal((await call("mailboxSignInActions.finishLink", await link("riley@acme.example"))).why, null);
  const later = (await call("ownMailboxActions.fresh", { accountId: account().unipileAccountId })).value.inbox;
  assert.ok(later.mails.some((m: any) => m.mail.subject === "While Canon was off"));

  const { signIn: _, ...older } = credentials();
  await db.replace(credentials()._id, older);
  assert.equal((await connection()).signIn, "microsoft");
});
