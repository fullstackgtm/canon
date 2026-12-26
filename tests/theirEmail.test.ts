/** A buyer's email as its mailbox's owner reads it in Canon (convex/theirEmail.ts): nobody else gets a word of it, and who an answer goes to. */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const { answerTo } = loadConvex(["lib/email/theirEmail.ts"])["lib/email/theirEmail.ts"] as unknown as typeof import("../convex/lib/email/theirEmail.ts");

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
  const M = loadConvex(["theirEmail.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: me, agentClientOf: async () => agent }),
    "records.ts": (real) => ({ ...real, requireCaller: async (_ctx: unknown, how?: { read?: boolean }) => { if (preview && !how?.read) throw new Error("Not in a preview"); return { orgId: "o", userId: who }; }, callerClient: () => ({ listRegister: async () => ({ rows: [{ id: "sam", values: { email: "Sam@buyer.example", additionalEmails: ["sam.ruiz@mobile.example"] } }] }) }) }),
    "conversationActions.ts": () => ({ teamOfOrg: async () => ({ emails: new Set(["bob@acme.example"]), domains: new Set() }) }),
    "lib/calls/suggestions.ts": () => ({ isOurSide: (team: { emails: Set<string> }, email: string) => team.emails.has(email) }),
    "lib/email/transport.ts": () => ({ mailTransport: () => ({ emailsById: fetched }) }),
  }, { console: { log: (...a: unknown[]) => logged.push(a), warn: (...a: unknown[]) => logged.push(a), error: (...a: unknown[]) => logged.push(a) } })["theirEmail.ts"];
  const ctx = { db, runQuery: async (ref: unknown, args: { addresses?: string[] }) => String(ref).endsWith("source") ? M.source.handler(ctx, args) : args.addresses ? args.addresses.filter((a) => a.startsWith("stop@")) : ["ada@acme.example"] };
  return { db, logged, read: async (as: { who?: string; agent?: string; preview?: boolean } = {}) => { who = as.who ?? "ada"; agent = as.agent ?? null; preview = as.preview ?? false; return plain(await M.read.handler(ctx, { id: "n" })); } };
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
