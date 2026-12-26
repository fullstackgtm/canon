/**
 * What to have in view minutes before a meeting (docs/calendar-meetings.md, "Before the meeting"): who it is with and
 * their part in the deal, what was said last, what is still open, where the deal stands, who else is involved and what
 * the company does. It is read from the workspace's records alone, when someone opens it, on no AI plan, and as the
 * caller sees them: a record or field hidden from them is absent, and looks like one that was never there.
 */
import { v } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, type ActionCtx } from "./_generated/server";
import { rowsById } from "./associations";
import { openDealsOf } from "./buyerReplies";
import { saidEntries, writtenEntries } from "./emailHistory";
import { dealsById, partiesOf, personOf, type MeetingPerson } from "./meetings";
import { canReadDealMoney, fieldLevel, hiddenFields, may } from "./lib/access";
import { lowestThrough } from "./lib/collections";
import type { HistoryEntry } from "./lib/email/history";
import { UNNAMED_MEETING } from "./lib/meetingWords";
import { meetingEnd, meetingState, type MeetingState } from "./lib/meetings";
import { admitThenRead } from "./lib/scopedRecordClient";
import type { ListRow, ProjectedThrough, RegisterListRow } from "./lib/objects/listSpec";
import type { DealRole } from "./lib/objects/registry";
import { callerClient, requireCaller, type ActionCaller } from "./records";

/** Open deals of the person shown when the meeting names none. */
const DEALS_MAX = 3;
const OTHERS_MAX = 8;
/** With nobody named, how many of the people on the deal, or at the company, have their messages read. */
const WRITERS_MAX = 5;
const TASKS_MAX = 8;
/** What was said that one brief shows, and the most of one entry. */
const SAID_MAX = 8;
const SAID_CHARS = 1_500;

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
const number = (x: unknown) => (typeof x === "number" ? x : null);

/** `role`: their part in the deal, null when there is no deal or nobody said. */
export type BriefPerson = MeetingPerson & { role: DealRole | null };
export type BriefDeal = { id: string; name: string; stage: string | null; amount: number | null; currency: string | null; closeDate: string | null; nextStep: string | null };
export type BriefCompany = { id: string; name: string; customer: boolean; description: string | null; industry: string | null; employees: number | null; place: string | null; domain: string | null };
export type BriefEntry = Pick<HistoryEntry, "kind" | "at" | "label" | "words" | "others"> & {
  /** Where it is kept: a call's, meeting's or note's own record, or the message on the person's timeline. */
  link: { object: string; id: string; entry?: string };
  /** The words were cut. */
  cut?: true;
  /** Nobody has answered it: it is the last that happened between them and us. */
  unanswered?: true;
  /** A meeting with a transcript or call notes the caller may read, by the meeting's id (callImports.forMeeting). */
  transcript?: string;
};
export type MeetingBrief = {
  meeting: { id: string; version: number; title: string; startAt: number; endAt: number; state: MeetingState; location: string | null;
    /** What someone wrote down to know or raise. */
    notes: string | null };
  person: (BriefPerson & { linkedinUrl: string | null }) | null;
  company: BriefCompany | null;
  /** The deal the meeting is about; without one, the open deals the person or their company is on. */
  deals: BriefDeal[]; dealOfMeeting: boolean;
  /** Others on those deals; without a deal, others at the company. */
  others: BriefPerson[];
  /** Tasks nobody has completed, with the person or on the deal, the one due first first. `mine`: the caller's own. */
  open: Array<{ id: string; subject: string; dueDate: string | null; mine: boolean }>;
  /** The newest first; `more` older ones are left out. */
  said: BriefEntry[];
  more: number;
  /** The caller may change the notes, and may say who the meeting is with, which it doesn't yet. */
  mayNote: boolean; maySayWho: boolean;
  projectedThrough: ProjectedThrough;
};

