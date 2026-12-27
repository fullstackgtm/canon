/** The morning email's part about Home (convex/homeMorning.ts), through the Convex functions under a moved clock. */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const ORG = "organizations:org", RILEY = "users:riley", AVERY = "users:avery";
let signedIn: Record<string, unknown> | null = null;
let now = 0;
class Clock extends Date {
  constructor(...args: unknown[]) { super(...((args.length ? args : [now]) as [number])); }
  static now() { return now; }
}
/** What each of Home's reads gives, and whom it was asked for. */
let home: Record<string, unknown> = {}, broken = "", asked: string[] = [], tasks = 0;
const reads = (name: string) => (real: Record<string, unknown>) => ({ ...real, [name]: async (_ctx: unknown, caller: { userId: string; as?: { userId: string } }) => {
  asked.push(`${caller.userId} ${caller.as?.userId}`);
  if (broken === name) throw new Error("The record service is away");
  return home[name] ?? null;
} });
const M = loadConvex(["homeMorning.ts", "homeMorningRead.ts", "outboundDispatch.ts", "overnightEmail.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn, requireUser: async () => signedIn, agentClientOf: async () => null }),
  "lib/overnight.ts": (real) => ({ ...real, importsDaily: async () => false }),
  "lib/dueTasks.ts": (real) => ({ ...real, tasksDueToday: async () => tasks }),
  "lib/outbound/noticeRoute.ts": (real) => ({ ...real, noticeRoute: async () => ({ by: "canon" }) }),
  "enquiries.ts": reads("enquiriesOnHome"), "buyerReplies.ts": reads("repliesOnHome"), "firstEmails.ts": reads("firstEmailsOnHome"), "meetings.ts": reads("meetingsOnHome"), "followUps.ts": reads("followUpsOnHome"),
  "callList.ts": reads("callsOnHome"), "renewals.ts": reads("renewalsOnHome"), "unanswered.ts": reads("unansweredOnHome"), "accountHandovers.ts": reads("accountsToStart"), "dealReview.ts": reads("dealsToReview"), "lostBuyers.ts": reads("lostOnHome"),
}, { Date: Clock, console: { ...console, error: () => undefined }, process: { ...process, env: { ...process.env, SITE_URL: "https://canon.test" } } });

function world() {
  const user = (id: string, name: string, role: string) => ({ _id: id, orgId: ORG, role, isActive: true, name, email: `${name}@acme.test`, clerkUserId: `user_${name}` });
  const db = memoryDb({ organizations: [{ _id: ORG, clerkOrgId: "org_acme", name: "Acme", timezone: "America/Bogota" }], users: [user(AVERY, "Avery", "admin"), user(RILEY, "Riley", "rep")] });
  const queue: Array<{ ref: string; args: Record<string, unknown> }> = [];
  const call = (ref: unknown, args: unknown) => { const [, file, name] = String(ref).split("."); return M[`${file}.ts`]![name!]!.handler(ctx, args); };
  const ctx = { db, scheduler: { runAfter: async (_ms: number, ref: unknown, args: Record<string, unknown>) => void queue.push({ ref: String(ref), args }) }, runQuery: call, runMutation: call };
  const to = (at: string) => { now = Date.parse(at); };
  return {
    db, to,
    open: async (id: string) => { signedIn = await db.get(id); await M["homeMorning.ts"]!.opened!.handler(ctx, {}); signedIn = null; },
    /** Another part of the morning's email, queued by itself. */
    queue: async () => (M["overnightEmail.ts"] as unknown as { queueMorningEmail: (...a: unknown[]) => Promise<unknown> }).queueMorningEmail(ctx, await db.get(ORG), RILEY, now),
    /** The cron's ticks from seven to `until`, and the reads they start, `between` the two. */
    morning: async (day: string, until = 8, between: () => unknown = () => undefined) => {
      for (to(`${day}T07:00:00-05:00`); now < Date.parse(`${day}T0${until}:00:00-05:00`); now += 300_000) {
        await M["homeMorning.ts"]!.sweep!.handler(ctx, {});
        for (let job; (job = queue.shift());) if (job.ref === "internal.homeMorningRead.read") {
          now += 20_000;
          await between();
          await call(job.ref, job.args);
          now -= 20_000;
        }
      }
      now -= 60_000;
    },
    send: async () => {
      const sent = [];
      for (const job of await M["outboundDispatch.ts"]!.claim!.handler(ctx, {})) {
        const ready = await M["outboundDispatch.ts"]!.prepareApproval!.handler(ctx, { id: job.id });
        if (!ready) continue;
        sent.push(ready);
        await M["outboundDispatch.ts"]!.settle!.handler(ctx, { ids: [job.id], result: { ok: true, providerId: "local" } });
      }
      return sent as Array<{ subject: string; text: string }>;
    },
    off: (moduleId: string) => db.insert("notificationEmail", { orgId: ORG, userId: RILEY, moduleId, mode: "off" }),
  };
}
const person = (id: string) => ({ id, name: `Secret ${id}` });
const calls = (n: number) => ({ rows: Array.from({ length: n }, (_, i) => ({ id: `c${i}`, object: "contact", reason: "none", person: person(`c${i}`), company: null, phone: "+1", task: null })) });

