/** The email about a website enquiry (convex/enquiryEmail.ts), through the outbox under a moved clock: who gets it, how often, and that it says nothing of who wrote. */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const ORG = "organizations:org", AVERY = "users:avery", MO = "users:mo", RILEY = "users:riley", KIM = "users:kim";
const MINUTE = 60_000;
let now = 0, provider = true, ownInstall = false, inbound = "on";
class Clock extends Date {
  constructor(...args: unknown[]) { super(...((args.length ? args : [now]) as [number])); }
  static now() { return now; }
}
const M = loadConvex(["lib/enquiries.ts", "enquiryEmail.ts", "outboundDispatch.ts"], {
  "lib/outbound/adapters.ts": (real) => ({ ...real, providerReady: () => provider }),
  "lib/integrationsAvailable.ts": (real) => ({ ...real, integrationEnabled: (id: string) => id === "ownMailbox" && ownInstall }),
  "lib/modules/intake.ts": (real) => ({ ...real, formsSetup: async () => ({ module: inbound }) }),
  "lib/runtimeConfig.ts": (real) => ({ ...real, appUrl: () => "https://crm.test" }),
}, { Date: Clock });

function workspace() {
  now = Date.parse("2026-03-02T09:00:00Z");
  provider = true;
  ownInstall = false;
  inbound = "on";
  const user = (id: string, name: string, role: string, more = {}) => ({ _id: id, orgId: ORG, role, isActive: true, name, email: `${name}@acme.test`, clerkUserId: `user_${name}`, ...more });
  const users = [user(AVERY, "Avery", "admin"), user(MO, "Mo", "manager"), user(RILEY, "Riley", "rep"), user(KIM, "Kim", "admin", { clerkUserId: "member:kim" })];
  const db = memoryDb({ organizations: [{ _id: ORG, name: "Acme" }], users });
  const queue: Array<{ ref: string; args: any }> = [];
  const ctx = { db, scheduler: { runAfter: async (_ms: number, ref: unknown, args: unknown) => void queue.push({ ref: String(ref), args }) } };
  let n = 0;
  const open = async (more: { assignee?: string; contactId?: string; leadId?: string } = {}): Promise<string> => {
    const id = await (M["lib/enquiries.ts"] as any).openEnquiry(ctx, { orgId: ORG, submission: `s${++n}`, formKey: "contact", receivedAt: now, ...more });
    await M["enquiryEmail.ts"]!.tell!.handler(ctx, { id });
    return id;
  };
  /** One dispatch: what it hands the sender, each settled as sent. */
  const send = async () => {
    const out: Array<{ to: string; subject: string; text: string }> = [];
    for (const job of await M["outboundDispatch.ts"]!.claim!.handler(ctx, {})) {
      const ready = await M["outboundDispatch.ts"]!.prepareApproval!.handler(ctx, { id: job.id });
      if (!ready) continue;
      out.push({ to: ready.to, subject: ready.subject, text: ready.text });
      await M["outboundDispatch.ts"]!.settle!.handler(ctx, { ids: ready.ids, result: { ok: true, providerId: "local" } });
    }
    return out;
  };
  return { db, ctx, queue, open, send };
}

test("an enquiry is emailed once: to its owner, or to the admins and managers who can sign in when nobody owns it", async () => {
  const { db, ctx, queue, open, send } = workspace();
  const first = await open();
  const sent = await send();
  assert.deepEqual(sent.map((m) => m.to), ["Avery@acme.test", "Mo@acme.test"]);
  assert.match(sent[0]!.text, new RegExp(`https://crm\\.test/dashboard/home\\?enquiry=${first}\\n`));
  await M["enquiryEmail.ts"]!.tell!.handler(ctx, { id: first });
  assert.deepEqual([db.rows("outboundMessages").length, await send()], [2, []], "nobody is told twice");

  now += 60 * MINUTE;
  await open({ assignee: RILEY });
  assert.deepEqual((await send()).map((m) => m.to), ["Riley@acme.test"]);

  // Someone says whose a held one is: that owner hears of it, and those who were told already don't again.
  now += 60 * MINUTE;
  queue.length = 0;
  await (M["lib/enquiries.ts"] as any).settleEnquiry(ctx, await db.get(AVERY), "s1", { personId: "p1", assignee: RILEY });
  assert.deepEqual(queue.map((j) => [j.ref, j.args.id]), [["internal.enquiryEmail.tell", first]]);
  await M["enquiryEmail.ts"]!.tell!.handler(ctx, queue[0]!.args);
  assert.deepEqual((await send()).map((m) => m.to), ["Riley@acme.test"]);
});

