/**
 * Sequences' server code (docs/modules.md, "Server code"), built into dist/module.js by
 * `node --experimental-strip-types scripts/build-module-examples.ts`. The computing is in engine.ts and the kit's
 * sequences.ts.
 */
import type { CallFunctions, FeedItem, Intent, ReadDoc, RecordChange } from "../../kernel/calls.ts";
import { DAY_MS, firstDay, localDate, MANUAL_STEPS, notToBeContacted, plan, stepChannels, type Schedule, type Step, type StepKind } from "../../kernel/sequences.ts";
import { hear, skipReasons, type Candidate, type Outcome, type OutcomeKind } from "./engine.ts";

const scheduleOf = (doc: ReadDoc | null): Schedule => doc
  ? { days: ((doc.data.days as string[] | undefined) ?? []).map(Number), start: String(doc.data.start), end: String(doc.data.end), timeZone: String(doc.data.timeZone), holidays: (doc.data.holidays as string[] | undefined) ?? [] }
  : { days: [1, 2, 3, 4, 5], start: "08:00", end: "17:00", timeZone: "America/New_York", holidays: [] };

const KIND_LABEL: Record<StepKind, string> = {
  auto_email: "Automatic email", manual_email: "Manual email", linkedin_invite: "LinkedIn invite", linkedin_message: "LinkedIn message",
  linkedin_task: "LinkedIn task", call: "Call", task: "Task",
};

type Person = { id: string; name?: string | null; title?: string | null; email?: string | null; linkedinUrl?: string | null; companyId?: string | null; /** Only where a person asked for it: Canon tells a job nothing of it. */ suppression?: Parameters<typeof notToBeContacted>[0] };
/** Enrollments that count as active outreach to a person (one active sequence per person, plan §2). */
const ACTIVE = ["pending", "active", "held", "paused"];
/** Why a person was skipped, as the panel says it. */
const SKIP_LABEL: Record<string, string> = {
  suppressed: "they're on the do-not-contact list", active_elsewhere: "they already have follow-ups running", no_email: "they have no email",
  no_linkedin: "they have no LinkedIn URL", enrolled_before: "they were in this sequence before", contacted_recently: "they were contacted recently",
  unresolved_field: "a merge field can't be filled for them",
};
/** The merge fields the module can check from a person's own record; Canon checks the rest when it renders a send. */
const CHECKABLE = ["firstName", "lastName", "name", "title"];
const fieldsOf = (p: Person): Candidate["fields"] => {
  const parts = (p.name ?? "").trim().split(/\s+/).filter(Boolean);
  return { name: p.name ?? null, firstName: parts[0] ?? null, lastName: parts.length > 1 ? parts[parts.length - 1] : null, title: p.title ?? null };
};
const stepsOf = (docs: ReadDoc[]) => docs.map((d) => d.data as unknown as Step & { position: number; note?: string; priority?: string }).sort((a, b) => a.position - b.position);
/** A job's one key, from `ctx.args.keys`. */
const oneKey = (ctx: { args: Record<string, unknown> }) => (ctx.args.keys as string[])[0];

const STATE_LABEL: Record<string, string> = { pending: "Pending", active: "Active", held: "Out of office", paused: "Paused", finished: "Finished" };
const FINISH_LABEL: Record<string, string> = {
  completed: "No answer", replied: "They answered", bounced: "Email bounced", unsubscribed: "Not to be contacted", meeting: "Meeting planned", opportunity: "Joined an open deal", manual: "Finished by hand", failed: "Failed",
};
/** What Canon's feed of buyers says (docs/connector-feeds.md, "What buyers do"), as this module's outcomes. */
const BUYER_KIND: Record<string, OutcomeKind> = { reply: "reply", auto_reply: "auto_reply", bounce: "bounce", unsubscribe: "unsubscribe", deal: "opportunity" };
/** Meetings that won't happen, or didn't: nobody planned to talk. */
const NOT_MEETING = ["canceled", "no_show", "rescheduled"];
/** An outcome in a job's key: `kind~at`, and the day they are back or the one way they are not to be reached. */
const outcomeKey = (o: Outcome) => [o.kind, o.at, ...(o.returnOn ?? o.channel ? [o.returnOn ?? o.channel] : [])].join("~");
const outcomeOf = (text: string): Outcome => {
  const [kind, at, more] = text.split("~");
  return { kind: kind as OutcomeKind, at: Number(at), ...(!more ? {} : kind === "unsubscribe" ? { channel: more } : { returnOn: more }) };
};

