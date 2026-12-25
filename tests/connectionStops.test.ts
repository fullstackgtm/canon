import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { intakeMailOf, sentMailOf, webhookEventOf } from "../convex/lib/conversations/email.ts";
import { emailReplyOf } from "../convex/lib/linkedin/inbound.ts";
import { signInRefused } from "../convex/lib/signInRefused.ts";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
let now = Date.parse("2026-12-22T17:00:00Z");
class Clock extends Date {
  constructor(at?: number | string) { super(at ?? now); }
  static now() { return now; }
}
const as = (real: Record<string, unknown>) => ({ ...real, requireUser: async (ctx: { user: unknown }) => ctx.user, getCurrentUser: async (ctx: { user: unknown }) => ctx.user });
const M = loadConvex(["connectionStops.ts", "emailAccounts.ts", "hubspot.ts"], { "lib.ts": as }, { Date: Clock });

/** A workspace with a mailbox and HubSpot, and a clock that runs what was scheduled when it is due. */
function workspace() {
  const orgId = "organizations:o";
  const user = (name: string, role: string) => ({ _id: `users:${name}`, orgId, name, email: `${name}@acme.example`, role, isActive: true });
  const db = memoryDb({
    organizations: [{ _id: orgId, timezone: "America/Los_Angeles" }],
    users: [user("admin", "admin"), user("rep", "rep"), user("ops", "ops"), user("intern", "intern")],
    orgRoles: [{ _id: "orgRoles:1", orgId, key: "ops", capabilities: ["integrations.manage"] }, { _id: "orgRoles:2", orgId, key: "intern", capabilities: [] }],
    emailAccounts: [{ _id: "emailAccounts:m", orgId, userId: "users:rep", unipileAccountId: "u1", provider: "google", address: "rep@acme.example", status: "ok", updatedAt: now }],
    integrations: [{ _id: "integrations:h", orgId, provider: "hubspot", isActive: true, tokenExpiresAt: 1, connectedAt: now - 9 * DAY }],
    integrationSyncRuns: [{ _id: "integrationSyncRuns:1", orgId, provider: "hubspot", status: "success", startedAt: now - 2 * DAY }],
  });
  const later: Array<{ at: number; name: string; args: any }> = [];
  const ctx = (name = "admin") => ({ db, user: db.rows("users").find((u) => u.name === name), auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async (ms: number, ref: unknown, args: any) => { later.push({ at: now + ms, name: String(ref), args }); } } });
  const pass = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      const next = later.filter((j) => j.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      later.splice(later.indexOf(next), 1);
      now = Math.max(now, next.at);
      if (next.name.endsWith("connectionStops.tell")) await M["connectionStops.ts"].tell.handler(ctx(), next.args);
    }
    now = until;
  };
  const mailbox = (message: string) => M["emailAccounts.ts"].applyStatus.handler(ctx(), { unipileAccountId: "u1", message });
  const refuse = () => M["connectionStops.ts"].crmStopped.handler(ctx(), { integrationId: "integrations:h", tokenExpiresAt: 1 });
  const told = () => db.rows("notifications").map((n) => String(n.userId).slice(6));
  const home = async (name: string) => (JSON.parse(JSON.stringify(await M["connectionStops.ts"].open.handler(ctx(name), {}))) as Array<{ kind: string; shown: boolean; canFix: boolean; fixers: string[] }>).filter((s) => s.shown);
  return { db, ctx, pass, mailbox, refuse, told, home, later };
}

