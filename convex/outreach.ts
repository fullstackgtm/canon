/**
 * Whether the caller's emails, calls and meetings are getting answers (docs/gmail-sending.md, "What gets answers"):
 * everyone written to or called in a period, what came of each (lib/outreach.ts), the meetings held and the deals opened
 * since, and who to write to next. /dashboard/outreach and agents read the same answer. It needs no AI plan, and names
 * and counts only people the caller's role shows.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, type ActionCtx, type QueryCtx } from "./_generated/server";
import { rowsById } from "./associations";
import { companiesSeen, contactHistory, IDS_PER_READ, inBatches, readsHistory } from "./contactHistory";
import { currentContact, currentMembers, dealOfStream } from "./dealCommittee";
import { workspaceMembers } from "./permissions";
import { hiddenFields, may, ownerScope } from "./lib/access";
import { lowestThrough } from "./lib/collections";
import { mailGaps, type Unread } from "./lib/connectionStops";
import { waysToWrite } from "./lib/contactRules";
import { atCustomer, seesCustomers } from "./lib/customers";
import { meetingState } from "./lib/meetings";
import { addressesIn, ANSWERS, crmOf, groupsOf, outcomeOf, STATUSES, titleLabel, type Answer, type Call, type Grouped, type Line, type Meeting, type Outcome, type Status, type Told } from "./lib/outreach";
import { LIST_LIMIT_MAX, type ListFilter, type ListRow, type ProjectedThrough, type RegisterListRow } from "./lib/objects/listSpec";
import { didNotHappen } from "./lib/plays/model";
import type { RecordClient } from "./lib/recordClient";
import { emailEventValidator, linkedinEventValidator, textEventValidator, type Observation } from "./lib/signals/observations";
import { loggedAway } from "./lib/email/silence";
import { dayOrder } from "./lib/region";
import { moduleFollowUps, writtenByPlan } from "./lib/unanswered";
import { asListError } from "./objects";
import { callerClient, requireCaller, type ActionCaller } from "./records";
import { replyRate } from "../modules/kernel/sequences";

const DAY = 86_400_000;
/** The periods a person can ask for, in days up to now. */
export const PERIODS = [7, 30, 90, 365] as const;
/** Lines of each kind the first read takes, but for those that hold an email's text: only `lines` limits its bytes. */
const FIRST_LINES = 100;
const WITH_TEXT = ["sent", "logged"];
/** Log lines a later read takes, and the bytes: an email's text is as long as its writer made it. */
const LINES_PER_READ = 1000;
const BYTES_PER_READ = 4_000_000;
/** Reads of one kind of line. A period with more starts later, and says so. */
const LINE_READS = 12;
/** Pages of LIST_LIMIT_MAX calls, meetings or deals. */
const PAGES = 10;
/** Deals whose people one query reads. */
const DEALS_PER_READ = 25;
const REPLIES_READ = 30;
const MAILBOXES = 20;
/** People listed of each status and kind of answer, and meetings and deals: the counts are of all of them. */
const LISTED = 300;
/** People one read asks about, and reads at once: a query has a second. */
const PEOPLE_PER_READ = 25;
const READS_AT_ONCE = 3;
/** People suggested to write to next, and how many are looked at to find them. */
const ALIKE = 10;
const ALIKE_READ = 60;
const TITLES = 100;

/** Every kind of line an email, LinkedIn or a text leaves in a person's log. */
const LINE_KINDS = [...new Set([...emailEventValidator.members, ...linkedinEventValidator.members, ...textEventValidator.members].map((m) => m.fields.kind.value))];

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
const number = (x: unknown) => (typeof x === "number" ? x : null);

export type Reached = {
  id: string; name: string; title: string | null; company: { id: string; name: string } | null;
  /** Someone nobody should chase: they asked not to be written to or not now, answered a colleague, or a sequence or plan writes to them next. */
  leave: boolean;
} & Omit<Outcome, "refused" | "gap">;
type Named = { id: string; name: string };

