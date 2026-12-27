/**
 * What to do today, in one order, each buyer once. Home (src/app/dashboard/home/today.tsx) and an agent's canon_home
 * (src/app/mcp/_canonHomeTool.ts) both take their list from here, so they say the same. Pure.
 * The morning email counts from here too (convex/homeMorningRead.ts).
 *
 * Whoever wrote to us comes first, someone not in Canon yet after the buyers who are, then today's meetings, meetings nobody has said the outcome of, follow-ups due, notes
 * that ask for a call, customers whose next sale comes up, people who never answered, accounts to start, deals past their close date, the other calls, and buyers who were lost and may be tried again.
 * A buyer who is there for more than one reason has one row, at the first of them, which carries the follow-ups,
 * meetings and decisions that are about them too.
 */
import { waits } from "./callList.ts";

type Named = { id: string } | null;
/** `named`: the task names the person itself. Otherwise they were found on its deal or at its company. */
type Task = { id: string; dueDate: string; named: boolean; person: Named; company: Named; deal: Named };
type Meeting = { id: string; startAt: number; person: Named; company: Named; deal: Named };
type Call = { id: string; object: "deal" | "contact"; reason: string; person: Named; company: Named; task: { id: string; dueDate: string | null } | null };
type Wrote = { contactId: string | null; company: { id: string | null } | null; deals: ReadonlyArray<{ id: string }> };
type Enquiry = Wrote & { leadId: string | null; submission: string };
type Reply = Wrote & { contactId: string };
/** Someone not in Canon who wrote first, or whom somebody added since. */
type Newcomer = { contactId: string | null; company: { id: string | null } | null; from: string };
type Silent = Reply & { id: string };
type Account = { id: string; person: Named };
/** `id`: the company's. */
type Renewal = { id: string; person: Named };
/** `id`: the lost deal's. */
type Lost = { id: string; person: Named; company: Named };
type Review = { id: string; reasons: readonly string[] };

type Row<E, R, F, M, T, U, A, C, N, L> = { kind: "enquiry"; row: E } | { kind: "reply"; row: R } | { kind: "first_email"; row: F } | { kind: "meeting" | "meeting_over"; row: M } | { kind: "task"; row: T } | { kind: "renewal"; row: N } | { kind: "no_reply"; row: U } | { kind: "account"; row: A } | { kind: "call"; row: C } | { kind: "lost"; row: L };
export type HomeItem<E, R, F, M, T, U, A, C, D, N, L> = Row<E, R, F, M, T, U, A, C, N, L> & {
  id: string;
  /** Other follow-ups due, meetings, and calls to make about the same buyer. */
  tasks: T[]; meetings: M[]; calls: C[];
  /** The buyer's deals that need a decision. */
  settle: D[];
  /** The same customer's next sale, where the row stands for another reason. */
  renewals: N[];
  /** What the same buyer was going to buy and didn't, where the row stands for another reason. */
  lost: L[];
};

/** Who a row is about. `named`: it names the person itself, so someone else on the same deal is another buyer. `mentions`: deals it only lists. */
type About = { person?: string; named: boolean; deal?: string; company?: string; mentions?: readonly string[] };
const onlyCompany = (a: About) => !a.named && !a.deal;

