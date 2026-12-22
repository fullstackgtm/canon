import type { CallFunctions, Intent, MissingRead, ReadDoc, RecordChange } from "../../kernel/calls.ts";

type Person = { id: string; name?: string | null; phone?: string | null };
type CallTask = ReadDoc & { data: { contact: string; dueDay: string; sequence: string } };
type TaskSource = { key: string; sequence: string; dueDay: string };

/** Whether Canon could dial this number: the connector's own rule (lib/dialer/telnyx.ts toE164). */
export function dialable(raw: string | null | undefined): boolean {
  const text = (raw ?? "").trim();
  if (!text) return false;
  const digits = text.replace(/\D/g, "");
  if (text.startsWith("+")) return digits.length >= 8 && digits.length <= 15;
  if (digits.length === 10) return true;
  if (digits.length === 11 && digits.startsWith("1")) return true;
  return digits.startsWith("00") && digits.length >= 10 && digits.length <= 17;
}

export const calls: CallFunctions = {
  person(_ctx, reads) {
    return { value: reads.person };
  },
  audienceList(_ctx, reads) {
    return { value: { audiences: reads.audiences } };
  },
  /** Freeze the audience now and make it the caller's queue; the `fill` job reads its people in. */
  load(ctx, reads) {
    const snap = (reads.snapshot as Array<{ id: string; count: number }>)[0];
    if (!snap) throw new Error("Canon couldn't read that audience.");
    const audience = (reads.audiences as Array<{ id: string; name: string }>).find((a) => a.id === ctx.args.audience);
    const data = { source: "audience", audience: String(ctx.args.audience), audienceName: audience?.name ?? "Audience", snapshot: snap.id, audienceSnapshot: snap.id, count: snap.count };
    const queue = reads.queue as ReadDoc | null;
    const expect = [{ collection: "queues", key: ctx.caller.userId, version: queue?.version ?? null }];
    const intents: Intent[] = [queue ? { op: "op", name: "queues.reload", key: queue.key, data, expect } : { op: "op", name: "queues.create", data, expect }];
    return { intents, value: { count: snap.count } };
  },
  loadCallTasks(ctx, reads) {
    const read = reads.tasks as CallTask[] | MissingRead;
    if (!Array.isArray(read)) {
      const reasons = {
        not_installed: "No installed module provides call tasks. Install or update one that does, such as Sequences 0.6 or later.",
        off: "The module that provides call tasks is turned off.",
        not_provided: "The module chosen for call tasks does not provide them. An admin can choose another on Customization.",
      };
      return { value: { loaded: false, message: `${reasons[read.missing]} Your queue is unchanged.` } };
    }
    // Another provider may list tasks that aren't due yet.
    const cutoffDay = new Date(ctx.now).toISOString().slice(0, 10);
    const tasks = read.filter((t) => t.data.dueDay <= cutoffDay);
    if (!tasks.length) return { value: { loaded: false, message: `No open call tasks are due through today UTC.${read.length === 500 ? " Only the first 500 tasks were read." : ""} Your queue is unchanged.` } };
    const people = new Map((reads.people as Person[]).map((p) => [p.id, p]));
    const grouped = new Map<string, { person: Person; tasks: TaskSource[] }>();
    let withoutPhone = 0, unavailable = 0;
    for (const task of [...tasks].sort((a, b) => a.data.dueDay.localeCompare(b.data.dueDay))) {
      const person = people.get(task.data.contact);
      if (!person) { unavailable++; continue; }
      if (!dialable(person.phone)) { withoutPhone++; continue; }
      const item = grouped.get(person.id) ?? { person, tasks: [] };
      item.tasks.push({ key: task.key, sequence: task.data.sequence, dueDay: task.data.dueDay });
      grouped.set(person.id, item);
    }
    const duplicateTasks = tasks.length - unavailable - withoutPhone - grouped.size;
    const summary = `${tasks.length} due tasks read, ${grouped.size} distinct people with a dialable phone, ${withoutPhone} tasks without a dialable phone, ${unavailable} tasks with unavailable people, ${duplicateTasks} repeated tasks for queued people. First 500 tasks only, due through ${cutoffDay} UTC.${read.length === 500 ? " More due tasks may exist." : ""}`;
    if (!grouped.size) return { value: { loaded: false, message: `${summary} Your queue is unchanged.` } };
    const rep = ctx.caller.userId;
    const queue = reads.queue as ReadDoc | null;
    const items = reads.items as ReadDoc[];
    const prior = new Map(items.map((item) => [String(item.data.person), item]));
    const snapshot = `callTasks:${rep}:${ctx.now}:${queue?.version ?? 0}`;
    const intents: Intent[] = [{ op: "put", collection: "queues", key: rep,
      expect: [{ collection: "queues", key: rep, version: queue?.version ?? null }, ...items.map((item) => ({ collection: "items", key: item.key, version: item.version }))],
      data: { rep, source: "sequences", audienceName: "Due call tasks", snapshot, count: tasks.length, loadedAt: ctx.now,
        queued: grouped.size, withoutPhone, unavailable, duplicateTasks, cutoffDay, summary } }];
    let position = 0;
    for (const [personId, { person, tasks: sourceTasks }] of grouped) {
      const item = prior.get(personId);
      const key = `${rep}|${personId}`;
      intents.push({ op: "put", collection: "items", key, expect: [{ collection: "items", key, version: item?.version ?? null }],
        data: { rep, person: personId, name: person.name || "Unnamed", phone: String(person.phone), queue: snapshot, position: ++position, source: "sequences", sourceTasks } });
      if (item && item.data.state !== "queued") intents.push({ op: "transition", machine: "item", name: "reload", key });
    }
    for (const item of items) if (!grouped.has(String(item.data.person))) intents.push({ op: "delete", collection: "items", key: item.key });
    return { intents, value: { loaded: true, count: grouped.size, message: `${summary} Queue replaced.` } };
  },
  /**
   * The queue's people, in the audience's order: those with a number Canon can dial, the first 500. A person queued
   * before keeps their place in the new queue as someone to call; people of an earlier queue are dropped.
   */
  fillQueue(ctx, reads) {
    const key = String(ctx.args.rep);
    const queue = reads.queue as ReadDoc | null;
    if (!queue || !queue.data.audienceSnapshot || queue.data.source === "sequences") return { byKey: { [key]: [] } };
    const people = reads.people as Person[];
    const callable = people.filter((p) => dialable(p.phone));
    const snapshot = String(queue.data.snapshot);
    const intents: Intent[] = callable.map((p, position) => ({
      op: "put", collection: "items", key: `${key}|${p.id}`,
      data: { rep: key, person: p.id, name: p.name || "Unnamed", phone: String(p.phone), queue: snapshot, position: position + 1 },
    }));
    const kept = new Set(callable.map((p) => p.id));
    for (const item of reads.items as ReadDoc[]) {
      if (!kept.has(String(item.data.person))) intents.push({ op: "delete", collection: "items", key: item.key });
      else if (item.data.state !== "queued") intents.push({ op: "transition", machine: "item", name: "requeue", key: item.key });
    }
    intents.push({ op: "patch", collection: "queues", key: queue.key, expect: [{ collection: "queues", key: queue.key, version: queue.version }],
      data: { queued: callable.length, withoutPhone: people.length - callable.length } });
    return { byKey: { [key]: intents } };
  },
  /** A call Canon logged with a person: the rep who made it no longer has them to call. */
  onCalls(ctx) {
    const keys = new Set<string>();
    for (const change of ctx.args.changes as RecordChange[]) {
      const after = change.after;
      if (!after || after.kind !== "call" || change.before || typeof after.ownerId !== "string") continue;
      for (const person of new Set([...(change.targets?.people ?? []), ...(typeof after.personId === "string" ? [after.personId] : [])])) keys.add(`${after.ownerId}|${person}`);
    }
    return { intents: [...keys].map((key): Intent => ({ op: "dirty", job: "mark", key })) };
  },
  markCalled(ctx, reads) {
    const key = `${String(ctx.args.rep)}|${String(ctx.args.person)}`;
    const [item] = reads.item as ReadDoc[];
    if (!item || item.data.state !== "queued") return { byKey: { [key]: [] } };
    return { byKey: { [key]: [{ op: "transition", machine: "item", name: "called", key: item.key }] } };
  },
};