export type Outreach = {
  days: number; from: number;
  /** Whose emails, calls and meetings: `mine`, `team`, `everyone` or a member's id. `choices`: what the caller may ask for; `members`: also any member's id. */
  whose: string; choices: string[]; members: boolean;
  /** People written to or called; each is in exactly one of `status`. `answers` splits those who answered. */
  people: number; status: Record<Status, number>; answers: Record<Answer, number>;
  /** People who answered or had time to and did not, and the share who answered, in percent. */
  judged: number; rate: number;
  /** The people counted, latest first within a status, at most LISTED of each status and kind of answer. */
  rows: Reached[];
  /** Null when the caller's role hides what they rest on. `unsaid`: past ones nobody said the outcome of. */
  meetings: { held: number; unsaid: number; rows: Array<Named & { at: number; people: Named[] }> } | null;
  /** Deals opened after the first email or call to someone on them, or at their company when they name nobody. `more`: older ones were not looked at. */
  deals: { count: number; more: boolean; rows: Array<Named & { at: number; people: Named[] }> } | null;
  /** The caller's role hides what calls rest on, so only messages count. */
  callsHidden: boolean;
  /** Mailboxes Canon could not read for some of the period, while someone's answer could have come. */
  unread: Unread[];
  /** Where answers came from. Someone who said no counts as one who did not answer: they are no reason to write to more like them. */
  groups: Grouped[];
  /** People like those who answered that nobody has written to or called. `like`: what they share. */
  next: { like: string[]; people: Array<Named & { title: string | null; company: string | null }> };
  /** There was more than one answer reads, so it starts at `from`, later than asked. */
  partial: boolean;
  projectedThrough: ProjectedThrough;
};

/** A line as the answer needs it, without what was written. */
function withoutText(body: Observation): Observation {
  if (body.type === "email" && body.event.kind !== "message") return { ...body, event: { ...body.event, body: "" } };
  if (body.type === "linkedin" && (body.event.kind === "message_sent" || body.event.kind === "sent")) return { ...body, event: { ...body.event, body: "" } };
  if (body.type === "text") return { ...body, event: { ...body.event, body: "" } };
  if (body.type === "linkedin" && body.event.kind === "invite_sent") return { ...body, event: { ...body.event, note: undefined } };
  return body;
}

type LoggedLine = Line & { contactId: string };
type Lines = { rows: LoggedLine[]; cursor: string | null; oldest: number | null };

/** One kind of line since `from`, latest first, by when it happened; `dated` false: those logged as they happened. */
const linesOf = (ctx: QueryCtx, { orgId, kind, dated, from }: { orgId: Id<"organizations">; kind: string; dated: boolean; from: number }) =>
  ctx.db.query("observations").withIndex("by_orgId_eventKind_occurredAt_observedAt", (q) => {
    const all = q.eq("orgId", orgId).eq("body.event.kind", kind as (typeof LINE_KINDS)[number]);
    return dated ? all.gte("occurredAt", from) : all.eq("occurredAt", undefined).gte("observedAt", from);
  }).order("desc");

/** A line as the answer reads it: whether it was an out-of-office is read here, while its text is. A LinkedIn cadence's is its sender's. */
async function lineReader(ctx: QueryCtx, orgId: Id<"organizations">) {
  const order = dayOrder(await ctx.db.get(orgId));
  const senders = new Map<Id<"linkedinCadences">, Promise<string | null>>();
  const senderOf = async (id: Id<"linkedinCadences">) => {
    const cadence = await ctx.db.get(id);
    return (cadence && await ctx.db.get(cadence.senderAccountId))?.userId ?? null;
  };
  const byOf = async ({ event }: Extract<Observation, { type: "email" | "linkedin" | "text" }>): Promise<string | null> => {
    if ("userId" in event) return event.userId ?? null;
    if (!("cadenceId" in event)) return null;
    if (!senders.has(event.cadenceId)) senders.set(event.cadenceId, senderOf(event.cadenceId));
    return senders.get(event.cadenceId)!;
  };
  return async (found: ReadonlyArray<Doc<"observations">>): Promise<LoggedLine[]> => (await Promise.all(found.map(async (o) => (
    o.subject.object === "contact" && (o.body.type === "email" || o.body.type === "linkedin" || o.body.type === "text")
      ? [{ contactId: o.subject.contactId, at: o.occurredAt ?? o.observedAt, loggedAt: o.observedAt, by: await byOf(o.body), body: withoutText(o.body), away: loggedAway(o.body, o.occurredAt ?? o.observedAt, order) }] : [])))).flat();
}

