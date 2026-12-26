var MANUAL_STEPS = ["manual_email", "linkedin_task", "call", "task"];
var stepChannels = (kinds) => [...new Set(kinds.flatMap((k) => k === "auto_email" || k === "manual_email" ? ["email"] : k === "call" ? ["voice"] : k === "task" ? [] : ["linkedin"]))];
var notToBeContacted = (verdicts, channels) => channels.some((c) => verdicts?.[c]?.reasons.some((r) => r.code !== "suppression.bounce"));
var DAY_MS = 864e5;
var parts = (ms, timeZone) => {
  const p = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms));
  const get = (t) => Number(p.find((x) => x.type === t)?.value);
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), min: get("minute"), s: get("second") };
};
function localDate(ms, timeZone) {
  const { y, m, d } = parts(ms, timeZone);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
var minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
function zonedMs(date, hhmm, timeZone) {
  const guess = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), 0, minutesOf(hhmm));
  const offset = (ms) => {
    const p = parts(ms, timeZone);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(ms / 1e3) * 1e3;
  };
  const first = guess - offset(guess);
  return guess - offset(first);
}
var addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
var weekday = (date) => (/* @__PURE__ */ new Date(`${date}T00:00:00Z`)).getUTCDay();
var isOpenDay = (date, s) => s.days.includes(weekday(date)) && !s.holidays.includes(date);
function nextOpenDay(date, s) {
  let d = date;
  for (let i = 0; i < 400 && !isOpenDay(d, s); i++) d = addDays(d, 1);
  return d;
}
function addScheduleDays(date, n, s) {
  let d = nextOpenDay(date, s);
  for (let i = 0; i < n; i++) d = nextOpenDay(addDays(d, 1), s);
  return d;
}
function firstDay(now, s) {
  const today = localDate(now, s.timeZone);
  const { h, min } = parts(now, s.timeZone);
  return isOpenDay(today, s) && h * 60 + min < minutesOf(s.end) ? today : nextOpenDay(addDays(today, 1), s);
}
function plan(pos, steps, s, now, interval = "schedule_days") {
  const step = steps[pos.stepIndex];
  if (!step) return { done: true };
  const base = pos.lastDay ?? firstDay(now, s);
  const day = interval === "schedule_days" ? addScheduleDays(base, step.delayDays, s) : nextOpenDay(addDays(base, step.delayDays), s);
  return { done: false, stepIndex: pos.stepIndex, day, nextAt: Math.max(zonedMs(day, s.start, s.timeZone), now) };
}