export function homeOrder<E extends Enquiry, R extends Reply, F extends Newcomer, M extends Meeting, T extends Task, U extends Silent, A extends Account, C extends Call, D extends Review, N extends Renewal, L extends Lost>(lists: {
  enquiries?: readonly E[]; replies?: readonly R[];
  /** Those who read like a buyer. */
  firstEmails?: readonly F[];
  /** `today`: under way or still ahead today. `ask`: over, and nobody has said how they went. */
  meetings?: { today: readonly M[]; ask: readonly M[] };
  /** Customers whose next sale comes up. */
  renewals?: readonly N[];
  /** Buyers who were lost and may be tried again. */
  lost?: readonly L[];
  tasks?: readonly T[]; unanswered?: readonly U[]; accounts?: readonly A[]; calls?: readonly C[];
  /** Every open deal that needs a decision. */
  deals?: readonly D[];
}): { items: Array<HomeItem<E, R, F, M, T, U, A, C, D, N, L>>; /** The deals that need a decision and stand in no row. */ deals: D[] } {
  const { enquiries = [], replies = [], firstEmails = [], meetings, tasks = [], unanswered = [], accounts = [], calls = [], deals = [], renewals = [], lost = [] } = lists;
  type Entry = Row<E, R, F, M, T, U, A, C, N, L> & { id: string; about: About };
  const wrote = (row: Wrote): About => ({ person: row.contactId ?? undefined, named: true, company: row.company?.id ?? undefined, mentions: row.deals.map((d) => d.id) });
  const meeting = (kind: "meeting" | "meeting_over") => (row: M): Entry => ({ id: `meeting:${row.id}`, kind, row, about: { person: row.person?.id, named: row.person !== null, deal: row.deal?.id, company: row.company?.id } });
  const call = (row: C): Entry => ({ id: `call:${row.id}`, kind: "call", row, about: { person: row.person?.id, named: row.object === "contact", deal: row.object === "deal" ? row.id : undefined, company: row.company?.id } });
  const task = (row: T): Entry => ({ id: `task:${row.id}`, kind: "task", row, about: { person: row.person?.id, named: row.named, deal: row.deal?.id, company: row.company?.id } });

  const toCall = calls.filter(waits);
  const due = toCall.filter((c) => c.reason === "due"), asked = toCall.filter((c) => c.reason === "asked");
  const others = toCall.filter((c) => c.reason !== "due" && c.reason !== "asked");
  const past = new Set(deals.filter((d) => d.reasons.includes("past-close-date")).map((d) => d.id));
  const isLate = (c: C) => c.object === "deal" && past.has(c.id);
  const called = new Set(calls.flatMap((c) => (c.object === "deal" && c.company ? [c.company.id] : [])));

  const entries: Entry[] = [
    ...enquiries.map((row): Entry => ({ id: `enquiry:${row.contactId ?? row.leadId ?? row.submission}`, kind: "enquiry", row, about: wrote(row) })),
    ...replies.map((row): Entry => ({ id: `reply:${row.contactId}`, kind: "reply", row, about: wrote(row) })),
    // Until they are added, that they are at the company is only what their address says: its own row stays.
    ...firstEmails.map((row): Entry => ({ id: `first_email:${row.from}`, kind: "first_email", row, about: { person: row.contactId ?? undefined, named: true, company: row.contactId === null ? undefined : row.company?.id ?? undefined } })),
    ...(meetings?.today ?? []).map(meeting("meeting")), ...(meetings?.ask ?? []).map(meeting("meeting_over")),
    // The follow-up itself first where a call is due for the same one: it is what gets ticked off, and it knows whom it names. Sorting keeps the order of equals.
    ...[...tasks.map((row) => ({ day: row.dueDate, entry: task(row) })), ...due.map((row) => ({ day: row.task?.dueDate ?? "", entry: call(row) }))]
      .sort((a, b) => a.day.localeCompare(b.day)).map(({ entry }) => entry),
    ...asked.map(call),
    ...renewals.map((row): Entry => ({ id: `renewal:${row.id}`, kind: "renewal", row, about: { person: row.person?.id, named: false, company: row.id } })),
    ...unanswered.map((row): Entry => ({ id: `no_reply:${row.id}`, kind: "no_reply", row, about: wrote(row) })),
    // An account with a deal in the call list was started by that deal.
    ...accounts.filter((a) => !called.has(a.id)).map((row): Entry => ({ id: `account:${row.id}`, kind: "account", row, about: { person: row.person?.id, named: false, company: row.id } })),
    ...others.filter(isLate).map(call), ...others.filter((c) => !isLate(c)).map(call),
    ...lost.map((row): Entry => ({ id: `lost:${row.id}`, kind: "lost", row, about: { person: row.person?.id, named: false, deal: row.id, company: row.company?.id } })),
  ];

  const placed: Array<{ item: HomeItem<E, R, F, M, T, U, A, C, D, N, L>; about: About }> = [];
  /** The same person, or the same deal unless both name someone. By company, a row that only names it joins whoever is listed there, and a call joins a row that only names it, but never one about someone else: a row that joins gives up its own buttons, so another buyer would be lost. */
  const same = (kind: Entry["kind"], a: About, b: About) => (a.person !== undefined && a.person === b.person) || (a.deal !== undefined && a.deal === b.deal && !(a.named && b.named))
    || (a.company !== undefined && a.company === b.company && (a.person === undefined || b.person === undefined) && (onlyCompany(a) || (kind === "call" && onlyCompany(b))));
  for (const { about, ...entry } of entries) {
    // A call that is due for a follow-up goes where that follow-up stands, whomever the call itself would pick on the deal.
    const taskId = entry.kind === "call" ? entry.row.task?.id : undefined;
    const found = placed.find(({ item }) => taskId !== undefined && ((item.kind === "task" && item.row.id === taskId) || item.tasks.some((t) => t.id === taskId)))
      ?? placed.find((p) => about.person !== undefined && about.person === p.about.person) ?? placed.find((p) => same(entry.kind, about, p.about))
      // It is about the company, whoever there is listed already.
      ?? ((entry.kind === "renewal" || entry.kind === "lost") && about.company !== undefined ? placed.find((p) => p.about.company === about.company) : undefined);
    const host = found?.item;
    // The company's row is about whoever is called there from now on.
    if (found && entry.kind === "call") found.about.person ??= about.person;
    if (!host) placed.push({ item: { ...entry, tasks: [], meetings: [], calls: [], settle: [], renewals: [], lost: [] }, about });
    else if (entry.kind === "task") host.tasks.push(entry.row);
    else if (entry.kind === "meeting" || entry.kind === "meeting_over") host.meetings.push(entry.row);
    else if (entry.kind === "call") host.calls.push(entry.row);
    else if (entry.kind === "renewal") host.renewals.push(entry.row);
    else if (entry.kind === "lost") host.lost.push(entry.row);
  }

  const left: D[] = [];
  for (const deal of deals) {
    const host = placed.find(({ item, about }) => about.deal === deal.id || item.calls.some((c) => c.id === deal.id) || [...item.tasks, ...item.meetings].some((r) => r.deal?.id === deal.id))
      ?? placed.find(({ about }) => about.mentions?.includes(deal.id));
    if (host) host.item.settle.push(deal);
    else left.push(deal);
  }
  return { items: placed.map(({ item }) => item), deals: left };
}