/** The latest lines of every kind at once: all there is for most workspaces. `more`: the kinds with others, to read with `lines`. */
export const latest = internalQuery({
  args: { orgId: v.id("organizations"), from: v.number() },
  handler: async (ctx, args): Promise<{ rows: LoggedLine[]; more: Array<{ kind: string; dated: boolean }> }> => {
    const read = await lineReader(ctx, args.orgId);
    const all = await Promise.all(LINE_KINDS.filter((kind) => !WITH_TEXT.includes(kind)).flatMap((kind) => [true, false].map(async (dated) => ({ kind, dated, found: await linesOf(ctx, { ...args, kind, dated }).take(FIRST_LINES) }))));
    const whole = all.filter((k) => k.found.length < FIRST_LINES);
    return { rows: await read(whole.flatMap((k) => k.found)), more: [...all.filter((k) => !whole.includes(k)), ...WITH_TEXT.flatMap((kind) => [{ kind, dated: true }, { kind, dated: false }])].map(({ kind, dated }) => ({ kind, dated })) };
  },
});

export const lines = internalQuery({
  args: { orgId: v.id("organizations"), kind: v.string(), dated: v.boolean(), from: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<Lines> => {
    const page = await linesOf(ctx, args).paginate({ numItems: LINES_PER_READ, cursor: args.cursor, maximumBytesRead: BYTES_PER_READ });
    const last = page.page.at(-1);
    return { rows: await (await lineReader(ctx, args.orgId))(page.page), cursor: page.isDone ? null : page.continueCursor, oldest: last ? last.occurredAt ?? last.observedAt : null };
  },
});

/** The person each of these ids is now, for those merged into someone else. */
export const survivors = internalQuery({
  args: { orgId: v.id("organizations"), contactIds: v.array(v.string()) },
  handler: async (ctx, args): Promise<Array<[string, string]>> =>
    (await Promise.all(args.contactIds.map(async (id): Promise<[string, string]> => [id, await currentContact(ctx, args.orgId, id) ?? id]))).filter(([id, now]) => id !== now),
});

const toldOf = async (ctx: QueryCtx, orgId: Id<"organizations">, contactId: string) => (await ctx.db.query("notifications")
  .withIndex("by_orgId_and_replyContactId", (q) => q.eq("orgId", orgId).eq("reply.contactId", contactId)).order("desc").take(REPLIES_READ))
  .flatMap(({ userId, reply }): Told[] => (reply?.class ? [{ at: reply.receivedAt, class: reply.class, by: userId }] : []));

/** What members were told of these people's replies. */
export const told = internalQuery({
  args: { orgId: v.id("organizations"), contactIds: v.array(v.string()) },
  handler: async (ctx, { orgId, contactIds }): Promise<Told[][]> => Promise.all(contactIds.map((id) => toldOf(ctx, orgId, id))),
});

/** Whether a sequence, a cadence, a deal's plan or a module's follow-ups write to each of these people next. */
export const planned = internalQuery({
  args: { orgId: v.id("organizations"), people: v.array(v.object({ id: v.string(), at: v.number(), channel: v.union(v.literal("email"), v.literal("linkedin"), v.literal("text"), v.literal("call")) })) },
  handler: async (ctx, { orgId, people }): Promise<boolean[]> => {
    const followUps = moduleFollowUps(ctx, orgId);
    return Promise.all(people.map(({ id, ...sent }) => writtenByPlan(ctx, orgId, id, sent, followUps)));
  },
});

/** Each member's linked mailboxes, and the mail in them Canon has not read. */
export const mail = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }): Promise<Array<[string, { email: string; addresses: string[]; gaps: Unread[] }]>> =>
    Promise.all((await workspaceMembers(ctx, orgId)).map(async (m): Promise<[string, { email: string; addresses: string[]; gaps: Unread[] }]> => {
      const [boxes, gaps] = await Promise.all([ctx.db.query("emailAccounts").withIndex("by_userId", (q) => q.eq("userId", m.id)).take(MAILBOXES), mailGaps(ctx, orgId, m.id)]);
      return [m.id, { email: m.email, addresses: boxes.filter((b) => b.orgId === orgId).map((b) => b.address), gaps: gaps.map((g) => g.gap) }];
    })),
});