test("Home is told in one email on the mornings after someone had Canon open, less often while they stay away, and then not at all", async () => {
  const w = world();
  home = { callsOnHome: calls(3) }, broken = "", asked = [];
  w.to("2026-03-02T15:00:00-05:00"); // Monday.
  await w.open(RILEY);
  const days: string[] = [];
  for (let day = Date.parse("2026-03-03"); day < Date.parse("2026-04-20"); day += 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    await w.morning(date);
    assert.deepEqual(await w.send(), [], "nothing goes before eight");
    now += 60_000;
    for (const { subject } of await w.send()) days.push(`${date} ${subject}`);
  }
  assert.deepEqual(days, ["2026-03-03", "2026-03-04", "2026-03-05", "2026-03-12", "2026-03-19"].map((d) => `${d} 3 people to call in Acme`));
  assert.deepEqual([...new Set(asked)], [`${RILEY} ${RILEY}`], "read as the member themselves, and for nobody who never came");

  // Opening it starts over: from Friday to Monday, and a morning with nothing waiting sends nothing and is not one they let pass.
  w.to("2026-04-24T16:00:00-05:00");
  await w.open(RILEY);
  home = {};
  await w.morning("2026-04-25");
  await w.morning("2026-04-27");
  now += 60_000;
  assert.deepEqual(await w.send(), []);
  assert.equal(w.db.rows("homeMornings")[0].emailed, 0);
  home = { callsOnHome: calls(1) };
  await w.morning("2026-04-28");
  now += 60_000;
  assert.deepEqual((await w.send()).map((e) => e.subject), ["1 person to call in Acme"]);
});

