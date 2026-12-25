/**
 * The caller's own follow-ups that are due, for Home's Today and canon_home: each with who it is about, the deal or
 * company it is on and how to reach them, as the caller sees them now. It reads only what the workspace recorded.
 */
import { v } from "convex/values";
import { action } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { rowsById } from "./associations";
import { companiesSeen, peopleOnDeals, whoToCall } from "./contactHistory";
import { calendarDay } from "./dealReview";
import { hiddenFields, may } from "./lib/access";
import { overdueFrom } from "./lib/callList";
import { lowestThrough } from "./lib/collections";
import { callRules, waysToWrite, type WriteBy } from "./lib/contactRules";
import type { ListFilter, ListRow, ProjectedThrough } from "./lib/objects/listSpec";
import type { ListBatchItem } from "./lib/recordClient";
import { asListError } from "./objects";
import { callerClient, requireCaller } from "./records";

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
  phone: { number: string; of: "person" | "company" } | null;
  /** The caller is an agent and only its person may call. */
  personMayCall?: true;
  /** Their number is on the do-not-call list. */
  doNotCall?: true;
  /** With no number to call, how they can be written to. */
  write?: WriteBy;
};
export type FollowUps = {
  /** The longest overdue first. */
  rows: FollowUp[];
  /** Due and not listed, and left so long ago that nobody planned them for today (lib/callList.ts). */
  more: number; old: number;
  projectedThrough: ProjectedThrough;
};

export const forHome = action({
  /** The caller's calendar day (YYYY-MM-DD). */
  args: { today: v.string() },
  handler: async (ctx, args): Promise<FollowUps | null> => {
    const today = calendarDay(args.today);
    const caller = await requireCaller(ctx, { read: true });
    const { access } = caller;
    const hidden = new Set(hiddenFields(access, "task"));
    if (!may(access, "task", "read") || ["ownerId", "status", "dueDate"].some((f) => hidden.has(f))) return null;
    const orgId = caller.orgId as Id<"organizations">;
    const client = callerClient(ctx, caller);
    const from = overdueFrom(Date.parse(today));
    const due = (range: ListFilter[], limit: number): ListBatchItem => ({ kind: "projection", object: "task", body: {
      // Under "View as", the tasks of the member being viewed.
      filter: [{ field: "ownerId", op: "eq", value: access.userId }, { field: "status", op: "neq", value: "completed" }, ...range], sort: { field: "dueDate", dir: "asc" }, limit,
    } });
    const [page, older] = await asListError(() => client.listBatch(orgId, [
      due([{ field: "dueDate", op: "gte", value: from }, { field: "dueDate", op: "lte", value: today }], LISTED), due([{ field: "dueDate", op: "lt", value: from }], 1),
    ]));
    const { rows } = page!;
    const link = (row: ListRow, field: "contactId" | "dealId" | "accountId") => (hidden.has(field) ? null : text(row.values[field]));
    const ids = (field: "contactId" | "dealId") => [...new Set(rows.flatMap((r) => link(r, field) ?? []))];

    const [named, dealRows] = await Promise.all([
      may(access, "contact", "read") && ids("contactId").length ? rowsById(client, orgId, "contact", ids("contactId")) : new Map<string, ListRow & { accountId?: string | null }>(),
      may(access, "deal", "read") && ids("dealId").length ? client.listObjects(orgId, "deal", { filter: [{ field: "id", op: "in", value: ids("dealId") }], limit: ids("dealId").length, skipCount: true }).then((p) => p.rows) : [],
    ]);
    const deals = new Map(dealRows.map((d) => [d.id, d]));
    const about = rows.map((row) => {
      const deal = deals.get(link(row, "dealId") ?? ""), contactId = link(row, "contactId");
      return { row, deal, contactId, person: named.get(contactId ?? ""), companyId: link(row, "accountId") ?? (deal && text(deal.values.companyId)) ?? named.get(contactId ?? "")?.accountId ?? null };
    });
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
    const toWrite = [...new Set(reach.flatMap((r) => (r.personId && !r.phone ? [r.personId] : [])))];
    const ways = new Map((await waysToWrite(ctx, orgId, toWrite.map((id) => ({ id, values: contacts.get(id)!.values })), false)).map((by, i) => [toWrite[i]!, by]));

    return {
      more: page!.total - rows.length, old: older!.total, projectedThrough: lowestThrough([page!.projectedThrough, older!.projectedThrough]),
      rows: about.map(({ row, deal, contactId, companyId }, i): FollowUp => {
        const { personId, phone, personMayCall, doNotCall } = reach[i]!;
        const person = personId ? contacts.get(personId)! : null, company = companies.get(companyId ?? ""), write = personId && ways.get(personId);
        return {
          id: row.id, version: row.version, subject: text(row.values.subject) ?? row.title, dueDate: text(row.values.dueDate)!, status: text(row.values.status), named: contactId !== null,
          person: person && { id: person.id, name: person.title || person.id, title: text(person.values.title) },
          company: company ? { id: company.id, name: company.title || company.id } : null, deal: deal ? { id: deal.id, name: deal.title } : null,
          phone: personMayCall ? null : phone, ...(personMayCall && { personMayCall }), ...(doNotCall && { doNotCall }), ...(write && { write }),
        };
      }),
    };
  },
});