/** The people on each of these deals, which the caller sees. */
export const onDeals = internalQuery({
  args: { orgId: v.id("organizations"), dealIds: v.array(v.string()) },
  handler: async (ctx, { orgId, dealIds }): Promise<string[][]> => Promise.all(dealIds.map(async (id) => {
    const deal = await dealOfStream(ctx, orgId, id);
    return deal ? [...new Set((await currentMembers(ctx, orgId, deal, id)).filter((m) => !m.unavailable).map((m) => m.contactId))] : [];
  })),
});

/** One answer per item, read a few batches at a time, so a busy workspace's reads don't crowd each other out. */
async function perItem<T, I = string>(ids: readonly I[], size: number, read: (batch: I[]) => Promise<readonly T[]>): Promise<T[]> {
  const out: T[] = [];
  for (const some of inBatches(inBatches(ids, size), READS_AT_ONCE)) out.push(...(await Promise.all(some.map(read))).flat());
  return out;
}

/** Whose outreach the caller may ask about, and whose this answer is: a rep's own, a manager's team's, or everyone's for an admin and a manager with no team. */
function whoseOf({ access }: ActionCaller, asked: string | undefined): { whose: string; choices: string[]; members: boolean; owners: ReadonlySet<string> | null } {
  const scope = ownerScope(access, "contact", true);
  const team = access.role !== "rep" && access.teamOwners.length > 1 && (!scope || scope.owners.length > 1);
  const members = !scope && access.role !== "rep" && (access.role === "admin" || !team);
  const choices = ["mine", ...(team ? ["team"] : []), ...(members ? ["everyone"] : [])];
  const usual = choices.at(-1)!;
  const whose = asked && (choices.includes(asked) || members || (team && access.teamOwners.includes(asked))) ? asked : usual;
  return { whose, choices, members, owners: whose === "everyone" ? null : new Set(whose === "mine" ? [access.userId] : whose === "team" ? access.teamOwners : [whose]) };
}

/** Everything logged since `from`. Kinds with more than one answer reads move `from` up to where all of them are whole. */
async function readLines(ctx: ActionCtx, orgId: Id<"organizations">, from: number) {
  const first = await ctx.runQuery(internal.outreach.latest, { orgId, from });
  const reads = await Promise.all(first.more.map(async ({ kind, dated }) => {
    const rows: Lines["rows"] = [];
    let cursor: string | null = null, oldest = from;
    for (let i = 0; i < LINE_READS; i++) {
      const page: Lines = await ctx.runQuery(internal.outreach.lines, { orgId, kind, dated, from, cursor });
      rows.push(...page.rows);
      cursor = page.cursor;
      oldest = page.oldest ?? oldest;
      if (!cursor) break;
    }
    return { rows, from: cursor ? oldest : from };
  }));
  const whole = Math.max(from, ...reads.map((r) => r.from));
  return { from: whole, lines: [...first.rows, ...reads.flatMap((r) => r.rows)].filter((l) => l.at >= whole) };
}

type Activity = { object: "call" | "meeting"; row: ListRow; people: string[] };

