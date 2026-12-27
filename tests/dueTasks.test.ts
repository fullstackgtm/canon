/** The morning a task is due (convex/dueTasks.ts) and a teammate handing one over, through the Convex functions under a moved clock. */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const ORG = "organizations:org", RILEY = "users:riley", LEE = "users:lee", AVERY = "users:avery";
let signedIn: Record<string, unknown> | null = null;
let now = 0;
class Clock extends Date {
  constructor(...args: unknown[]) { super(...((args.length ? args : [now]) as [number])); }
  static now() { return now; }
}
const M = loadConvex(["objects.ts", "dueTasks.ts", "overnightEmail.ts", "outboundDispatch.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn, requireUser: async () => signedIn, agentClientOf: async () => null }),
  // An import review waits every morning.
  "lib/overnight.ts": (real) => ({ ...real, importsDaily: async () => true, overnightItems: async () => [{ id: "r", kind: "review", message: "", notice: "Canon found new matches.", href: "/dashboard/imports/1", action: "Review matches" }] }),
}, { Date: Clock });

test("a due task is told once, on its morning, to its owner, in one email with the imports, and left out once it is done or moved", async () => {
  const user = (id: string, name: string, role: string) => ({ _id: id, orgId: ORG, role, isActive: true, name, email: `${name}@acme.test`, clerkUserId: `user_${name}` });
  const db = memoryDb({
    organizations: [{ _id: ORG, clerkOrgId: "org_acme", name: "Acme", timezone: "America/New_York" }], users: [user(AVERY, "Avery", "admin"), user(RILEY, "Riley", "rep"), { ...user(LEE, "Lee", "rep"), clerkUserId: "member:lee" }],
    notificationEmail: [{ _id: "e1", orgId: ORG, userId: RILEY, moduleId: "core:tasks", mode: "off" }],
  });
  const queue: Array<{ ref: string; args: Record<string, unknown>; ms: number }> = [];
  const ctx = { db, scheduler: { runAfter: async (ms: number, ref: unknown, args: Record<string, unknown>) => void queue.push({ ref: String(ref), args, ms }) } };
  const as = async (id: string) => { signedIn = await db.get(id); };
  const write = (values: Record<string, unknown>, streamId?: string) => M["objects.ts"]!.write!.handler(ctx, { object: "task", values, ...(streamId ? { streamId } : {}) });
  /** The cron's tick, and every turn it hands on. */
  const sweep = async () => {
    await M["dueTasks.ts"]!.sweep!.handler(ctx, {});
    for (let job; (job = queue.shift());) {
      const name = /^internal\.dueTasks\.(\w+)$/.exec(job.ref)?.[1];
      if (name) await M["dueTasks.ts"]![name]!.handler(ctx, job.args);
    }
  };
  const bell = (id: string) => db.rows("notifications").filter((n) => n.userId === id).map((n) => n.subject);
  const mail = () => db.rows("outboundMessages").map((r) => [(r.to as { member: string }).member, r.state, (r.rendered as { subject: string }).subject]);
  const send = async () => {
    const sent = [];
    for (const job of await M["outboundDispatch.ts"]!.claim!.handler(ctx, {})) sent.push(await M["outboundDispatch.ts"]!.prepareApproval!.handler(ctx, { id: job.id }));
    return sent.filter(Boolean);
  };

  now = Date.parse("2026-03-02T20:00:00Z");
  await as(AVERY);
  // As a workspace import brought them: one stays as it came, one is given a new day here.
  await write({ subject: "Imported", dueDate: "2026-03-03", ownerId: AVERY });
  const moved = await write({ subject: "Imported, then moved here", dueDate: "2026-03-02", ownerId: AVERY });
  now += 60_000;
  await db.insert("workspaceImports", { orgId: ORG, status: "done", startedAt: now });
  await write({ dueDate: "2026-03-05" }, moved.streamId);
  const dana = await write({ subject: "Call Dana", dueDate: "2026-03-03", ownerId: AVERY });
  const quote = await write({ subject: "Send quote", dueDate: "2026-03-03", ownerId: AVERY });
  await write({ subject: "Overdue", dueDate: "2026-03-01", ownerId: AVERY });
  assert.deepEqual(bell(AVERY), [], "taking one yourself tells nobody");
  const handed = await write({ subject: "Ring Sam", dueDate: "2026-03-03", ownerId: RILEY });
  await write({ subject: "Ring Samuel" }, handed.streamId);
  assert.deepEqual(bell(RILEY), ["Avery gave you a task"], "an edit tells nobody");
  await write({ subject: "Ring Kim", dueDate: "2026-03-09", ownerId: RILEY });
  assert.deepEqual(bell(RILEY), ["Avery gave you tasks"], "several handed over make one notice");
  await write({ subject: "Post the parcel", dueDate: "2026-03-03", ownerId: LEE });
  assert.deepEqual(bell(LEE), [], "someone added without a login can't open it");

  now = Date.parse("2026-03-03T12:45:00Z"); // 7:45 in New York.
  await sweep();
  assert.equal(bell(AVERY).length, 0);
  now = Date.parse("2026-03-03T13:00:00Z");
  // One saved before rows kept a due day is found all the same.
  await db.patch(db.rows("recordRows").find((r) => r.streamId === quote.streamId)!._id, { due: undefined });
  now += 60_000;
  await write({ subject: "Set this morning", dueDate: "2026-03-03", ownerId: AVERY });
  await sweep();
  now += 900_000;
  await sweep();
  assert.deepEqual([bell(AVERY), bell(RILEY)], [["2 tasks are due today"], ["Avery gave you tasks", "1 task is due today"]]);
  assert.deepEqual(mail(), [[AVERY, "queued", "2 tasks are due today in Acme"]], "on until turned off");
  assert.doesNotMatch(JSON.stringify([db.rows("notifications"), db.rows("outboundMessages")]), /Dana|quote|Sam/);

  // The imports' own check finds the day's email there, and one task done since is left out of it.
  await write({ status: "completed" }, dana.streamId);
  await M["overnightEmail.ts"]!.check!.handler(ctx, { orgId: ORG, slot: now });
  assert.equal(mail().length, 1);
  const [email] = await send();
  assert.equal(email.subject, "1 task is due today in Acme");
  assert.match(email.text, /Canon found new matches/);
  await M["outboundDispatch.ts"]!.settle!.handler(ctx, { ids: [db.rows("outboundMessages")[0]._id], result: { ok: true, providerId: "local" } });
  await M["overnightEmail.ts"]!.check!.handler(ctx, { orgId: ORG, slot: now });
  assert.deepEqual([mail().length, await send()], [1, []]);
  assert.deepEqual([...queue].filter((j) => j.ref === "internal.overnightEmail.check").map((j) => [...(j.args.members as string[])]), [[AVERY]], "what the sent email lacked waits for tomorrow's");

  // Moved to tomorrow, it is told then; the ones left overdue are not told again.
  await write({ dueDate: "2026-03-04" }, quote.streamId);
  now += 86_400_000;
  await sweep();
  assert.deepEqual([bell(AVERY), bell(RILEY).length], [["2 tasks are due today", "1 task is due today"], 2]);
  now += 86_400_000;
  await sweep();
  assert.equal(bell(AVERY)[2], "1 task is due today", "the imported task moved here");
  // Everything done or turned off before it goes: nothing is sent.
  const tasksOff = await db.insert("notificationEmail", { orgId: ORG, userId: AVERY, moduleId: "core:tasks", mode: "off" });
  await db.insert("notificationEmail", { orgId: ORG, userId: AVERY, moduleId: "core:daily-import", mode: "off" });
  assert.deepEqual([await send(), mail()[2][1]], [[], "refused"]);
  // Dropped unsent, it goes after all when something waits again that day.
  await db.patch(tasksOff, { mode: "digest" });
  await db.delete(db.rows("notificationEmail").find((r) => r.moduleId === "core:daily-import")!._id);
  await M["overnightEmail.ts"]!.check!.handler(ctx, { orgId: ORG, slot: now });
  assert.deepEqual([mail().length, (await send()).length], [3, 1]);
  // A workspace deleted while its email waits sends nothing.
  now += 86_400_000;
  await M["overnightEmail.ts"]!.check!.handler(ctx, { orgId: ORG, slot: now });
  assert.equal(mail()[3][1], "queued");
  await db.patch(ORG, { clerkDeletedAt: now });
  assert.deepEqual([await send(), mail()[3][1]], [[], "refused"]);
});