const count = (n: number) => (n === 1 ? "1 person" : `${n} people`);
const usable = (sequence: unknown): ReadDoc => {
  const s = sequence as ReadDoc | null;
  if (!s || s.data.status === "archived") throw new Error("That sequence is archived or gone.");
  return s;
};
/**
 * Who of the people read a sequence takes, and why not the others: not to be contacted in a way its steps use, no email or LinkedIn URL for its steps, active in
 * another sequence, or a name field it can't fill. One enrollment per person and sequence: re-adding someone who
 * finished would overwrite their history, so it waits for a re-enroll that keeps it (plan §4, `reenroll`), whatever the
 * add policy says.
 */
function screen(sequence: Pick<ReadDoc, "key" | "data">, reads: Record<string, unknown>, now: number) {
  const people = [...new Map((reads.person as Person[]).map((p) => [p.id, p])).values()];
  const existing = reads.existing as ReadDoc[], steps = stepsOf(reads.steps as ReadDoc[]), channels = stepChannels(steps.map((s) => s.kind));
  const { enroll, skipped } = skipReasons(people.map((p) => ({ id: p.id, email: p.email, linkedinUrl: p.linkedinUrl, fields: fieldsOf(p) })), {
    suppressed: new Map(people.filter((p) => notToBeContacted(p.suppression, channels)).map((p) => [p.id, SKIP_LABEL.suppressed])),
    activeElsewhere: new Set(existing.filter((e) => ACTIVE.includes(String(e.data.state))).map((e) => String(e.data.contact))),
    enrolledBefore: new Set(existing.filter((e) => e.data.sequence === sequence.key).map((e) => String(e.data.contact))),
    addPolicy: "once", lastContactedAt: new Map(), contactLatencyDays: 0, steps, now, checkable: CHECKABLE,
  });
  const names = new Map(people.map((p) => [p.id, p.name ?? "This person"]));
  return { people: people.filter((p) => enroll.includes(p.id)), skipped: skipped.map((s) => ({ name: names.get(s.id)!, why: SKIP_LABEL[s.reason] })) };
}
/** The people left out, the first few by name. */
const leftOut = (skipped: Array<{ name: string; why: string }>) => skipped.length
  ? `Left out: ${skipped.slice(0, 5).map((s) => `${s.name} (${s.why})`).join(", ")}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ""}.` : "";

/** The people a launch starts in its own run; the rest are due on Canon's next pass over timed work. */
const START_AT_ONCE = 100;

/** One person's new enrollment. Into a running sequence they start now; otherwise Launch starts them. */
const enrollment = (sequence: string, startAt: number | null, p: Person, rep: string | null, run?: string): Intent => ({ op: "put", collection: "enrollments", data: {
  sequence, contact: p.id, stepIndex: 0, ...(run ? { run } : {}), ...(rep ? { rep } : {}), ...(startAt === null ? {} : { nextAt: startAt }),
  ...(p.name ? { contactName: p.name } : {}), ...(p.title ? { title: p.title } : {}),
  ...(p.email ? { email: p.email } : {}), ...(p.linkedinUrl ? { linkedinUrl: p.linkedinUrl } : {}),
} });
const tally = (values: string[], labels: Record<string, string>) => {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].map(([k, count]) => ({ label: labels[k] ?? k, count }));
};