/** The calls and meetings of these owners since `from`, planned ones included, each with the people it is about. */
async function readActivities(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, owners: ReadonlySet<string> | null, from: number, now: number) {
  const orgId = caller.orgId as Id<"organizations">;
  const seen = (["call", "meeting"] as const).filter((object) => readsHistory(caller, object, ["contactId", ...(owners ? ["ownerId"] : [])]));
  const through: ProjectedThrough[] = [];
  let whole = from;
  const read = async (object: "call" | "meeting", when: "past" | "ahead"): Promise<Activity[]> => {
    const at = object === "call" ? "callAt" : "startAt", hidden = hiddenFields(caller.access, object);
    const fields = [at, "contactId", "outcome", "ownerId", object === "call" ? "direction" : "endAt"].filter((f) => !hidden.includes(f));
    const rows: ListRow[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < PAGES; page++) {
      const [found] = await asListError(() => client.listBatch(orgId, [{ kind: "projection", object, body: {
        fields, skipCount: true, limit: LIST_LIMIT_MAX, sort: { field: at, dir: "desc" }, ...(cursor ? { cursor } : {}),
        filter: [...(when === "past" ? [{ field: at, op: "gte" as const, value: from }, { field: at, op: "lte" as const, value: now }] : [{ field: at, op: "gt" as const, value: now }]), ...(owners ? [{ field: "ownerId", op: "in" as const, value: [...owners] }] : [])],
      } }]));
      through.push(found.projectedThrough);
      rows.push(...found.rows);
      cursor = found.nextCursor ?? undefined;
      if (!cursor) break;
    }
    if (cursor && when === "past") whole = Math.max(whole, number(rows.at(-1)?.values[at]) ?? from);
    const targets = Object.assign({}, ...await perItem(rows.map((r) => r.id), IDS_PER_READ, async (activityIds) => [await ctx.runQuery(internal.activityTargets.targetsOf, { orgId, activityIds })])) as Record<string, string[]>;
    return rows.map((row) => ({ object, row, people: [...new Set([...(text(row.values.contactId) ? [text(row.values.contactId)!] : []), ...(targets[row.id] ?? [])])] }));
  };
  const activities = (await Promise.all(seen.flatMap((object) => [read(object, "past"), ...(object === "meeting" ? [read(object, "ahead")] : [])]))).flat();
  return { activities, seen, through, from: whole };
}

/** The contacts the caller sees among these ids, under whoever they are now: a merged person's log is their survivor's. */
async function peopleNow(ctx: ActionCtx, client: RecordClient, orgId: Id<"organizations">, ids: readonly string[]) {
  const read = (some: readonly string[]) => perItem(some, LIST_LIMIT_MAX, async (batch) => [...await rowsById(client, orgId, "contact", batch)]);
  const rows = new Map(await read(ids));
  const missing = ids.filter((id) => !rows.has(id));
  const moved = new Map(await perItem(missing, IDS_PER_READ, (contactIds) => ctx.runQuery(internal.outreach.survivors, { orgId, contactIds })));
  for (const [id, row] of await read([...new Set(moved.values())].filter((id) => !rows.has(id)))) rows.set(id, row);
  return { rows, now: (id: string) => moved.get(id) ?? id };
}

const byKey = <T,>(all: readonly T[], keys: (x: T) => readonly string[]) => {
  const out = new Map<string, T[]>();
  for (const x of all) for (const key of keys(x)) {
    const held = out.get(key);
    if (held) held.push(x);
    else out.set(key, [x]);
  }
  return out;
};

