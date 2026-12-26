/** A mailbox signed in to with Microsoft (convex/microsoftMailbox.ts): whose sign-in it is, the tokens' life, the send that may have gone, and mail that shares a second. */
import assert from "node:assert/strict";
import test from "node:test";
import { graphWire } from "../convex/lib/email/graphWire.ts";
import { parseMime } from "../convex/lib/emailLog/mime.ts";
import { GRAPH_PLACE } from "../convex/lib/email/microsoft.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { microsoftStandIn } from "./microsoftStandIn.ts";

const FILES = ["emailAccounts.ts", "ownMailbox.ts", "ownMailboxActions.ts", "microsoftMailbox.ts", "microsoftMailboxActions.ts"] as const;
const SITE = "https://crm.acme.example";

/** An install whose member Riley may set the app up, talking to a stand-in for Microsoft. */
function install(microsoft = microsoftStandIn()) {
  Object.assign(process.env, { APP_ENVIRONMENT: "selfhost", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), SITE_URL: SITE });
  const modules = loadConvex(FILES, {
    "lib.ts": (real) => ({ ...real, requireUser: async (ctx: any) => ctx.user, getCurrentUser: async (ctx: any) => ctx.user, requireCap: async (ctx: any) => ctx.user }),
  }, { fetch: (url: string, init: RequestInit) => microsoft.answer(url, init), Buffer, URLSearchParams, setTimeout: (run: () => void) => setTimeout(run, 20) });
  const riley = { _id: "users:riley", orgId: "organizations:o", name: "Riley", email: "riley@acme.example", role: "admin", isActive: true };
  const sam = { ...riley, _id: "users:sam", name: "Sam", email: "sam@acme.example" };
  const db = memoryDb({ users: [riley, sam] });
  const ctx: any = { db, user: riley, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => undefined }, storage: { get: async () => null } };
  const run = (ref: unknown, args: unknown) => { const [, file, name] = String(ref).split("."); return modules[`${file}.ts`][name].handler(ctx, args); };
  Object.assign(ctx, { runQuery: run, runMutation: run, runAction: run });
  const call = (name: string, args: unknown = {}): any => run(`internal.${name}`, args);
  const setUp = () => call("microsoftMailboxActions.saveApp", { tenantId: microsoft.tenantId, clientId: microsoft.clientId, clientSecret: microsoft.secret, personal: false });
  const link = async (address?: string) => {
    const url = new URL((await call("microsoftMailboxActions.startLink", address ? { address } : {})).url);
    return { state: url.searchParams.get("state")!, code: microsoft.accept(url) };
  };
  const credentials = (): any => db.rows("mailboxCredentials")[0];
  const account = (): any => db.rows("emailAccounts")[0];
  const email = (over = {}) => ({ accountId: account().unipileAccountId, to: { address: "sam@atlas.example" }, subject: "Hi", html: "<p>Hello</p>", replyTo: null, cc: [], files: [], ...over });
  return { microsoft, ctx, db, riley, sam, call, setUp, link, credentials, account, email };
}

test("a sign-in links the mailbox of whoever started it, once, and nothing about it reaches a browser", async () => {
  const { microsoft, ctx, db, sam, riley, call, setUp, link, credentials, account } = install();
  assert.equal((await call("microsoftMailboxActions.saveApp", { tenantId: microsoft.tenantId, clientId: microsoft.clientId, clientSecret: "wrong", personal: false })).field, "secret");
  assert.deepEqual({ ...await setUp() }, { ok: true });

  const begun = await link();
  // Someone else, and the same person in another workspace, can't finish it, and don't use it up.
  for (const other of [sam, { ...riley, orgId: "organizations:other" }]) {
    ctx.user = other;
    assert.equal((await call("microsoftMailboxActions.finishLink", begun)).why, "ended");
  }
  ctx.user = riley;
  assert.equal((await call("microsoftMailboxActions.finishLink", begun)).why, null);
  assert.equal((await call("microsoftMailboxActions.finishLink", begun)).why, "ended");
  assert.deepEqual([account().provider, account().address, account().status], ["microsoft", "riley@acme.example", "ok"]);
  assert.equal(microsoft.mails.filter((m) => m.folder === "sentitems").length, 1);

  const kept = JSON.stringify([credentials(), db.rows("microsoftApps")]);
  for (const secret of [...microsoft.access, ...microsoft.refresh, microsoft.secret]) assert.ok(!kept.includes(secret));
  const seen = JSON.stringify([await call("emailAccounts.mine"), await call("microsoftMailbox.setup")]);
  assert.ok(![credentials().password, credentials().access.token, (db.rows("microsoftApps")[0] as any).clientSecret].some((sealed) => seen.includes(sealed)));

  // Linked again, it has to be the same mailbox. One unlinked while its owner was at Microsoft stays unlinked.
  microsoft.address = "someone.else@acme.example";
  assert.equal((await call("microsoftMailboxActions.finishLink", await link("riley@acme.example"))).why, "other_mailbox");
  microsoft.address = "riley@acme.example";
  const late = await link("riley@acme.example");
  await new Promise((resolve) => setTimeout(resolve, 2));
  await call("emailAccounts.disconnect", { accountId: account()._id });
  assert.equal((await call("microsoftMailboxActions.finishLink", late)).why, "unlinked");
  assert.deepEqual(db.rows("mailboxCredentials"), []);
});

test("a token that ran out is renewed and kept, also by two reads at once, and a refusal says who can fix it", async () => {
  const { microsoft, ctx, riley, call, setUp, link, db, credentials, account } = install();
  await setUp();
  await call("microsoftMailboxActions.finishLink", await link());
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
  await call("microsoftMailbox.removeApp");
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
  const { microsoft, call, setUp, link, db, account, email } = install();
  await setUp();
  await call("microsoftMailboxActions.finishLink", await link());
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
  const { microsoft, call, setUp, link, account } = install();
  await setUp();
  await call("microsoftMailboxActions.finishLink", await link());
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

test("a folder is read to its end without losing an email, however many share a second and wherever a read stops", async () => {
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