test("the email counts Home's rows in Home's order, names nobody, and leaves out what was turned off, seen since or can't be seen any more", async () => {
  const about = { company: null, deals: [] };
  home = {
    repliesOnHome: { rows: [{ contactId: "ann", ...about }, { contactId: "bob", ...about }] },
    // One more with Ann, whose row it joins; one booked for later that waits for a word.
    meetingsOnHome: { ask: [{ id: "m0", state: "ask", startAt: Date.parse("2026-03-03T11:00:00Z"), person: person("bob"), company: null, deal: null }], ahead: [["m1", "ann", "2026-03-03"], ["m2", "cy", "2026-03-03"], ["m3", "dee", "2026-03-09"]].map(([id, who, day]) => ({ id, state: "ahead", startAt: Date.parse(`${day}T15:00:00Z`), person: person(who!), company: null, deal: null, booked: day === "2026-03-09", told: { due: "invite", mayTell: true } })) },
    followUpsOnHome: { rows: [{ id: "t1", dueDate: "2026-02-20", named: true, person: person("eve"), company: null, deal: null }] },
    callsOnHome: { rows: [...calls(3).rows, { ...calls(1).rows[0], id: "c9", person: person("c9"), reason: "asked" }] },
  }, broken = "";
  const go = async (then: (w: ReturnType<typeof world>) => unknown = () => undefined) => {
    const w = world();
    w.to("2026-03-02T15:00:00-05:00");
    await w.open(RILEY);
    await w.morning("2026-03-03");
    await then(w);
    now += 60_000;
    return { w, sent: await w.send() };
  };
  const { sent: [email] } = await go();
  assert.equal(email!.subject, "2 buyers wait for an answer, 2 meetings today, 1 booked meeting to settle in Acme");
  assert.match(email!.text, /^This waits for you today:\n- 2 buyers wait for an answer\n- 2 meetings today\n- 1 booked meeting to settle\n- 1 past meeting without an outcome\n- 1 overdue follow-up\n- 1 buyer who asked for a call\n- 3 people to call\nOpen Home: https:\/\/canon\.test\/dashboard\/home\?workspace=org_acme\n/);
  assert.match(email!.text, /Turn it off at the end of Home: https:\/\/canon\.test\/dashboard\/home\?workspace=org_acme#morning-email/);
  assert.doesNotMatch(email!.text, /Secret/);

  const { sent: [noTasks] } = await go((w) => w.off("core:tasks"));
  assert.doesNotMatch(noTasks!.text, /follow-up/, "tasks turned off don't come back in this part");
  const all = home, acme = { id: "acme", name: "Secret acme" };
  home = { followUpsOnHome: { rows: [{ id: "t1", dueDate: "2026-03-03", named: true, person: person("eve"), company: acme, deal: null }] }, renewalsOnHome: { rows: [{ id: "acme", person: person("eve") }] },
    callsOnHome: { rows: [{ ...calls(1).rows[0], reason: "due", company: acme, task: { id: "t2", dueDate: "2026-03-03" } }] } };
  const offFirst = world();
  offFirst.to("2026-03-02T15:00:00-05:00");
  await offFirst.open(RILEY);
  await offFirst.off("core:tasks");
  await offFirst.morning("2026-03-03");
  now += 60_000;
  assert.deepEqual((await offFirst.send()).map((e) => e.subject), ["1 customer whose next sale comes up in Acme"], "what Home shows under a follow-up is told without it");
  home = all;
  assert.deepEqual((await go((w) => w.off("core:home-morning"))).sent, []);
  assert.deepEqual((await go((w) => w.open(RILEY))).sent, [], "they have seen it");
  assert.deepEqual((await go((w) => w.db.insert("rolePermissions", { orgId: ORG, role: "rep", rules: [{ object: "contact", read: false }] }))).sent, [], "their role changed since it was counted");
  const own = (base: string) => ({ orgId: ORG, key: "rep", base, name: "Rep", capabilities: [] });
  assert.deepEqual((await go((w) => w.db.insert("orgRoles", own("other")))).sent, [], "and so did what their role stands for");
  assert.deepEqual((await go((w) => w.db.patch(RILEY, { isActive: false }))).sent, []);

  const late = world();
  late.to("2026-03-02T15:00:00-05:00");
  await late.open(RILEY);
  await late.morning("2026-03-03", 8, () => late.open(RILEY));
  now += 60_000;
  assert.deepEqual(await late.send(), [], "they opened Canon between being looked up and being read for");

  // A list that can't be read: tried again, then the rest goes without it. The day's one email waits for that, whatever else it tells.
  broken = "callsOnHome";
  const w = world();
  w.to("2026-03-02T15:00:00-05:00");
  await w.open(RILEY);
  await w.morning("2026-03-03");
  const row = w.db.rows("homeMornings")[0];
  await w.db.patch(row._id, { nextAt: Date.parse("2026-03-03T08:03:00-05:00"), tries: 2, read: undefined });
  tasks = 1;
  await w.queue();
  now += 60_000;
  assert.deepEqual(await w.send(), []);
  await w.morning("2026-03-03", 9);
  const [rest, ...more] = await w.send();
  tasks = 0;
  assert.deepEqual(more, []);
  assert.match(rest!.text, /1 task due today/);
  assert.match(rest!.text, /2 buyers/);
  assert.doesNotMatch(rest!.text, /to call/);
});