/** Up to ALIKE people like these whom nobody has written to or called, who may be emailed unasked and are no colleague's, nor at a customer. */
async function alike(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, titles: readonly string[], owners: ReadonlySet<string> | null, reached: ReadonlySet<string>, now: number): Promise<{ people: RegisterListRow[]; through: ProjectedThrough[] }> {
  const orgId = caller.orgId as Id<"organizations">;
  if (!titles.length || ["title", "email"].some((f) => hiddenFields(caller.access, "contact").includes(f))) return { people: [], through: [] };
  const shown = ["ownerId", "lifecycleStage", "lastContactedOn"].filter((f) => !hiddenFields(caller.access, "contact").includes(f));
  const filter: ListFilter[] = [{ field: "title", op: "in", value: titles.slice(0, TITLES) }, { field: "email", op: "notEmpty" }];
  const found = await asListError(() => client.listRegister(orgId, "contact", { fields: ["title", "email", ...shown], skipCount: true, filter, limit: LIST_LIMIT_MAX }));
  const theirs = found.rows.filter((r) => !reached.has(r.id) && (!owners || !text(r.values.ownerId) || owners.has(text(r.values.ownerId)!)));
  const companies = seesCustomers(caller.access) ? await companiesSeen(caller, client, theirs.flatMap((r) => r.accountId ?? [])) : null;
  const fresh = theirs.filter((r) => !companies || !atCustomer(r.values, companies.get(r.accountId ?? "")?.values)).slice(0, ALIKE_READ);
  if (!fresh.length) return { people: [], through: [found.projectedThrough] };
  const [history, ways] = await Promise.all([
    contactHistory(ctx, caller, client, { dealIds: [], companyIds: [], contactIds: fresh.map((r) => r.id), rows: fresh }, now),
    waysToWrite(ctx, orgId, fresh, true),
  ]);
  return {
    people: fresh.filter((r, i) => ways[i]!.write === "email" && !history.last.has(r.id) && !history.tried.has(r.id) && !history.ahead.has(r.id)).slice(0, ALIKE),
    through: [found.projectedThrough, ...history.through],
  };
}