test("a mailbox that needs its owner is said once, to them alone, and takes its message back when it works again", async () => {
  const w = workspace();
  // Repaired before anyone was told, and an error the email service gets over by itself.
  await w.mailbox("CREDENTIALS"); await w.pass(5 * MIN); await w.mailbox("OK"); await w.pass(DAY);
  await w.mailbox("ERROR"); await w.pass(20 * HOUR); await w.mailbox("OK"); await w.pass(2 * DAY);
  assert.deepEqual([w.told(), await w.home("rep")], [[], []]);

  await w.mailbox("CREDENTIALS");
  const since = now;
  await w.pass(3 * DAY); await w.mailbox("CREDENTIALS"); await w.pass(DAY);
  assert.deepEqual(w.told(), ["rep"]);
  assert.match(String(w.db.rows("notifications")[0].message), /has not read rep@acme\.example since \w+, Dec \d+\. Replies/);
  assert.equal((await w.home("rep")).length, 1);
  assert.deepEqual(await w.home("admin"), []);

  // The mail of the whole gap is due, from before Canon spoke.
  await w.mailbox("OK");
  assert.deepEqual(await w.home("rep"), []);
  assert.ok(w.db.rows("notifications")[0].readAt);
  const stop = structuredClone(w.db.rows("connectionStops")[0]) as any;
  assert.ok(stop.missed.from <= since && stop.missed.to === now);
  assert.ok(w.later.some((j) => j.name.endsWith("emailActions.catchUp")));

  // Days that could not be read stay named until their owner has seen them, whatever the mailbox does next.
  const stops = M["connectionStops.ts"];
  await stops.gapDone.handler(w.ctx(), { ref: stop.ref, endedAt: stop.endedAt, missingUntil: stop.missed.to });
  await w.mailbox("CREDENTIALS"); await w.pass(HOUR);
  const said = await w.home("rep") as unknown as Array<{ id: string; missed: { to: number } | null }>;
  assert.deepEqual(said.map((s) => s.missed?.to ?? null), [null, stop.missed.to]);
  await assert.rejects(stops.dismissMissed.handler(w.ctx("admin"), { id: stop._id, to: stop.missed.to }));
  await stops.dismissMissed.handler(w.ctx("rep"), { id: stop._id, to: stop.missed.to });
  await w.mailbox("OK");
  assert.deepEqual(await w.home("rep"), []);
  const [after] = w.db.rows("connectionStops") as any[];
  assert.ok(after.missed.from > stop.missed.from, "days given up on are not read again");
  await w.pass(2 * DAY);

  // It goes on and off through one day: the bell speaks of it again only after a day, and only if it is still off then.
  const calm = w.told().length;
  for (let i = 0; i < 6; i++) { await w.mailbox("CREDENTIALS"); await w.pass(HOUR); await w.mailbox("OK"); await w.pass(HOUR); }
  assert.ok(w.told().length <= calm + 1, `told ${w.told().length - calm} times`);
  const before = w.told().length;
  await w.mailbox("CREDENTIALS"); await w.pass(2 * DAY);
  assert.equal(w.told().length, before + 1);
  // Paused for a day is no longer passing.
  await w.mailbox("OK"); await w.pass(2 * DAY); await w.mailbox("STOPPED"); await w.pass(23 * HOUR);
  assert.deepEqual(await w.home("rep"), []);
  await w.pass(2 * HOUR);
  assert.equal((await w.home("rep")).length, 1);
});

test("a CRM that refuses Canon is told to everyone who can connect it, and others see who that is", async () => {
  const w = workspace();
  await w.refuse(); await w.refuse(); await w.pass(HOUR); await w.refuse(); await w.pass(HOUR);
  assert.deepEqual(w.told().sort(), ["admin", "ops"]);
  const [rep] = await w.home("rep");
  assert.deepEqual([rep.canFix, [...rep.fixers].sort()], [false, ["admin", "ops"]]);
  // A refusal that lost a race with a new sign-in says nothing.
  await M["hubspot.ts"].updateSyncStatus.handler(w.ctx(), { orgId: "organizations:o", status: "success" });
  await w.db.patch("integrations:h", { tokenExpiresAt: 2 });
  await w.refuse(); await w.pass(DAY);
  assert.deepEqual(await w.home("admin"), []);
});

test("only a refused sign-in needs a person, not Canon's own app settings or a CRM that is down", () => {
  const refused = (status: number, body: object | string) => signInRefused(status, typeof body === "string" ? body : JSON.stringify(body));
  assert.equal(refused(400, { status: "BAD_REFRESH_TOKEN", message: "refresh token is invalid, expired or revoked" }), true);
  assert.equal(refused(400, { error: "invalid_grant", error_description: "expired access/refresh token" }), true);
  assert.equal(refused(400, { status: "BAD_CLIENT_SECRET" }), false);
  assert.equal(refused(400, { error: "invalid_client_id" }), false);
  assert.equal(refused(503, "invalid_grant"), false);
  assert.equal(refused(400, { error: "invalid_grant", error_description: "login rate exceeded" }), false);
});

test("a listed email is read like its webhook, also one that names itself only by the list's id", () => {
  const [us, them] = [{ identifier: "rep@acme.example" }, { identifier: "jo@buyer.example" }];
  const listed = (mail: object) => {
    const raw = { id: "e1", date: "2026-12-22T17:00:00Z", subject: "Re: Pricing", headers: [{ name: "In-Reply-To", value: "<p1@acme.example>" }], ...mail };
    const event = webhookEventOf(raw, intakeMailOf(raw, us.identifier)!, "u1");
    return [emailReplyOf(event), sentMailOf(event)].map((m) => m && [m.accountId, m.messageId, m.inReplyTo]);
  };
  const read = ["u1", "e1", "p1@acme.example"];
  assert.deepEqual(listed({ from_attendee: them, to_attendees: [us] }), [read, null]);
  assert.deepEqual(listed({ from_attendee: us, to_attendees: [them] }), [null, read]);
});