test("someone who writes again at once is told of once, and never lost with the first", async () => {
  const { db, open, send } = workspace();
  await open({ leadId: "l1", assignee: AVERY });
  assert.equal((await send()).length, 1);
  now += 3 * MINUTE;
  await open({ leadId: "l1", assignee: AVERY });
  assert.equal(db.rows("outboundMessages").length, 1);
  now += 20 * MINUTE;
  const third = await open({ leadId: "l1", assignee: AVERY });
  // Again before that email goes: it is about both, so it still goes when the earlier one is set aside.
  await open({ leadId: "l1", assignee: AVERY });
  await db.patch(third, { state: "set_aside" });
  assert.deepEqual([db.rows("outboundMessages").length, (await send()).length], [2, 1]);
});

test("many enquiries make few emails, and one answered, set aside or turned off before it goes makes none", async () => {
  const { db, open, send } = workspace();
  await db.insert("notificationEmail", { orgId: ORG, userId: MO, moduleId: "core:enquiries", mode: "off" });
  await open();
  assert.deepEqual((await send()).map((m) => m.subject), ["Someone filled in your website form in Acme"], "at once, and not to whoever turned it off");
  const three = [];
  for (let i = 0; i < 3; i++) { now += MINUTE / 2; three.push(await open()); }
  assert.deepEqual(await send(), []);
  await db.patch(three[0]!, { state: "answered" });
  now += MINUTE;
  assert.deepEqual((await send()).map((m) => m.subject), ["2 new enquiries from your website in Acme"], "one email for what still waits");

  now += MINUTE;
  const late = await open();
  await db.patch(late, { state: "set_aside" });
  now += 60 * MINUTE;
  assert.deepEqual([await send(), db.rows("outboundMessages").at(-1)!.state], [[], "refused"]);

  // Their own joins the email that waits about the workspace's, and with Inbound off none goes.
  await open();
  await open({ assignee: AVERY });
  assert.equal(db.rows("outboundMessages").filter((m) => ["queued", "held"].includes(String(m.state))).length, 1);
  inbound = "off";
  now += 60 * MINUTE;
  assert.deepEqual(await send(), []);
  inbound = "on";

  // A script fills in the form every minute for a day.
  const before = now;
  let sent = 0;
  while (now < before + 24 * 60 * MINUTE) { now += MINUTE; await open(); sent += (await send()).length; }
  assert.ok(sent >= 10 && sent <= 22, `${sent} emails`);

  await db.insert("notificationEmail", { orgId: ORG, userId: AVERY, moduleId: "core:enquiries", mode: "off" });
  now += 24 * 60 * MINUTE;
  assert.deepEqual(await send(), []);
  const held = db.rows("outboundMessages").length;
  provider = false;
  await db.delete(db.rows("notificationEmail").find((r) => r.userId === AVERY)!._id);
  await open();
  assert.equal(db.rows("outboundMessages").length, held, "nothing is queued where no email can be sent");
});

test("without a mail service on an own install, only who linked a mailbox is emailed", async () => {
  const { db, ctx, open } = workspace();
  provider = false;
  await open();
  assert.equal(db.rows("outboundMessages").length, 0, "the hosted app sends nothing without its mail service");
  ownInstall = true;
  await db.insert("emailAccounts", { _id: "emailAccounts:mo", orgId: ORG, userId: MO, address: "mo@acme.test", unipileAccountId: "own-1", status: "ok", connectedAt: now });
  await open();
  assert.deepEqual(db.rows("outboundMessages").map((m) => [(m.to as { member: string }).member, m.state]), [[MO, "queued"]]);
  const [job] = await M["outboundDispatch.ts"]!.claim!.handler(ctx, {});
  const ready = await M["outboundDispatch.ts"]!.prepareApproval!.handler(ctx, { id: job.id });
  assert.deepEqual([ready.channel, ready.accountId], ["own", "own-1"]);
});