export const answers = action({
  args: {
    /** Days up to now: 7, 30, 90 or 365. */
    days: v.optional(v.number()),
    /** `mine`, `team`, `everyone` or a member's id. Without it, a rep's own, a manager's team's, else everyone's. */
    whose: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<Outreach | null> => {
    const caller = await requireCaller(ctx, { read: true });
    const { access } = caller;
    if (!may(access, "contact", "read")) return null;
    const orgId = caller.orgId as Id<"organizations">;
    const now = Date.now();
    const days = PERIODS.find((d) => d === args.days) ?? 30;
    const asked = now - days * DAY;
    const { whose, choices, members, owners } = whoseOf(caller, args.whose);
    const client = callerClient(ctx, caller);

    const [log, acts, boxes] = await Promise.all([readLines(ctx, orgId, asked), readActivities(ctx, caller, client, owners, asked, now), ctx.runQuery(internal.outreach.mail, { orgId })]);
    const from = Math.max(log.from, acts.from);
    const activities = acts.activities.filter(({ object, row }) => (number(row.values[object === "call" ? "callAt" : "startAt"]) ?? 0) >= from);
    const through = [...acts.through];
    // An activity is about companies and deals too: whatever is no contact the caller sees falls out here.
    const people = await peopleNow(ctx, client, orgId, [...new Set([...log.lines.map((l) => l.contactId), ...activities.flatMap((a) => a.people)])]);
    const who = (a: Activity) => [...new Set(a.people.map(people.now))].filter((id) => people.rows.has(id));
    const lines = byKey(log.lines.filter((l) => l.at >= from), (l) => [people.now(l.contactId)]);
    const calls = byKey(activities.filter((a) => a.object === "call"), who), meetings = byKey(activities.filter((a) => a.object === "meeting"), who);
    const stateOf = ({ row }: Activity): Meeting["state"] => (didNotHappen(text(row.values.outcome)) ? "off" : meetingState(row, now));

    // A CRM's email belongs to whoever's mailbox it was, which can be another member than its owner there.
    const memberAt = new Map(boxes.flatMap(([id, m]) => [m.email, ...m.addresses].map((a) => [a.toLowerCase(), id] as const)));
    const crmReplies = new Set<string>();
    for (const line of log.lines) {
      if (line.body.type !== "email" || line.body.event.kind !== "logged") continue;
      const { direction, provider, from: sender, to } = line.body.event;
      const at = addressesIn(direction === "inbound" ? to : sender);
      line.by = at.map((a) => memberAt.get(a)).find(Boolean) ?? line.by;
      if (direction === "inbound") for (const a of at) crmReplies.add(crmOf(provider, a));
    }
    const rules = { owners, from, now, mail: new Map(boxes), crmReplies };
    const personOf = (id: string) => ({
      log: lines.get(id) ?? [],
      calls: (calls.get(id) ?? []).map(({ row }): Call => ({ at: number(row.values.callAt)!, by: text(row.values.ownerId), outcome: text(row.values.outcome), inbound: row.values.direction === "inbound" })),
      meetings: (meetings.get(id) ?? []).map((a): Meeting => ({ at: number(a.row.values.startAt)!, state: stateOf(a) })),
    });
    const settled = new Map([...people.rows.keys()].flatMap((id) => { const o = outcomeOf(personOf(id), rules); return o ? [[id, o] as const] : []; }));
    // Conversation intake logs a reply without what it says, which its member was told.
    const untold = [...settled].filter(([id, o]) => o.status === "answered" && lines.get(id)?.some(({ body }) => body.type === "email" && body.event.kind === "message" && body.event.direction === "in")).map(([id]) => id);
    // It was told of whoever they were then, before any merge.
    const before = untold.flatMap((id) => [...new Set([id, ...lines.get(id)!.map((l) => l.contactId)])].map((was) => ({ id, was })));
    const told = await perItem(before.map((b) => b.was), PEOPLE_PER_READ, (contactIds) => ctx.runQuery(internal.outreach.told, { orgId, contactIds }));
    for (const id of untold) {
      const says = told.filter((_, i) => before[i].id === id).flat();
      if (says.length) settled.set(id, outcomeOf(personOf(id), rules, says)!);
    }

    const accountOf = (id: string) => people.rows.get(id)!.accountId ?? "";
    const accountIds = [...new Set([...settled.keys()].map(accountOf))].filter(Boolean);
    const companies = new Map(await perItem(accountIds, LIST_LIMIT_MAX, async (ids) => [...await companiesSeen(caller, client, ids)]));
    const nameOf = (id: string) => people.rows.get(id)!.title || "This person";
    const rows = [...settled].map(([id, { refused, gap: _gap, ...o }]): Reached => {
      const company = companies.get(accountOf(id));
      return { id, name: nameOf(id), title: text(people.rows.get(id)!.values.title), company: company ? { id: company.id, name: company.title || company.id } : null, leave: refused, ...o };
    }).sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || b.last - a.last);
    const count = <K extends string>(keys: readonly K[], of: (r: Reached) => K | null) => Object.fromEntries(keys.map((k) => [k, rows.filter((r) => of(r) === k).length])) as Record<K, number>;
    const status = count(STATUSES, (r) => r.status);
    const seen = new Map<string, number>();
    const listed = rows.filter((r) => {
      const kind = r.answer ?? r.status, n = (seen.get(kind) ?? 0) + 1;
      seen.set(kind, n);
      return n <= LISTED;
    });
    const silent = listed.filter((r) => r.status === "silent");
    const planned = await perItem(silent.map((r) => ({ id: r.id, at: r.last, channel: r.channel })), PEOPLE_PER_READ, (some) => ctx.runQuery(internal.outreach.planned, { orgId, people: some }));
    for (const [i, r] of silent.entries()) r.leave ||= planned[i];

    const past = activities.filter((a) => a.object === "meeting" && number(a.row.values.startAt)! <= now);
    const held = past.filter((a) => stateOf(a) === "settled");
    const named = (ids: readonly string[]) => ids.map((id) => ({ id, name: nameOf(id) }));

    const placed = rows.filter((r) => r.status === "answered" || r.status === "silent").map((r) => ({
      answered: r.status === "answered" && r.answer !== "no", name: r.name, title: r.title, company: r.company?.name ?? null, industry: text(companies.get(r.company?.id ?? "")?.values.industry), subject: r.subject,
    }));
    const groups = groupsOf(placed);
    // Whoever said no is no guide to who else to write to; where some levels of title answer most, only they are.
    const title = groups.find((g) => g.by === "title");
    const levels = title?.groups.slice(0, title.best).map((g) => g.label) ?? [];
    const titles = [...new Set(rows.flatMap((r) => (r.status === "answered" && r.answer !== "no" && r.title && (!levels.length || levels.includes(titleLabel(r.title))) ? [r.title] : [])))];
    const [deals, next] = await Promise.all([dealsSince(ctx, caller, client, settled, accountOf, through), alike(ctx, caller, client, titles, owners, new Set(settled.keys()), now)]);
    through.push(...next.through);
    const nextCompanies = await companiesSeen(caller, client, next.people.flatMap((p) => p.accountId ?? []));
    const nextTitles = new Set(next.people.map((p) => text(p.values.title)));

    return {
      days, from, whose, choices, members, people: rows.length, status, answers: count(ANSWERS, (r) => r.answer),
      judged: status.answered + status.silent, rate: replyRate(status.answered, status.answered + status.silent + status.failed, status.failed).rate,
      rows: listed,
      meetings: acts.seen.includes("meeting") ? {
        held: held.length, unsaid: past.filter((a) => stateOf(a) === "ask").length,
        rows: held.slice(0, LISTED).map((a) => ({ id: a.row.id, name: a.row.title || "Meeting", at: number(a.row.values.startAt)!, people: named(who(a)) })),
      } : null,
      deals: deals && { count: deals.found.length, more: deals.more, rows: deals.found.slice(0, LISTED).map(({ row, on }) => ({ id: row.id, name: row.title, at: row.createdAt, people: named(on) })) },
      callsHidden: !acts.seen.includes("call"),
      unread: [...new Set([...settled.values()].flatMap((o) => o.gap ?? []))],
      groups,
      next: {
        like: titles.filter((t) => nextTitles.has(t)),
        people: next.people.map((p) => ({ id: p.id, name: p.title || "This person", title: text(p.values.title), company: nextCompanies.get(p.accountId ?? "")?.title ?? null })),
      },
      partial: from > asked, projectedThrough: lowestThrough(through),
    };
  },
});