export const calls: CallFunctions = {
  recentPeople(_ctx, reads) {
    const people = new Map((reads.people as Person[]).map((p) => [p.id, p]));
    const seen = new Set<string>();
    const rows = [];
    for (const task of reads.tasks as ReadDoc[]) {
      const person = people.get(String(task.data.contact));
      if (!person || seen.has(person.id)) continue;
      seen.add(person.id);
      rows.push({ person: person.id, name: person.name ?? "Person record", title: person.title ?? null,
        company: person.companyId ?? null, companyLink: person.companyId ? "Company record" : null, callAt: task.data.callAt });
    }
    return { value: { rows } };
  },
  /** A logged call completes its task; a planned meeting is an answer from everyone in it. */
  onActivities(ctx) {
    const keys = new Set<string>();
    const answered = new Set<string>();
    for (const change of ctx.args.changes as RecordChange[]) {
      const a = change.after, was = change.before;
      if (a?.kind === "meeting" && typeof a.at === "number" && Number.isFinite(a.at) && !NOT_MEETING.includes(String(a.outcome))) {
        // Planned now: made, with someone new, moved to another time, or back on. An edit to an old meeting's notes is none of these.
        if (was && was.at === a.at && was.personId === a.personId && !NOT_MEETING.includes(String(was.outcome))) continue;
        // A calendar read for the first time brings old meetings: those count from when they were held.
        const event = outcomeKey({ kind: "meeting", at: Math.min(change.at, a.at) });
        for (const person of new Set([...(typeof a.personId === "string" ? [a.personId] : []), ...(change.targets?.people ?? []), ...(change.targets?.merged ?? [])])) answered.add(`${person}|${event}`);
        continue;
      }
      if (!a || a.kind !== "call" || a.direction !== "outbound" || typeof a.ownerId !== "string" ||
        typeof a.at !== "number" || !Number.isFinite(a.at) || typeof a.outcome !== "string" ||
        !["connected", "no_answer", "left_voicemail", "busy", "wrong_number"].includes(a.outcome)) continue;
      const people = typeof a.personId === "string" ? [a.personId] : change.targets?.people ?? [];
      // Without a task correlation on the call, an ambiguous multi-person activity completes none.
      if (people.length !== 1) continue;
      keys.add(`${a.ownerId}|${people[0]}|${change.id}|${a.at}~${change.at}~${a.outcome}`);
    }
    return { intents: [
      ...[...keys].map((key): Intent => ({ op: "dirty", job: "callLogged", key })),
      ...[...answered].map((key): Intent => ({ op: "dirty", job: "answered", key })),
    ] };
  },
  /** What Canon saw of the people it knows: an email a member sent may complete its task, and anything else is an answer. */
  onBuyers(ctx) {
    const intents = new Map<string, Intent>();
    const dirty = (job: string, key: string) => intents.set(`${job} ${key}`, { op: "dirty", job, key });
    for (const { after } of ctx.args.items as FeedItem[]) {
      if (!after || typeof after.person !== "string" || typeof after.at !== "number") continue;
      if (after.kind === "sent") { if (typeof after.member === "string") dirty("emailSent", `${after.member}|${after.person}|${after.at}`); continue; }
      const kind = BUYER_KIND[String(after.kind)];
      if (kind) dirty("answered", `${after.person}|${outcomeKey({ kind, at: after.at, ...(typeof after.returnOn === "string" ? { returnOn: after.returnOn } : {}), ...(kind === "unsubscribe" && typeof after.channel === "string" ? { channel: after.channel } : {}) })}`);
    }
    return { intents: [...intents.values()] };
  },
  /** Every sequence a person who answered is still in, each stopped or held by its own settings. */
  answered(ctx, reads) {
    const key = oneKey(ctx);
    const running = (reads.enrollments as ReadDoc[]).filter((e) => ACTIVE.includes(String(e.data.state)));
    return { byKey: { [key]: running.map((e): Intent => ({ op: "dirty", job: "stop", key: `${String(e.data.sequence)}|${key}` })) } };
  },
  /** One person's follow-ups in one sequence, after what was heard of them (engine `hear`). */
  stop(ctx, reads) {
    const key = oneKey(ctx);
    const sequence = reads.sequence as ReadDoc | null;
    const [e] = reads.enrollments as ReadDoc[];
    const o = outcomeOf(key.split("|")[2]);
    if (!e || (o.kind === "meeting" && sequence?.data.stopOnMeeting === false) || (o.kind === "opportunity" && sequence?.data.stopOnOpenDeal === false)) return { byKey: { [key]: [] } };
    if (o.channel && !stepChannels(stepsOf(reads.steps as ReadDoc[]).map((s) => s.kind)).some((c) => c === o.channel)) return { byKey: { [key]: [] } };
    const does = hear(o, { state: String(e.data.state), addedAt: e.createdAt, nextAt: e.data.nextAt as number | undefined }, scheduleOf(reads.schedule as ReadDoc | null), ctx.now);
    if (!does) return { byKey: { [key]: [] } };
    if ("finish" in does) return { byKey: { [key]: [{ op: "transition", machine: "enrollment", name: "answered", key: e.key, args: { why: does.finish } }] } };
    return { byKey: { [key]: [
      { op: "transition", machine: "enrollment", name: "hold", key: e.key, args: { until: does.hold } },
      // Its open task waits with them: off the list until they are back (`advance`), and due that day.
      ...(reads.tasks as ReadDoc[]).filter((t) => t.data.state === "open").map((t): Intent => (
        { op: "patch", collection: "tasks", key: t.key, data: { away: true, ...(String(t.data.dueDay) < does.day ? { dueDay: does.day } : {}) }, expect: [{ collection: "tasks", key: t.key, version: t.version }] })),
    ] } };
  },
  /** An email a rep sent, from Canon or from their own linked mailbox, completes their one open email task for that person. */
  completeEmail(ctx, reads) {
    const key = oneKey(ctx);
    const rep = String(ctx.args.rep), at = Number(ctx.args.at);
    const enrollments = reads.enrollments as ReadDoc[];
    const open = (reads.tasks as ReadDoc[]).filter((t) => t.owner === rep && t.createdAt <= at && enrollments.some((e) =>
      e.data.sequence === t.data.sequence && Number(e.data.stepIndex) === Number(t.data.stepIndex) && ["active", "held", "paused"].includes(String(e.data.state))));
    // One email answers for at most one step.
    return { byKey: { [key]: open.length === 1 ? [{ op: "transition", machine: "task", name: "emailSent", key: open[0].key, args: { at } }] : [] } };
  },
  /** "They answered": a person who can see a reply that Canon can't stops that buyer's follow-ups, all of their own. */
  theyAnswered(_ctx, reads) {
    const running = (reads.enrollments as ReadDoc[]).filter((e) => ACTIVE.includes(String(e.data.state)));
    if (!running.length) throw new Error("Their follow-ups already stopped.");
    return {
      intents: running.map((e): Intent => ({ op: "transition", machine: "enrollment", name: "theyAnswered", key: e.key })),
      value: { message: `Stopped the follow-ups to ${String(running[0].data.contactName ?? "them")}` },
    };
  },
  /** Whether Canon can see replies to the caller's own email. */
  mailbox(_ctx, reads) {
    return { value: { linked: (reads.senders as Array<{ status?: string }>).some((s) => s.status === "ok") } };
  },
  completeCall(ctx, reads) {
    const key = oneKey(ctx);
    const [atText, observedText, outcome] = String(ctx.args.result).split("~");
    const at = Number(atText), observedAt = Number(observedText);
    const activity = String(ctx.args.activity), rep = String(ctx.args.rep), contact = String(ctx.args.contact);
    const byKey: Record<string, Intent[]> = { [key]: [] };
    const logged = reads.logged as ReadDoc[];
    const enrollments = reads.enrollments as ReadDoc[];
    const eligible = (reads.tasks as ReadDoc[]).filter((t) => t.data.kind === "call" && t.data.state === "open" &&
      t.owner === rep && t.data.contact === contact && t.createdAt <= at && enrollments.some((e) =>
        e.data.sequence === t.data.sequence && Number(e.data.stepIndex) === Number(t.data.stepIndex) &&
        ["active", "paused"].includes(String(e.data.state))));
    // One activity can satisfy at most one step. Concurrent eligible tasks need an explicit correlation.
    const task = logged.length === 1 && logged[0].data.contact === contact && logged[0].owner === rep ? logged[0]
      : logged.length === 0 && eligible.length === 1 ? eligible[0] : null;
    if (!task || Number(task.data.callObservedAt ?? -1) >= observedAt) return { byKey };
    byKey[key].push({ op: "patch", collection: "tasks", key: task.key,
      data: { callActivity: activity, callAt: at, callOutcome: outcome, callObservedAt: observedAt },
      expect: [{ collection: "tasks", key: task.key, version: task.version }] });
    if (task.data.state === "open") byKey[key].push({ op: "transition", machine: "task", name: "callLogged", key: task.key });
    return { byKey };
  },
  /** A sequence's figures: its people by state and finish reason, and its tasks done, open and overdue (due before today, UTC). */
  sequenceStats(ctx, reads) {
    const enrollments = reads.enrollments as ReadDoc[];
    const tasks = reads.tasks as ReadDoc[];
    const today = new Date(ctx.now).toISOString().slice(0, 10);
    const open = tasks.filter((t) => t.data.state === "open");
    return { value: {
      enrolled: enrollments.length,
      active: enrollments.filter((e) => ["pending", "active", "held"].includes(String(e.data.state))).length,
      finished: enrollments.filter((e) => e.data.state === "finished").length,
      tasksDone: tasks.filter((t) => t.data.state === "done").length,
      tasksOpen: open.length,
      tasksOverdue: open.filter((t) => String(t.data.dueDay) < today).length,
      byState: tally(enrollments.map((e) => String(e.data.state)), STATE_LABEL),
      byFinish: tally(enrollments.filter((e) => e.data.finishReason).map((e) => String(e.data.finishReason)), FINISH_LABEL),
      byStep: tally(tasks.map((t) => `Step ${Number(t.data.stepIndex) + 1}`), {}).sort((a, b) => a.label.localeCompare(b.label)),
    } };
  },
  /** One person into a sequence from their page (plan §2, "one contact"). Into a running sequence they start now. */
  enrollOne(ctx, reads) {
    const sequence = usable(reads.sequence);
    const { people, skipped } = screen(sequence, reads, ctx.now);
    if (!(reads.person as Person[]).length) throw new Error("You can't see that person.");
    if (!people.length) throw new Error(`${skipped[0].name} can't be added: ${skipped[0].why}.`);
    const starts = sequence.data.status === "active";
    return {
      intents: [enrollment(sequence.key, starts ? ctx.now : null, people[0], ctx.caller.userId)],
      value: { message: `${people[0].name ?? "They"} ${starts ? "start" : "will start when it launches"} in ${String(sequence.data.name)}` },
    };
  },
  /** People picked by name into a sequence: the ones it can take, and why it left the others out. */
  enrollPeople(ctx, reads) {
    const sequence = usable(reads.sequence);
    const { people, skipped } = screen(sequence, reads, ctx.now);
    if (!people.length) throw new Error(skipped.length ? `Nobody was added. ${leftOut(skipped)}` : "Choose at least one person you can see.");
    return {
      intents: people.map((p) => enrollment(sequence.key, sequence.data.status === "active" ? ctx.now : null, p, ctx.caller.userId)),
      value: { message: [`Added ${count(people.length)}.`, leftOut(skipped)].filter(Boolean).join(" ") },
    };
  },
  /**
   * Follow-ups to the people someone chose, ready to look over and launch: their first email, two short nudges in the
   * same thread, and the people. Nothing starts until they launch it.
   */
  startFollowUp(ctx, reads) {
    const message = String(ctx.args.message).trim();
    if (!message.replace(/^(hi|hello|hey)?\s*\{\{[^}]*\}\}\s*[,!.]?/i, "").trim()) throw new Error("Write your first email.");
    if (!String(ctx.args.subject).trim()) throw new Error("Write a subject for your first email.");
    const key = `${ctx.caller.userId}-${ctx.now}`;
    const steps = [
      { delayDays: 0, subject: String(ctx.args.subject).trim(), body: message },
      { delayDays: 3, body: 'Hi {{firstName | default "there"}},\n\nDid you get a chance to read my note below?' },
      { delayDays: 5, body: 'Hi {{firstName | default "there"}},\n\nI\'ll leave it here. If this is worth a look later, just reply and I\'ll pick it up.' },
    ].map(({ delayDays, ...draft }, i) => ({ position: i + 1, kind: "manual_email" as const, delayDays, ...(i ? { thread: true } : {}), variants: [{ id: "A", weight: 100, ...draft }] }));
    const { people, skipped } = screen({ key, data: {} }, { ...reads, steps: steps.map((data) => ({ data })) }, ctx.now);
    if (!people.length) throw new Error(skipped.length ? `Nobody was added. ${leftOut(skipped)}` : "Choose at least one person you can see.");
    return {
      intents: [
        { op: "put", collection: "sequences", key, data: { name: String(ctx.args.name).trim(), owner: ctx.caller.userId, intervalType: "schedule_days" } },
        ...steps.map((data): Intent => ({ op: "put", collection: "steps", parentKey: key, data })),
        ...people.map((p) => enrollment(key, null, p, ctx.caller.userId)),
      ],
      value: { key, message: [`Added ${count(people.length)}. Look it over, then choose Launch.`, leftOut(skipped)].filter(Boolean).join(" ") },
    };
  },
  /**
   * A launched (or resumed) sequence's people, 500 of each a run, due now: the pending ones start, and the active ones
   * with nothing scheduled wake, so a task done while it was paused moves them on. Each one patched leaves the views
   * (they read people without `nextAt`), so the next run reads the next 500.
   */
  launchSequence(ctx, reads) {
    const key = oneKey(ctx);
    const sequence = reads.sequence as ReadDoc | null;
    const pending = reads.pending as ReadDoc[];
    const idle = reads.idle as ReadDoc[];
    if (!sequence || sequence.data.status !== "active") return { byKey: { [key]: [] } };
    // The first people start here, so their tasks are there when the rep looks; a long list starts on Canon's next minute.
    const now = pending.slice(0, START_AT_ONCE), later = pending.slice(START_AT_ONCE);
    const intents: Intent[] = now.map((e) => ({ op: "transition", machine: "enrollment", name: "start", key: e.key }));
    for (const e of [...later, ...idle]) intents.push({ op: "patch", collection: "enrollments", key: e.key, data: { nextAt: ctx.now }, expect: [{ collection: "enrollments", key: e.key, version: e.version }] });
    if (pending.length === 500 || idle.length === 500) intents.push({ op: "dirty", job: "launch", key });
    return { byKey: { [key]: intents } };
  },
  /**
   * Each due person's next step (plan §6): a step a rep does becomes a task on its day; once its task is done or
   * skipped, the person moves to the next step, planned from that day, or finishes after the last. Automatic steps
   * wait for Canon's outbox (launch refuses a sequence with one).
   */
  advance(ctx, reads) {
    const sequence = reads.sequence as ReadDoc | null;
    const steps = stepsOf((reads.steps as ReadDoc[]) ?? []);
    const s = scheduleOf(reads.schedule as ReadDoc | null);
    const interval = sequence?.data.intervalType === "calendar_days" ? "calendar_days" : "schedule_days";
    const byContact = new Map((reads.enrollments as ReadDoc[]).map((e) => [String(e.data.contact), e]));
    const tasks = reads.tasks as ReadDoc[];
    const byKey: Record<string, Intent[]> = {};
    for (const key of ctx.args.keys as string[]) {
      const contact = key.slice(key.indexOf("|") + 1);
      const e = byContact.get(contact);
      byKey[key] = [];
      if (!sequence || sequence.data.status !== "active" || !e || e.data.state !== "active") continue;
      const out = byKey[key];
      const expect = [{ collection: "enrollments", key: e.key, version: e.version }];
      let stepIndex = Number(e.data.stepIndex ?? 0);
      let lastDay = (e.data.lastDay as string | undefined) ?? null;
      // The first step counts its delay from the day the person started, kept, so a wake doesn't restart it.
      const startDay = (e.data.startDay as string | undefined) ?? firstDay(ctx.now, s);
      // Before 0.8 only the day was kept: they started on it at the earliest, whatever the time zone, and never before they were added.
      const startedAt = Number(e.data.startedAt ?? (e.data.startDay ? Math.max(e.createdAt, Date.parse(startDay) - DAY_MS) : ctx.now));
      const task = tasks.find((t) => t.data.contact === contact && Number(t.data.stepIndex) === stepIndex);
      if (task?.data.state === "open") {
        // They are back, or someone resumed them sooner: their task is one to do again.
        const today = localDate(ctx.now, s.timeZone);
        if (task.data.away) out.push({ op: "patch", collection: "tasks", key: task.key, data: String(task.data.dueDay) > today ? { dueDay: today } : {}, unset: ["away"], expect: [{ collection: "tasks", key: task.key, version: task.version }] });
        continue;
      }
      if (task) {
        stepIndex += 1;
        lastDay = localDate(Number(task.data.doneAt ?? ctx.now), s.timeZone);
        if (stepIndex >= steps.length) {
          out.push({ op: "patch", collection: "enrollments", key: e.key, data: { stepIndex, startedAt, lastDay }, expect });
          out.push({ op: "transition", machine: "enrollment", name: "complete", key: e.key });
          continue;
        }
      }
      const next = plan({ stepIndex, lastDay: lastDay ?? startDay }, steps, s, ctx.now, interval);
      if (next.done) continue;
      const step = steps[stepIndex];
      const due = next.nextAt <= ctx.now;
      out.push({ op: "patch", collection: "enrollments", key: e.key, expect,
        data: { stepIndex, startDay, startedAt, ...(lastDay ? { lastDay } : {}), ...(due ? {} : { nextAt: next.nextAt }) }, ...(due ? { unset: ["nextAt"] } : {}) });
      if (due && MANUAL_STEPS.includes(step.kind)) {
        out.push({ op: "put", collection: "tasks", data: {
          sequence: sequence.key, contact, stepIndex, kind: step.kind, dueDay: next.day,
          ...(e.owner ? { rep: e.owner } : {}), ...(step.note ? { note: step.note } : {}), ...(step.priority ? { priority: step.priority } : {}),
          ...(e.data.contactName ? { contactName: e.data.contactName } : {}), ...(e.data.title ? { title: e.data.title } : {}),
          ...(e.data.email ? { email: e.data.email } : {}), ...(e.data.linkedinUrl ? { linkedinUrl: e.data.linkedinUrl } : {}),
        } });
      }
    }
    return { byKey };
  },
  /** The audiences the caller can see, to add people from. */
  audienceList(_ctx, reads) {
    return { value: { audiences: reads.audiences } };
  },
  /**
   * Add people: the audience frozen now (docs/modules.md, "Audiences") as an enroll run, whose create dirties the
   * `snap` job's page 0. Nobody is enrolled until a person looks at the check and confirms.
   */
  startEnroll(ctx, reads) {
    const sequence = reads.sequence as ReadDoc | null;
    if (!sequence || sequence.data.status === "archived") throw new Error("That sequence is archived or gone.");
    const snap = (reads.snapshot as Array<{ id: string; count: number; pages: number }>)[0];
    const audience = (reads.audiences as Array<{ id: string; name: string }>).find((a) => a.id === ctx.args.audience);
    const data = { sequence: sequence.key, snapshot: snap.id, audience: String(ctx.args.audience), audienceName: audience?.name ?? "Audience", count: snap.count, pages: snap.pages };
    return { intents: [{ op: "op", name: "enrollRuns.create", data }], value: { key: snap.id, count: snap.count } };
  },
  /** One page of the audience copied into the run, then checked; page 0 reads the other pages too. */
  snapPage(ctx, reads) {
    const key = oneKey(ctx);
    const run = reads.run as ReadDoc | null;
    if (!run) return { byKey: { [key]: [] } };
    const page = String(ctx.args.page);
    const people = (reads.people as Person[]).map((p) => ({ id: p.id, ...(p.name ? { name: p.name } : {}), ...(p.title ? { title: p.title } : {}), ...(p.email ? { email: p.email } : {}), ...(p.linkedinUrl ? { linkedinUrl: p.linkedinUrl } : {}) }));
    const intents: Intent[] = [
      { op: "put", collection: "enrollPages", data: { run: run.key, page, ids: people.map((p) => p.id), people, nPeople: people.length } },
      { op: "dirty", job: "check", key: `${run.key}|${page}` },
    ];
    if (page === "0") for (let n = 1; n < Number(run.data.pages); n++) intents.push({ op: "dirty", job: "snap", key: `${run.key}|${n}` });
    return { byKey: { [key]: intents } };
  },
  /** Who on one page to skip and why (engine `skipReasons`): the review before a launch checks the do-not-contact list, which a job can't read. */
  checkPage(ctx, reads) {
    const key = oneKey(ctx);
    const [sheet] = reads.sheet as ReadDoc[];
    const sequence = reads.sequence as ReadDoc | null;
    if (!sheet || !sequence) return { byKey: { [key]: [] } };
    const people = (sheet.data.people as Person[] | undefined) ?? [];
    const existing = reads.existing as ReadDoc[];
    const { enroll, skipped } = skipReasons(people.map((p) => ({ id: p.id, email: p.email, linkedinUrl: p.linkedinUrl, fields: fieldsOf(p) })), {
      suppressed: new Map(),
      activeElsewhere: new Set(existing.filter((e) => ACTIVE.includes(String(e.data.state))).map((e) => String(e.data.contact))),
      enrolledBefore: new Set(existing.filter((e) => e.data.sequence === sequence.key).map((e) => String(e.data.contact))),
      addPolicy: (sequence.data.addPolicy as "once" | "if_not_active" | "any" | undefined) ?? "once",
      lastContactedAt: new Map(), contactLatencyDays: 0, steps: stepsOf(reads.steps as ReadDoc[]), now: ctx.now, checkable: CHECKABLE,
    });
    const names = new Map(people.map((p) => [p.id, p.name]));
    const run = reads.run as ReadDoc | null;
    const intents: Intent[] = [{
      op: "patch", collection: "enrollPages", key: sheet.key, expect: [{ collection: "enrollPages", key: sheet.key, version: sheet.version }],
      data: { enroll, skipped: skipped.map((s) => ({ ...s, ...(names.get(s.id) ? { name: names.get(s.id) } : {}) })), nEnroll: enroll.length, nSkipped: skipped.length },
    }];
    // Confirmed before this page was checked: its enrollment waited on this check, so the check starts it.
    if (run?.data.status === "enrolling") intents.push({ op: "dirty", job: "enroll", key: `${run.key}|${String(ctx.args.page)}` });
    return { byKey: { [key]: intents } };
  },
  /**
   * One checked page enrolled, after the run was confirmed: anyone who became active elsewhere since is left out. A page
   * not copied or checked yet does nothing here; its check dirties this key again when it finishes, so the order of
   * confirming and checking never loses anyone. Page 0 dirties the other pages.
   */
  enrollPage(ctx, reads) {
    const key = oneKey(ctx);
    const run = reads.run as ReadDoc | null;
    const [sheet] = reads.sheet as ReadDoc[];
    const sequence = reads.sequence as ReadDoc | null;
    const rest: Intent[] = run && String(ctx.args.page) === "0" ? Array.from({ length: Math.max(0, Number(run.data.pages) - 1) }, (_, i) => ({ op: "dirty" as const, job: "enroll", key: `${run.key}|${i + 1}` })) : [];
    if (!run || !sequence || run.data.status !== "enrolling") return { byKey: { [key]: [] } };
    if (!sheet || !Array.isArray(sheet.data.enroll)) return { byKey: { [key]: rest } };
    const taken = new Set((reads.existing as ReadDoc[]).filter((e) => ACTIVE.includes(String(e.data.state)) || e.data.sequence === sequence.key).map((e) => String(e.data.contact)));
    const people = new Map(((sheet.data.people as Person[] | undefined) ?? []).map((p) => [p.id, p]));
    const ids = ((sheet.data.enroll as string[] | undefined) ?? []).filter((id) => !taken.has(id));
    const intents = ids.map((id) => enrollment(sequence.key, sequence.data.status === "active" ? ctx.now : null, people.get(id) ?? { id }, sequence.owner, run.key));
    intents.push({ op: "patch", collection: "enrollPages", key: sheet.key, data: { nEnrolled: ids.length + Number(sheet.data.nEnrolled ?? 0) } }, ...rest);
    return { byKey: { [key]: intents } };
  },
  /** The steps in the order dragged: each moved step's position, 1 up, checked against the order the page read. */
  reorderSteps(ctx, reads) {
    const steps = reads.steps as ReadDoc[];
    const keys = (ctx.args.keys as string[]) ?? [];
    const byKey = new Map(steps.map((s) => [s.key, s]));
    if (keys.length !== steps.length || keys.some((k) => !byKey.has(k))) throw new Error("The steps changed since the page read them. Reload and drag again.");
    const intents: Intent[] = keys.flatMap((key, i) => {
      const step = byKey.get(key)!;
      return step.data.position === i + 1 ? [] : [{ op: "patch" as const, collection: "steps", key, data: { position: i + 1 }, expect: [{ collection: "steps", key, version: step.version }] }];
    });
    return { intents, value: { moved: intents.length } };
  },
  timeline(ctx, reads) {
    const sequence = reads.sequence as ReadDoc | null;
    if (!sequence) return { value: { rows: [] } };
    const steps = stepsOf((reads.steps as ReadDoc[]) ?? []);
    if (steps.some((step) => !MANUAL_STEPS.includes(step.kind))) {
      const rows = steps.map(({ kind }, i) => ({
        n: i + 1, kind: KIND_LABEL[kind], day: null,
        who: MANUAL_STEPS.includes(kind) ? "Rep task after launch"
          : kind === "auto_email" ? "Blocks launch. Choose Manual email." : "Blocks launch. Choose LinkedIn task.",
      }));
      return { value: { rows } };
    }
    const s = scheduleOf(reads.schedule as ReadDoc | null);
    const interval = sequence.data.intervalType === "calendar_days" ? "calendar_days" : "schedule_days";
    const rows: Array<{ n: number; kind: string; day: string; who: string }> = [];
    let lastDay: string | null = null;
    for (let i = 0; i < steps.length; i++) {
      const next = plan({ stepIndex: i, lastDay }, steps, s, ctx.now, interval);
      if (next.done) break;
      rows.push({ n: i + 1, kind: KIND_LABEL[steps[i].kind], day: next.day, who: "Rep task" });
      lastDay = next.day;
    }
    return { value: { rows } };
  },
};
