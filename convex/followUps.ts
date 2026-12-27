/**
 * The caller's own follow-ups that are due, for Home's Today, My work and canon_home: their tasks, and the ones a module
 * planned for them (moduleTasks.ts). Each has who it is about, the deal or company it is on and how to reach them, as
 * the caller sees them now. It reads only what the workspace recorded.
 */
import { v } from "convex/values";
import { action, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { rowsById } from "./associations";
import { companiesSeen, peopleOnDeals, whoToCall } from "./contactHistory";
import { calendarDay } from "./dealReview";
import { hiddenFields, may } from "./lib/access";
import { overdueFrom } from "./lib/callList";
import { lowestThrough } from "./lib/collections";
import { callRules, reachOf, waysToWrite, type Reachable, type WriteBy } from "./lib/contactRules";
import type { ListFilter, ListRow, ProjectedThrough } from "./lib/objects/listSpec";
import type { ListBatchItem } from "./lib/recordClient";
import { asListError } from "./objects";
import type { ModuleTask, ModuleTasks } from "./moduleTasks";
import { callerClient, requireCaller, type ActionCaller } from "./records";

/** Follow-ups Home lists. The rest are in My work. */
const LISTED = 20;
const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);

export type FollowUp = {
  id: string; version: number; subject: string; dueDate: string; status: string | null;
  /** It names the person itself. Otherwise they were found on its deal or at its company. */
  named: boolean;
  person: { id: string; name: string; title: string | null } | null;
  company: { id: string; name: string } | null;
  deal: { id: string; name: string } | null;
  phone: Reachable | null;
  /** The caller is an agent and only its person may call. */
  personMayCall?: true;
  /** Their number is on the do-not-call list. */
  doNotCall?: true;
  /** With no number to call, how they can be written to. */
  write?: WriteBy;
  /** A module planned it: `id` is that task's (moduleTasks.ts), not a Canon task's. */
  planned?: Pick<ModuleTask, "module" | "key" | "kind" | "plan" | "drafted" | "done">;
};
export type FollowUps = {
  /** The longest overdue first. */
  rows: FollowUp[];
  /** Due and not listed, and left so long ago that nobody planned them for today (lib/callList.ts). */
  more: number; old: number;
  /** Null where it holds none of the caller's own tasks: a task saved can't change it. */
  projectedThrough: ProjectedThrough | null;
};

/** What a planned follow-up asks for, in one line. */
function asks({ kind, note }: ModuleTask, name: string): string {
  const ask = kind === "manual_email" ? `Send ${name} the next email` : kind === "linkedin_task" ? `Write to ${name} on LinkedIn` : kind === "call" ? `Call ${name}` : null;
  return ask && note ? `${ask}: ${note}` : ask ?? note ?? `Follow up with ${name}`;
}

export const forHome = action({
  args: {
    /** The caller's calendar day (YYYY-MM-DD). */
    today: v.string(),
    /** Also the ones modules planned, or nothing but those. Left out: a page open since before Canon listed them, which can't show them. */
    planned: v.optional(v.union(v.literal("too"), v.literal("only"))),
  },
  handler: async (ctx, args): Promise<FollowUps | null> => followUpsOnHome(ctx, await requireCaller(ctx, { read: true }), args),
});