type Reads<E, R, F, M, T, U, A, C, D, N, L> = {
  enquiries?: { rows: E[] } | null; replies?: { rows: R[] } | null; firstEmails?: { rows: F[] } | null; meetings?: { ask: M[]; ahead: M[] } | null; tasks?: { rows: T[] } | null;
  unanswered?: { rows: U[] } | null; accounts?: { rows: A[] } | null; calls?: { rows: C[] } | null; deals?: { rows: D[] } | null; renewals?: { rows: N[] } | null; lost?: { rows: L[] } | null;
};
/** Everything Home reads, in its order, for whoever has read it all: canon_home and the morning email. A list that is missing was not read, or is none of theirs. `today`: their calendar day. `dayAt`: the one a time falls on. */
export function homeOf<E extends Enquiry, R extends Reply, F extends Newcomer & { likely: boolean }, M extends Meeting & Parameters<typeof bookedToSettle>[0] & { state: string }, T extends Task, U extends Silent, A extends Account, C extends Call, D extends Review, N extends Renewal, L extends Lost>(
  reads: Reads<E, R, F, M, T, U, A, C, D, N, L>, today: string, dayAt: (at: number) => string) {
  const meetings = meetingsOn(reads.meetings, today, dayAt), first = reads.firstEmails?.rows ?? [];
  return {
    ...homeOrder({
      enquiries: reads.enquiries?.rows, replies: reads.replies?.rows, firstEmails: first.filter((r) => r.likely), meetings, tasks: reads.tasks?.rows, unanswered: reads.unanswered?.rows,
      accounts: reads.accounts?.rows, calls: reads.calls?.rows, deals: reads.deals?.rows, renewals: reads.renewals?.rows, lost: reads.lost?.rows,
    }),
    /** Whom the words of their email didn't place. */
    others: first.filter((r) => !r.likely), later: meetings.later,
  };
}

/** The pages whose lists Home shows, by their place in the sidebar. */
export type HomePage = "deals" | "people" | "accounts" | "my-work";
/** Which of Home's lists someone gets: what a page hidden from their sidebar lists is not on Home either, nor what their role can't read. */
export function homeLists(on: (page: HomePage) => boolean, reads: (object: "deal" | "contact" | "task" | "account", field?: string) => boolean) {
  const deals = on("deals") && reads("deal", "isClosed");
  return { deals, calls: deals || (on("people") && reads("contact", "phone")), tasks: on("my-work") && reads("task"), accounts: on("accounts") && reads("account") };
}

/** The person a row names, if any. */
export const personIn = (item: HomeItem<Enquiry, Reply, Newcomer, Meeting, Task, Silent, Account, Call, Review, Renewal, Lost>): string | undefined =>
  (item.kind === "enquiry" || item.kind === "reply" || item.kind === "first_email" || item.kind === "no_reply" ? item.row.contactId ?? undefined : item.row.person?.id);

/** A meeting someone booked from the person's link, that they have to do something about now: tell whoever booked, or find out who it was. */
const bookedToSettle = (m: { booked?: boolean; person: Named; told: { due: string | null; mayTell: boolean } }) => m.booked === true && (m.person === null || (m.told.due === "invite" && m.told.mayTell));

/** A person's meetings as the order takes them: today's and new bookings to settle, those to ask about, and the later ones, which are not today's work. `dayAt`: the calendar day a time falls on where they are. */
export function meetingsOn<M extends { state: string; startAt: number } & Parameters<typeof bookedToSettle>[0]>(meetings: { ask: readonly M[]; ahead: readonly M[] } | null | undefined, today: string, dayAt: (at: number) => string) {
  const isToday = (m: M) => m.state === "now" || dayAt(m.startAt) <= today || bookedToSettle(m);
  return { ask: [...meetings?.ask ?? []], today: (meetings?.ahead ?? []).filter(isToday), later: (meetings?.ahead ?? []).filter((m) => !isToday(m)) };
}