/** The brief, and every entry behind it, uncut, newest first. */
export async function gatherBrief(ctx: ActionCtx, caller: ActionCaller, meetingId: string): Promise<{ brief: MeetingBrief; entries: HistoryEntry[] } | null> {
  const { access } = caller;
  if (!may(access, "meeting", "read") || hiddenFields(access, "meeting").includes("startAt")) return null;
  const orgId = caller.orgId as Id<"organizations">, userId = caller.userId as Id<"users">;
  const client = callerClient(ctx, caller), now = Date.now();
  const page = await client.listObjects(orgId, "meeting", { filter: [{ field: "id", op: "eq", value: meetingId }], limit: 1 });
  const row = page.rows[0];
  if (!row || typeof row.values.startAt !== "number") return null;

  const seesPeople = may(access, "contact", "read"), seesCompanies = may(access, "account", "read");
  const link = (field: string) => { const id = text(row.values[field]); return id ? [id] : []; };
  const [people, own] = await Promise.all([
    seesPeople ? rowsById(client, orgId, "contact", link("contactId")) : new Map<string, RegisterListRow>(),
    may(access, "deal", "read") ? dealsById(client, orgId, link("dealId")) : new Map<string, ListRow>(),
  ]);
  const companyIds = [...link("accountId"), ...[...people.values()].flatMap((p) => p.accountId ?? []), ...[...own.values()].flatMap((d) => text(d.values.companyId) ?? [])];
  const companies = seesCompanies ? await rowsById(client, orgId, "account", companyIds) : new Map<string, RegisterListRow>();
  const { person, deal, company = companies.get(text(deal?.values.companyId) ?? "") } = partiesOf(row, { people, companies, deals: own });

  // Its own deal unseen reads like a meeting that names none: `dealOfMeeting` says whether these are its own or what is open with them.
  const deals = deal ? [deal] : person || company
    ? [...(await dealsById(client, orgId, (await openDealsOf(ctx, caller, person?.id ?? null, company)).deals.slice(0, DEALS_MAX).map((d) => d.id))).values()] : [];
  const [rosters, pipelines] = await Promise.all([
    Promise.all(seesPeople ? deals.map((d) => ctx.runQuery(internal.dealCommittee.dealPeople, { orgId, userId, streamId: d.id, access })) : []),
    deals.length ? ctx.runQuery(api.pipelines.list, {}) : null,
  ]);
  const roles = new Map(rosters.flatMap((r) => r?.members.filter((m) => !m.unavailable).map((m) => [m.contactId, m.role as DealRole] as const) ?? []).reverse());
  const withRole = (p: MeetingPerson): BriefPerson => ({ ...p, role: roles.get(p.id) ?? null });
  const onDeals = [...roles.keys()].filter((id) => id !== person?.id);
  const involved = onDeals.length ? [...(await rowsById(client, orgId, "contact", onDeals)).values()].map(personOf) : [];
  const others = (involved.length ? involved
    : company && seesPeople && !hiddenFields(access, "contact").includes("accountId")
      ? (await client.listContacts(orgId, { filter: { accountIds: [company.id] }, limit: OTHERS_MAX + 1 })).rows.map((c) => ({ id: c.id, name: c.fullName, title: text(c.title), email: text(c.email) }))
      : []).filter((p) => p.id !== person?.id).slice(0, OTHERS_MAX).map(withRole);

  // What was said on the one deal there is counts too; of several nobody knows which, so only what the person took part in does.
  const about = { contactId: person?.id, dealId: deals.length === 1 ? deals[0].id : undefined, accountId: company?.id };
  const writers: MeetingPerson[] = person ? [personOf(person)] : others.slice(0, WRITERS_MAX);
  const [logged, ...written] = await Promise.all([
    saidEntries(ctx, caller, client, about, now),
    ...writers.map(async (w) => (await writtenEntries(ctx, caller, client, w.id)).map((e) => ({ ...e, with: w.id, ...(person ? {} : { others: w.name }) }))),
  ]);
  const entries: Array<HistoryEntry & { with?: string }> = [...logged.entries, ...written.flat()].filter((e) => e.id !== row.id && e.at <= now).sort((a, b) => b.at - a.at);
  const last = entries.find((e) => e.direction && (!person || !e.others));
  const shown = entries.slice(0, SAID_MAX);
  const spoken = new Set((await wordsOn(ctx, caller, shown, false)).map((w) => w.meetingId));
  const startAt = row.values.startAt;
  return {
    entries,
    brief: {
      meeting: {
        id: row.id, version: row.version, title: text(row.values.title) ?? UNNAMED_MEETING, startAt, endAt: meetingEnd(startAt, row.values.endAt), state: meetingState(row, now),
        location: text(row.values.location), notes: text(row.values.notes),
      },
      person: person ? { ...withRole(personOf(person)), linkedinUrl: text(person.values.linkedinUrl) } : null,
      company: company ? {
        id: company.id, name: company.title || company.id, customer: company.values.isCustomer === true, description: text(company.values.description), industry: text(company.values.industry),
        employees: number(company.values.employees), place: [text(company.values.city), text(company.values.country)].filter(Boolean).join(", ") || null, domain: text(company.values.domain),
      } : null,
      dealOfMeeting: Boolean(deal),
      deals: deals.map((d) => {
        const stage = text(d.values.stage);
        return { id: d.id, name: d.title, stage: pipelines?.flatMap((p) => p.stages).find((s) => s.value === stage)?.label ?? stage, amount: canReadDealMoney(access) ? number(d.values.amount) : null, currency: text(d.values.currency), closeDate: text(d.values.closeDate), nextStep: text(d.values.nextStep) };
      }),
      others,
      open: logged.tasks.filter((t) => t.status !== "completed").sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999")).slice(0, TASKS_MAX)
        .map((t) => ({ id: t.id, subject: t.subject, dueDate: t.dueDate, mine: t.ownerId === access.userId })),
      said: shown.map((e) => ({
        kind: e.kind, at: e.at, label: e.label, words: e.words.slice(0, SAID_CHARS), ...(e.others ? { others: e.others } : {}), ...(e.words.length > SAID_CHARS ? { cut: true as const } : {}),
        link: e.id ? { object: e.kind, id: e.id } : { object: "contact", id: e.with!, ...(e.key ? { entry: e.key } : {}) },
        ...((e === last && e.direction === "in") || e.waiting ? { unanswered: true as const } : {}), ...(e.id && spoken.has(e.id) ? { transcript: e.id } : {}),
      })),
      more: entries.length - shown.length,
      mayNote: !row.withheld && may(access, "meeting", "edit") && fieldLevel(access, "meeting", "notes") === "editable",
      maySayWho: !row.withheld && !person && may(access, "meeting", "edit") && fieldLevel(access, "meeting", "contactId") === "editable",
      projectedThrough: lowestThrough([page.projectedThrough, logged.projectedThrough].filter((p) => Object.keys(p).length > 0)),
    },
  };
}

/** The recorded words of the meetings among these entries that the caller may read (callImports.wordsOn). */
export async function wordsOn(ctx: ActionCtx, caller: ActionCaller, entries: readonly HistoryEntry[], forPlan: boolean): Promise<Array<{ meetingId: string; text: string }>> {
  const meetingIds = entries.flatMap((e) => (e.kind === "meeting" && e.id && !e.withheld ? [e.id] : []));
  return meetingIds.length ? admitThenRead(callerClient(ctx, caller), caller.orgId, (admitted) => ctx.runQuery(internal.callImports.wordsOn, { meetingIds, forPlan, admitted })) : [];
}

export const forMeeting = action({
  args: { meetingId: v.string() },
  handler: async (ctx, { meetingId }): Promise<MeetingBrief | null> => (await gatherBrief(ctx, await requireCaller(ctx, { read: true }), meetingId))?.brief ?? null,
});