/** Deals the caller sees that opened after someone on them was first written to or called; for one that names nobody, someone at its company. */
async function dealsSince(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, reached: ReadonlyMap<string, Outcome>, accountOf: (id: string) => string, through: ProjectedThrough[]): Promise<{ found: Array<{ row: ListRow; on: string[] }>; more: boolean } | null> {
  const orgId = caller.orgId as Id<"organizations">;
  const hidden = hiddenFields(caller.access, "deal");
  if (!may(caller.access, "deal", "read") || hidden.includes("createdAt")) return null;
  if (!reached.size) return { found: [], more: false };
  const since = [...reached.values()].reduce((a, o) => Math.min(a, o.first), Infinity);
  const rows: ListRow[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < PAGES; page++) {
    const [found] = await asListError(() => client.listBatch(orgId, [{ kind: "projection", object: "deal", body: {
      fields: hidden.includes("companyId") ? [] : ["companyId"], skipCount: true, limit: LIST_LIMIT_MAX, ...(cursor ? { cursor } : {}),
      filter: [{ field: "createdAt", op: "gte", value: since }], sort: { field: "createdAt", dir: "desc" },
    } }]));
    through.push(found.projectedThrough);
    rows.push(...found.rows);
    cursor = found.nextCursor ?? undefined;
    if (!cursor) break;
  }
  const members = await perItem(rows.map((r) => r.id), DEALS_PER_READ, (dealIds) => ctx.runQuery(internal.outreach.onDeals, { orgId, dealIds }));
  const at = byKey([...reached.keys()], (id) => (accountOf(id) ? [accountOf(id)] : []));
  return { more: cursor !== undefined, found: rows.flatMap((row, i) => {
    const near = members[i].length ? members[i] : at.get(text(row.values.companyId) ?? "") ?? [];
    const on = near.filter((id) => (reached.get(id)?.first ?? Infinity) <= row.createdAt);
    return on.length ? [{ row, on }] : [];
  }) };
}