/** The same as `forHome` for a caller already known: the morning email reads it as its member (homeMorningRead.ts). */
export async function followUpsOnHome(ctx: ActionCtx, caller: ActionCaller, args: { today: string; planned?: "too" | "only" }): Promise<FollowUps | null> {
  const today = calendarDay(args.today);
  const { access } = caller;
  const hidden = new Set(hiddenFields(access, "task"));
  const own = args.planned !== "only" && may(access, "task", "read") && !["ownerId", "status", "dueDate"].some((f) => hidden.has(f));
  if (!own && !args.planned) return null;
  const orgId = caller.orgId as Id<"organizations">;
  const client = callerClient(ctx, caller);
  const from = overdueFrom(Date.parse(today));
  const due = (range: ListFilter[], limit: number): ListBatchItem => ({ kind: "projection", object: "task", body: {
    // Under "View as", the tasks of the member being viewed.
    filter: [{ field: "ownerId", op: "eq", value: access.userId }, { field: "status", op: "neq", value: "completed" }, ...range], sort: { field: "dueDate", dir: "asc" }, limit,
  } });
  const [[page, older], tasks] = await Promise.all([
    own ? asListError(() => client.listBatch(orgId, [
      due([{ field: "dueDate", op: "gte", value: from }, { field: "dueDate", op: "lte", value: today }], LISTED), due([{ field: "dueDate", op: "lt", value: from }], 1),
    ])) : [],
    args.planned && may(access, "contact", "read") ? ctx.runQuery(internal.moduleTasks.list, { today }) : { rows: [], more: 0 } satisfies ModuleTasks,
  ]);
  const rows = page?.rows ?? [];
  const link = (row: ListRow, field: "contactId" | "dealId" | "accountId") => (hidden.has(field) ? null : text(row.values[field]));
  const ids = (field: "contactId" | "dealId") => [...new Set(rows.flatMap((r) => link(r, field) ?? []))];

  const [named, dealRows] = await Promise.all([
    may(access, "contact", "read") && ids("contactId").length + tasks.rows.length ? rowsById(client, orgId, "contact", [...ids("contactId"), ...tasks.rows.map((t) => t.contactId)]) : new Map<string, ListRow & { accountId?: string | null }>(),
    may(access, "deal", "read") && ids("dealId").length ? client.listObjects(orgId, "deal", { filter: [{ field: "id", op: "in", value: ids("dealId") }], limit: ids("dealId").length, skipCount: true }).then((p) => p.rows) : [],
  ]);
  // One about somebody the caller can't see is not listed: there is nothing they could do about it here.
  const seen = tasks.rows.filter((t) => named.has(t.contactId)), planned = args.planned === "only" ? seen : seen.slice(0, LISTED);
  const deals = new Map(dealRows.map((d) => [d.id, d]));
  const about = [
    ...rows.map((row) => {
      const deal = deals.get(link(row, "dealId") ?? ""), contactId = link(row, "contactId"), dueDate = text(row.values.dueDate)!;
      return {
        task: { id: row.id, version: row.version, subject: text(row.values.subject) ?? row.title, dueDate, status: text(row.values.status), named: contactId !== null },
        deal, contactId, person: named.get(contactId ?? ""), companyId: link(row, "accountId") ?? (deal && text(deal.values.companyId)) ?? named.get(contactId ?? "")?.accountId ?? null,
      };
    }),
    ...planned.map((t) => {
      const person = named.get(t.contactId)!, { id, version, dueDate, module, key, kind, plan, drafted, done } = t;
      return {
        task: { id, version, subject: asks(t, person.title || person.id), dueDate, status: null, named: true, planned: { module, key, kind, plan, drafted, done } },
        deal: undefined, contactId: t.contactId, person, companyId: person.accountId ?? null,
      };
    }),
  ];
  // Who to reach where the follow-up names nobody.
  const asked = about.filter((a) => !a.contactId && (a.deal || a.companyId));
  const [found, companies] = await Promise.all([
    peopleOnDeals(ctx, caller, client, asked.map((a) => ({ id: a.deal?.id ?? null, companyId: a.companyId }))),
    companiesSeen(caller, client, about.flatMap((a) => a.companyId ?? [])),
  ]);
  const contacts = new Map([...found.contacts, ...named]);
  const peopleFor = (a: (typeof about)[number]) => (a.person ? [a.person.id] : a.contactId ? [] : found.of[asked.indexOf(a)] ?? []);
  const phoneOf = (id: string) => text(contacts.get(id)?.values.phone);
  // The company's own number stands in only where nobody is named.
  const officeOf = (a: (typeof about)[number]) => (a.contactId ? null : text(companies.get(a.companyId ?? "")?.values.phone));
  const rules = await callRules(ctx, orgId, about.flatMap(peopleFor), phoneOf, about.map(officeOf));
  const reach = about.map((a) => {
    const found = whoToCall(peopleFor(a), phoneOf, officeOf(a), rules);
    // One that names somebody stays about them, also when they are to be left alone.
    return a.person ? { ...found, personId: a.person.id, doNotCall: found.doNotCall || rules.alone.has(a.person.id) } : found;
  });
  const toWrite = [...new Set(reach.flatMap((r) => r.personId ?? []))];
  const ways = new Map((await waysToWrite(ctx, orgId, toWrite.map((id) => ({ id, values: contacts.get(id)!.values })), false)).map((by, i) => [toWrite[i]!, by]));

  return {
    more: (page?.total ?? 0) - rows.length + seen.length - planned.length + tasks.more, old: older?.total ?? 0,
    projectedThrough: page && older ? lowestThrough([page.projectedThrough, older.projectedThrough]) : null,
    rows: about.map(({ task, deal, companyId }, i): FollowUp => {
      const { personId, phone, personMayCall, doNotCall } = reach[i]!;
      const person = personId ? contacts.get(personId)! : null, company = companies.get(companyId ?? "");
      return {
        ...task,
        person: person && { id: person.id, name: person.title || person.id, title: text(person.values.title) },
        company: company ? { id: company.id, name: company.title || company.id } : null, deal: deal ? { id: deal.id, name: deal.title } : null,
        ...(personMayCall ? { phone: null, personMayCall } : reachOf(phone, ways.get(personId ?? ""))), ...(doNotCall && { doNotCall }),
      };
    }),
  };
}