var OOO_HOLD_DAYS = 7;
var MERGE = /\{\{\s*([a-zA-Z][\w.]*)\s*(?:\|\s*default\s+"([^"]*)")?\s*\}\}/g;
function unresolvedFields(template, fields) {
  const out = [];
  for (const [, name, fallback] of template.matchAll(MERGE)) {
    const v = fields[name];
    if ((v === void 0 || v === null || v === "") && fallback === void 0 && !out.includes(name)) out.push(name);
  }
  return out;
}
function skipReasons(contacts, c) {
  const usesEmail = c.steps.some((s) => s.kind === "auto_email" || s.kind === "manual_email");
  const usesLinkedin = c.steps.some((s) => s.kind === "linkedin_invite" || s.kind === "linkedin_message");
  const templates = c.steps.flatMap((s) => (s.variants ?? []).flatMap((v) => [v.subject ?? "", v.body]));
  const enroll = [];
  const skipped = [];
  for (const p of contacts) {
    const last = c.lastContactedAt.get(p.id);
    const reason = c.suppressed.has(p.id) ? "suppressed" : c.activeElsewhere.has(p.id) ? "active_elsewhere" : usesEmail && !p.email ? "no_email" : usesLinkedin && !p.linkedinUrl ? "no_linkedin" : c.enrolledBefore.has(p.id) && c.addPolicy === "once" ? "enrolled_before" : last !== void 0 && c.now - last < c.contactLatencyDays * DAY_MS ? "contacted_recently" : templates.some((t) => unresolvedFields(t, p.fields).some((f) => !c.checkable || c.checkable.includes(f))) ? "unresolved_field" : null;
    if (reason) skipped.push({ id: p.id, reason });
    else enroll.push(p.id);
  }
  return { enroll, skipped };
}
function onOutcome(o, timeZone) {
  switch (o.kind) {
    case "reply":
      return { transition: "finish", finishReason: "replied" };
    case "bounce":
      return o.hard === false ? { transition: "none" } : { transition: "finish", finishReason: "bounced" };
    case "unsubscribe":
      return { transition: "finish", finishReason: "unsubscribed" };
    case "meeting":
      return { transition: "finish", finishReason: "meeting" };
    case "opportunity":
      return { transition: "finish", finishReason: "opportunity" };
    case "auto_reply":
      return { transition: "hold", holdUntil: o.returnOn ?? addDays(localDate(o.at, timeZone), OOO_HOLD_DAYS) };
    case "call_logged":
      return { transition: "complete_task" };
    case "accepted":
      return { transition: "none" };
  }
}
function hear(o, e, s, now) {
  if (e.state === "finished" || o.at < e.addedAt) return null;
  const effect = onOutcome(o, s.timeZone);
  if (effect.transition === "finish") return { finish: effect.finishReason };
  if (effect.transition !== "hold" || e.state === "paused") return null;
  const day = nextOpenDay(effect.holdUntil, s), hold = zonedMs(day, s.start, s.timeZone);
  return hold <= now || e.state === "held" && hold <= (e.nextAt ?? 0) ? null : { hold, day };
}

var scheduleOf = (doc) => doc ? { days: (doc.data.days ?? []).map(Number), start: String(doc.data.start), end: String(doc.data.end), timeZone: String(doc.data.timeZone), holidays: doc.data.holidays ?? [] } : { days: [1, 2, 3, 4, 5], start: "08:00", end: "17:00", timeZone: "America/New_York", holidays: [] };
var KIND_LABEL = {
  auto_email: "Automatic email",
  manual_email: "Manual email",
  linkedin_invite: "LinkedIn invite",
  linkedin_message: "LinkedIn message",
  linkedin_task: "LinkedIn task",
  call: "Call",
  task: "Task"
};
var ACTIVE = ["pending", "active", "held", "paused"];
var SKIP_LABEL = {
  suppressed: "they're on the do-not-contact list",
  active_elsewhere: "they already have follow-ups running",
  no_email: "they have no email",
  no_linkedin: "they have no LinkedIn URL",
  enrolled_before: "they were in this sequence before",
  contacted_recently: "they were contacted recently",
  unresolved_field: "a merge field can't be filled for them"
};
var CHECKABLE = ["firstName", "lastName", "name", "title"];
var fieldsOf = (p) => {
  const parts2 = (p.name ?? "").trim().split(/\s+/).filter(Boolean);
  return { name: p.name ?? null, firstName: parts2[0] ?? null, lastName: parts2.length > 1 ? parts2[parts2.length - 1] : null, title: p.title ?? null };
};
var stepsOf = (docs) => docs.map((d) => d.data).sort((a, b) => a.position - b.position);
var oneKey = (ctx) => ctx.args.keys[0];
var STATE_LABEL = { pending: "Pending", active: "Active", held: "Out of office", paused: "Paused", finished: "Finished" };
var FINISH_LABEL = {
  completed: "No answer",
  replied: "They answered",
  bounced: "Email bounced",
  unsubscribed: "Not to be contacted",
  meeting: "Meeting planned",
  opportunity: "Joined an open deal",
  manual: "Finished by hand",
  failed: "Failed"
};
var BUYER_KIND = { reply: "reply", auto_reply: "auto_reply", bounce: "bounce", unsubscribe: "unsubscribe", deal: "opportunity" };
var NOT_MEETING = ["canceled", "no_show", "rescheduled"];
var outcomeKey = (o) => [o.kind, o.at, ...o.returnOn ?? o.channel ? [o.returnOn ?? o.channel] : []].join("~");
var outcomeOf = (text) => {
  const [kind, at, more] = text.split("~");
  return { kind, at: Number(at), ...!more ? {} : kind === "unsubscribe" ? { channel: more } : { returnOn: more } };
};
var count = (n) => n === 1 ? "1 person" : `${n} people`;
var usable = (sequence) => {
  const s = sequence;
  if (!s || s.data.status === "archived") throw new Error("That sequence is archived or gone.");
  return s;
};
function screen(sequence, reads, now) {
  const people = [...new Map(reads.person.map((p) => [p.id, p])).values()];
  const existing = reads.existing, steps = stepsOf(reads.steps), channels = stepChannels(steps.map((s) => s.kind));
  const { enroll, skipped } = skipReasons(people.map((p) => ({ id: p.id, email: p.email, linkedinUrl: p.linkedinUrl, fields: fieldsOf(p) })), {
    suppressed: new Map(people.filter((p) => notToBeContacted(p.suppression, channels)).map((p) => [p.id, SKIP_LABEL.suppressed])),
    activeElsewhere: new Set(existing.filter((e) => ACTIVE.includes(String(e.data.state))).map((e) => String(e.data.contact))),
    enrolledBefore: new Set(existing.filter((e) => e.data.sequence === sequence.key).map((e) => String(e.data.contact))),
    addPolicy: "once",
    lastContactedAt: /* @__PURE__ */ new Map(),
    contactLatencyDays: 0,
    steps,
    now,
    checkable: CHECKABLE
  });
  const names = new Map(people.map((p) => [p.id, p.name ?? "This person"]));
  return { people: people.filter((p) => enroll.includes(p.id)), skipped: skipped.map((s) => ({ name: names.get(s.id), why: SKIP_LABEL[s.reason] })) };
}
var leftOut = (skipped) => skipped.length ? `Left out: ${skipped.slice(0, 5).map((s) => `${s.name} (${s.why})`).join(", ")}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ""}.` : "";
var START_AT_ONCE = 100;
var enrollment = (sequence, startAt, p, rep, run) => ({ op: "put", collection: "enrollments", data: {
  sequence,
  contact: p.id,
  stepIndex: 0,
  ...run ? { run } : {},
  ...rep ? { rep } : {},
  ...startAt === null ? {} : { nextAt: startAt },
  ...p.name ? { contactName: p.name } : {},
  ...p.title ? { title: p.title } : {},
  ...p.email ? { email: p.email } : {},
  ...p.linkedinUrl ? { linkedinUrl: p.linkedinUrl } : {}
} });
var tally = (values, labels) => {
  const counts = /* @__PURE__ */ new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].map(([k, count2]) => ({ label: labels[k] ?? k, count: count2 }));
};
var calls = {
  recentPeople(_ctx, reads) {
    const people = new Map(reads.people.map((p) => [p.id, p]));
    const seen = /* @__PURE__ */ new Set();
    const rows = [];
    for (const task of reads.tasks) {
      const person = people.get(String(task.data.contact));
      if (!person || seen.has(person.id)) continue;
      seen.add(person.id);
      rows.push({
        person: person.id,
        name: person.name ?? "Person record",
        title: person.title ?? null,
        company: person.companyId ?? null,
        companyLink: person.companyId ? "Company record" : null,
        callAt: task.data.callAt
      });
    }
    return { value: { rows } };
  },
  /** A logged call completes its task; a planned meeting is an answer from everyone in it. */
  onActivities(ctx) {
    const keys = /* @__PURE__ */ new Set();
    const answered = /* @__PURE__ */ new Set();
    for (const change of ctx.args.changes) {
      const a = change.after, was = change.before;
      if (a?.kind === "meeting" && typeof a.at === "number" && Number.isFinite(a.at) && !NOT_MEETING.includes(String(a.outcome))) {
        if (was && was.at === a.at && was.personId === a.personId && !NOT_MEETING.includes(String(was.outcome))) continue;
        const event = outcomeKey({ kind: "meeting", at: Math.min(change.at, a.at) });
        for (const person of /* @__PURE__ */ new Set([...typeof a.personId === "string" ? [a.personId] : [], ...change.targets?.people ?? [], ...change.targets?.merged ?? []])) answered.add(`${person}|${event}`);
        continue;
      }
      if (!a || a.kind !== "call" || a.direction !== "outbound" || typeof a.ownerId !== "string" || typeof a.at !== "number" || !Number.isFinite(a.at) || typeof a.outcome !== "string" || !["connected", "no_answer", "left_voicemail", "busy", "wrong_number"].includes(a.outcome)) continue;
      const people = typeof a.personId === "string" ? [a.personId] : change.targets?.people ?? [];
      if (people.length !== 1) continue;
      keys.add(`${a.ownerId}|${people[0]}|${change.id}|${a.at}~${change.at}~${a.outcome}`);
    }
    return { intents: [
      ...[...keys].map((key) => ({ op: "dirty", job: "callLogged", key })),
      ...[...answered].map((key) => ({ op: "dirty", job: "answered", key }))
    ] };
  },
  /** What Canon saw of the people it knows: an email a member sent may complete its task, and anything else is an answer. */
  onBuyers(ctx) {
    const intents = /* @__PURE__ */ new Map();
    const dirty = (job, key) => intents.set(`${job} ${key}`, { op: "dirty", job, key });
    for (const { after } of ctx.args.items) {
      if (!after || typeof after.person !== "string" || typeof after.at !== "number") continue;
      if (after.kind === "sent") {
        if (typeof after.member === "string") dirty("emailSent", `${after.member}|${after.person}|${after.at}`);
        continue;
      }
      const kind = BUYER_KIND[String(after.kind)];
      if (kind) dirty("answered", `${after.person}|${outcomeKey({ kind, at: after.at, ...typeof after.returnOn === "string" ? { returnOn: after.returnOn } : {}, ...kind === "unsubscribe" && typeof after.channel === "string" ? { channel: after.channel } : {} })}`);
    }
    return { intents: [...intents.values()] };
  },
  /** Every sequence a person who answered is still in, each stopped or held by its own settings. */
  answered(ctx, reads) {
    const key = oneKey(ctx);
    const running = reads.enrollments.filter((e) => ACTIVE.includes(String(e.data.state)));
    return { byKey: { [key]: running.map((e) => ({ op: "dirty", job: "stop", key: `${String(e.data.sequence)}|${key}` })) } };
  },
  /** One person's follow-ups in one sequence, after what was heard of them (engine `hear`). */
  stop(ctx, reads) {
    const key = oneKey(ctx);
    const sequence = reads.sequence;
    const [e] = reads.enrollments;
    const o = outcomeOf(key.split("|")[2]);
    if (!e || o.kind === "meeting" && sequence?.data.stopOnMeeting === false || o.kind === "opportunity" && sequence?.data.stopOnOpenDeal === false) return { byKey: { [key]: [] } };
    if (o.channel && !stepChannels(stepsOf(reads.steps).map((s) => s.kind)).some((c) => c === o.channel)) return { byKey: { [key]: [] } };
    const does = hear(o, { state: String(e.data.state), addedAt: e.createdAt, nextAt: e.data.nextAt }, scheduleOf(reads.schedule), ctx.now);
    if (!does) return { byKey: { [key]: [] } };
    if ("finish" in does) return { byKey: { [key]: [{ op: "transition", machine: "enrollment", name: "answered", key: e.key, args: { why: does.finish } }] } };
    return { byKey: { [key]: [
      { op: "transition", machine: "enrollment", name: "hold", key: e.key, args: { until: does.hold } },
      // Its open task waits with them: off the list until they are back (`advance`), and due that day.
      ...reads.tasks.filter((t) => t.data.state === "open").map((t) => ({ op: "patch", collection: "tasks", key: t.key, data: { away: true, ...String(t.data.dueDay) < does.day ? { dueDay: does.day } : {} }, expect: [{ collection: "tasks", key: t.key, version: t.version }] }))
    ] } };
  },
  /** An email a rep sent, from Canon or from their own linked mailbox, completes their one open email task for that person. */
  completeEmail(ctx, reads) {
    const key = oneKey(ctx);
    const rep = String(ctx.args.rep), at = Number(ctx.args.at);
    const enrollments = reads.enrollments;
    const open = reads.tasks.filter((t) => t.owner === rep && t.createdAt <= at && enrollments.some((e) => e.data.sequence === t.data.sequence && Number(e.data.stepIndex) === Number(t.data.stepIndex) && ["active", "held", "paused"].includes(String(e.data.state))));
    return { byKey: { [key]: open.length === 1 ? [{ op: "transition", machine: "task", name: "emailSent", key: open[0].key, args: { at } }] : [] } };
  },
  /** "They answered": a person who can see a reply that Canon can't stops that buyer's follow-ups, all of their own. */
  theyAnswered(_ctx, reads) {
    const running = reads.enrollments.filter((e) => ACTIVE.includes(String(e.data.state)));
    if (!running.length) throw new Error("Their follow-ups already stopped.");
    return {
      intents: running.map((e) => ({ op: "transition", machine: "enrollment", name: "theyAnswered", key: e.key })),
      value: { message: `Stopped the follow-ups to ${String(running[0].data.contactName ?? "them")}` }
    };
  },
  /** Whether Canon can see replies to the caller's own email. */
  mailbox(_ctx, reads) {
    return { value: { linked: reads.senders.some((s) => s.status === "ok") } };
  },
  completeCall(ctx, reads) {
    const key = oneKey(ctx);
    const [atText, observedText, outcome] = String(ctx.args.result).split("~");
    const at = Number(atText), observedAt = Number(observedText);
    const activity = String(ctx.args.activity), rep = String(ctx.args.rep), contact = String(ctx.args.contact);
    const byKey = { [key]: [] };
    const logged = reads.logged;
    const enrollments = reads.enrollments;
    const eligible = reads.tasks.filter((t) => t.data.kind === "call" && t.data.state === "open" && t.owner === rep && t.data.contact === contact && t.createdAt <= at && enrollments.some((e) => e.data.sequence === t.data.sequence && Number(e.data.stepIndex) === Number(t.data.stepIndex) && ["active", "paused"].includes(String(e.data.state))));
    const task = logged.length === 1 && logged[0].data.contact === contact && logged[0].owner === rep ? logged[0] : logged.length === 0 && eligible.length === 1 ? eligible[0] : null;
    if (!task || Number(task.data.callObservedAt ?? -1) >= observedAt) return { byKey };
    byKey[key].push({
      op: "patch",
      collection: "tasks",
      key: task.key,
      data: { callActivity: activity, callAt: at, callOutcome: outcome, callObservedAt: observedAt },
      expect: [{ collection: "tasks", key: task.key, version: task.version }]
    });
    if (task.data.state === "open") byKey[key].push({ op: "transition", machine: "task", name: "callLogged", key: task.key });
    return { byKey };
  },
  /** A sequence's figures: its people by state and finish reason, and its tasks done, open and overdue (due before today, UTC). */
  sequenceStats(ctx, reads) {
    const enrollments = reads.enrollments;
    const tasks = reads.tasks;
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
      byStep: tally(tasks.map((t) => `Step ${Number(t.data.stepIndex) + 1}`), {}).sort((a, b) => a.label.localeCompare(b.label))
    } };
  },
  /** One person into a sequence from their page (plan §2, "one contact"). Into a running sequence they start now. */
  enrollOne(ctx, reads) {
    const sequence = usable(reads.sequence);
    const { people, skipped } = screen(sequence, reads, ctx.now);
    if (!reads.person.length) throw new Error("You can't see that person.");
    if (!people.length) throw new Error(`${skipped[0].name} can't be added: ${skipped[0].why}.`);
    const starts = sequence.data.status === "active";
    return {
      intents: [enrollment(sequence.key, starts ? ctx.now : null, people[0], ctx.caller.userId)],
      value: { message: `${people[0].name ?? "They"} ${starts ? "start" : "will start when it launches"} in ${String(sequence.data.name)}` }
    };
  },
  /** People picked by name into a sequence: the ones it can take, and why it left the others out. */
  enrollPeople(ctx, reads) {
    const sequence = usable(reads.sequence);
    const { people, skipped } = screen(sequence, reads, ctx.now);
    if (!people.length) throw new Error(skipped.length ? `Nobody was added. ${leftOut(skipped)}` : "Choose at least one person you can see.");
    return {
      intents: people.map((p) => enrollment(sequence.key, sequence.data.status === "active" ? ctx.now : null, p, ctx.caller.userId)),
      value: { message: [`Added ${count(people.length)}.`, leftOut(skipped)].filter(Boolean).join(" ") }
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
      { delayDays: 5, body: `Hi {{firstName | default "there"}},

I'll leave it here. If this is worth a look later, just reply and I'll pick it up.` }
    ].map(({ delayDays, ...draft }, i) => ({ position: i + 1, kind: "manual_email", delayDays, ...i ? { thread: true } : {}, variants: [{ id: "A", weight: 100, ...draft }] }));
    const { people, skipped } = screen({ key, data: {} }, { ...reads, steps: steps.map((data) => ({ data })) }, ctx.now);
    if (!people.length) throw new Error(skipped.length ? `Nobody was added. ${leftOut(skipped)}` : "Choose at least one person you can see.");
    return {
      intents: [
        { op: "put", collection: "sequences", key, data: { name: String(ctx.args.name).trim(), owner: ctx.caller.userId, intervalType: "schedule_days" } },
        ...steps.map((data) => ({ op: "put", collection: "steps", parentKey: key, data })),
        ...people.map((p) => enrollment(key, null, p, ctx.caller.userId))
      ],
      value: { key, message: [`Added ${count(people.length)}. Look it over, then choose Launch.`, leftOut(skipped)].filter(Boolean).join(" ") }
    };
  },
  /**
   * A launched (or resumed) sequence's people, 500 of each a run, due now: the pending ones start, and the active ones
   * with nothing scheduled wake, so a task done while it was paused moves them on. Each one patched leaves the views
   * (they read people without `nextAt`), so the next run reads the next 500.
   */
  launchSequence(ctx, reads) {
    const key = oneKey(ctx);
    const sequence = reads.sequence;
    const pending = reads.pending;
    const idle = reads.idle;
    if (!sequence || sequence.data.status !== "active") return { byKey: { [key]: [] } };
    const now = pending.slice(0, START_AT_ONCE), later = pending.slice(START_AT_ONCE);
    const intents = now.map((e) => ({ op: "transition", machine: "enrollment", name: "start", key: e.key }));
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
    const sequence = reads.sequence;
    const steps = stepsOf(reads.steps ?? []);
    const s = scheduleOf(reads.schedule);
    const interval = sequence?.data.intervalType === "calendar_days" ? "calendar_days" : "schedule_days";
    const byContact = new Map(reads.enrollments.map((e) => [String(e.data.contact), e]));
    const tasks = reads.tasks;
    const byKey = {};
    for (const key of ctx.args.keys) {
      const contact = key.slice(key.indexOf("|") + 1);
      const e = byContact.get(contact);
      byKey[key] = [];
      if (!sequence || sequence.data.status !== "active" || !e || e.data.state !== "active") continue;
      const out = byKey[key];
      const expect = [{ collection: "enrollments", key: e.key, version: e.version }];
      let stepIndex = Number(e.data.stepIndex ?? 0);
      let lastDay = e.data.lastDay ?? null;
      const startDay = e.data.startDay ?? firstDay(ctx.now, s);
      const startedAt = Number(e.data.startedAt ?? (e.data.startDay ? Math.max(e.createdAt, Date.parse(startDay) - DAY_MS) : ctx.now));
      const task = tasks.find((t) => t.data.contact === contact && Number(t.data.stepIndex) === stepIndex);
      if (task?.data.state === "open") {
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
      out.push({
        op: "patch",
        collection: "enrollments",
        key: e.key,
        expect,
        data: { stepIndex, startDay, startedAt, ...lastDay ? { lastDay } : {}, ...due ? {} : { nextAt: next.nextAt } },
        ...due ? { unset: ["nextAt"] } : {}
      });
      if (due && MANUAL_STEPS.includes(step.kind)) {
        out.push({ op: "put", collection: "tasks", data: {
          sequence: sequence.key,
          contact,
          stepIndex,
          kind: step.kind,
          dueDay: next.day,
          ...e.owner ? { rep: e.owner } : {},
          ...step.note ? { note: step.note } : {},
          ...step.priority ? { priority: step.priority } : {},
          ...e.data.contactName ? { contactName: e.data.contactName } : {},
          ...e.data.title ? { title: e.data.title } : {},
          ...e.data.email ? { email: e.data.email } : {},
          ...e.data.linkedinUrl ? { linkedinUrl: e.data.linkedinUrl } : {}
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
    const sequence = reads.sequence;
    if (!sequence || sequence.data.status === "archived") throw new Error("That sequence is archived or gone.");
    const snap = reads.snapshot[0];
    const audience = reads.audiences.find((a) => a.id === ctx.args.audience);
    const data = { sequence: sequence.key, snapshot: snap.id, audience: String(ctx.args.audience), audienceName: audience?.name ?? "Audience", count: snap.count, pages: snap.pages };
    return { intents: [{ op: "op", name: "enrollRuns.create", data }], value: { key: snap.id, count: snap.count } };
  },
  /** One page of the audience copied into the run, then checked; page 0 reads the other pages too. */
  snapPage(ctx, reads) {
    const key = oneKey(ctx);
    const run = reads.run;
    if (!run) return { byKey: { [key]: [] } };
    const page = String(ctx.args.page);
    const people = reads.people.map((p) => ({ id: p.id, ...p.name ? { name: p.name } : {}, ...p.title ? { title: p.title } : {}, ...p.email ? { email: p.email } : {}, ...p.linkedinUrl ? { linkedinUrl: p.linkedinUrl } : {} }));
    const intents = [
      { op: "put", collection: "enrollPages", data: { run: run.key, page, ids: people.map((p) => p.id), people, nPeople: people.length } },
      { op: "dirty", job: "check", key: `${run.key}|${page}` }
    ];
    if (page === "0") for (let n = 1; n < Number(run.data.pages); n++) intents.push({ op: "dirty", job: "snap", key: `${run.key}|${n}` });
    return { byKey: { [key]: intents } };
  },
  /** Who on one page to skip and why (engine `skipReasons`): the review before a launch checks the do-not-contact list, which a job can't read. */
  checkPage(ctx, reads) {
    const key = oneKey(ctx);
    const [sheet] = reads.sheet;
    const sequence = reads.sequence;
    if (!sheet || !sequence) return { byKey: { [key]: [] } };
    const people = sheet.data.people ?? [];
    const existing = reads.existing;
    const { enroll, skipped } = skipReasons(people.map((p) => ({ id: p.id, email: p.email, linkedinUrl: p.linkedinUrl, fields: fieldsOf(p) })), {
      suppressed: /* @__PURE__ */ new Map(),
      activeElsewhere: new Set(existing.filter((e) => ACTIVE.includes(String(e.data.state))).map((e) => String(e.data.contact))),
      enrolledBefore: new Set(existing.filter((e) => e.data.sequence === sequence.key).map((e) => String(e.data.contact))),
      addPolicy: sequence.data.addPolicy ?? "once",
      lastContactedAt: /* @__PURE__ */ new Map(),
      contactLatencyDays: 0,
      steps: stepsOf(reads.steps),
      now: ctx.now,
      checkable: CHECKABLE
    });
    const names = new Map(people.map((p) => [p.id, p.name]));
    const run = reads.run;
    const intents = [{
      op: "patch",
      collection: "enrollPages",
      key: sheet.key,
      expect: [{ collection: "enrollPages", key: sheet.key, version: sheet.version }],
      data: { enroll, skipped: skipped.map((s) => ({ ...s, ...names.get(s.id) ? { name: names.get(s.id) } : {} })), nEnroll: enroll.length, nSkipped: skipped.length }
    }];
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
    const run = reads.run;
    const [sheet] = reads.sheet;
    const sequence = reads.sequence;
    const rest = run && String(ctx.args.page) === "0" ? Array.from({ length: Math.max(0, Number(run.data.pages) - 1) }, (_, i) => ({ op: "dirty", job: "enroll", key: `${run.key}|${i + 1}` })) : [];
    if (!run || !sequence || run.data.status !== "enrolling") return { byKey: { [key]: [] } };
    if (!sheet || !Array.isArray(sheet.data.enroll)) return { byKey: { [key]: rest } };
    const taken = new Set(reads.existing.filter((e) => ACTIVE.includes(String(e.data.state)) || e.data.sequence === sequence.key).map((e) => String(e.data.contact)));
    const people = new Map((sheet.data.people ?? []).map((p) => [p.id, p]));
    const ids = (sheet.data.enroll ?? []).filter((id) => !taken.has(id));
    const intents = ids.map((id) => enrollment(sequence.key, sequence.data.status === "active" ? ctx.now : null, people.get(id) ?? { id }, sequence.owner, run.key));
    intents.push({ op: "patch", collection: "enrollPages", key: sheet.key, data: { nEnrolled: ids.length + Number(sheet.data.nEnrolled ?? 0) } }, ...rest);
    return { byKey: { [key]: intents } };
  },
  /** The steps in the order dragged: each moved step's position, 1 up, checked against the order the page read. */
  reorderSteps(ctx, reads) {
    const steps = reads.steps;
    const keys = ctx.args.keys ?? [];
    const byKey = new Map(steps.map((s) => [s.key, s]));
    if (keys.length !== steps.length || keys.some((k) => !byKey.has(k))) throw new Error("The steps changed since the page read them. Reload and drag again.");
    const intents = keys.flatMap((key, i) => {
      const step = byKey.get(key);
      return step.data.position === i + 1 ? [] : [{ op: "patch", collection: "steps", key, data: { position: i + 1 }, expect: [{ collection: "steps", key, version: step.version }] }];
    });
    return { intents, value: { moved: intents.length } };
  },
  timeline(ctx, reads) {
    const sequence = reads.sequence;
    if (!sequence) return { value: { rows: [] } };
    const steps = stepsOf(reads.steps ?? []);
    if (steps.some((step) => !MANUAL_STEPS.includes(step.kind))) {
      const rows2 = steps.map(({ kind }, i) => ({
        n: i + 1,
        kind: KIND_LABEL[kind],
        day: null,
        who: MANUAL_STEPS.includes(kind) ? "Rep task after launch" : kind === "auto_email" ? "Blocks launch. Choose Manual email." : "Blocks launch. Choose LinkedIn task."
      }));
      return { value: { rows: rows2 } };
    }
    const s = scheduleOf(reads.schedule);
    const interval = sequence.data.intervalType === "calendar_days" ? "calendar_days" : "schedule_days";
    const rows = [];
    let lastDay = null;
    for (let i = 0; i < steps.length; i++) {
      const next = plan({ stepIndex: i, lastDay }, steps, s, ctx.now, interval);
      if (next.done) break;
      rows.push({ n: i + 1, kind: KIND_LABEL[steps[i].kind], day: next.day, who: "Rep task" });
      lastDay = next.day;
    }
    return { value: { rows } };
  }
};
export {
  calls
};
