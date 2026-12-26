/**
 * What Canon holds about a buyer, as the person asking may see it, for a message drafted to them (emailDraftActions.ts)
 * and the last note shown beside the box, which needs no AI plan. Calls, meetings and notes come through the caller's
 * scoped client; an email's or LinkedIn message's text only where its mailbox's reading settings and the caller's role
 * show it on the timeline.
 */
import { ConvexError, v } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, type ActionCtx } from "./_generated/server";
import { activitiesForRecord } from "./activityTargets";
import { peopleOfCompany } from "./associations";
import { openDealsOf } from "./buyerReplies";
import { hiddenFields, may } from "./lib/access";
import type { Activity } from "./lib/activities";
import type { Held } from "./lib/email/draft";
import { activityEntries, enquiryEntries, languageToWrite, messageEntries, sourceOf, type DraftSource, type HistoryEntry } from "./lib/email/history";
import { reasonOf, seesLosses } from "./lib/lostDeals";
import type { ProjectedThrough } from "./lib/objects/listSpec";
import { lowestThrough } from "./lib/collections";
import { admitThenRead } from "./lib/scopedRecordClient";
import type { RecordClient } from "./lib/recordClient";
import { callerClient, requireCaller, waitForProjector, type ActionCaller } from "./records";

/** Deals of the person's own that a message from their page reads. */
const DEALS_READ = 3;
const DEAL_TEXT = 1_500;
/** Meetings whose notes one draft reads. */
const MEETINGS_READ = 20;
/** How long a draft waits for a call saved a moment ago to reach the lists. */
const SAVED_MS = 5_000;
/** The most of the last note shown beside the box. */
const LAST_CHARS = 3_000;

type Task = Extract<Activity, { kind: "task" }>;

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
type About = { contactId: string; dealId?: string; /** The call or meeting they write about, read whatever its age. */ about?: string };

/** The records a meeting's own fields name. */
const LINKS = ["contactId", "accountId", "dealId"];

/** The notes of these meetings ("" without any), less those about a person, company or deal the caller can't see: a meeting's words can name them. */
async function meetingNotes(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, activities: readonly Activity[], about?: string): Promise<Map<string, string>> {
  const met = activities.filter((a) => a.kind === "meeting").filter((a, i) => i < MEETINGS_READ || a.id === about);
  const hidden = hiddenFields(caller.access, "meeting");
  if (!met.length || LINKS.some((f) => hidden.includes(f))) return new Map();
  const ids = met.map((m) => m.id);
  const [page, edges] = await Promise.all([
    client.listObjects(caller.orgId, "meeting", { fields: [...LINKS, ...(hidden.includes("notes") ? [] : ["notes"])], skipCount: true, filter: [{ field: "id", op: "in", value: ids }], limit: ids.length }),
    ctx.runQuery(internal.activityTargets.targetsOf, { orgId: caller.orgId as Id<"organizations">, activityIds: ids }),
  ]);
  const seen = new Map(met.map((m) => [m.id, new Set((m.targets ?? []).map((t) => t.id))]));
  return new Map(page.rows.flatMap((row): Array<[string, string]> => {
    const about = [...LINKS.flatMap((f) => text(row.values[f]) ?? []), ...(edges[row.id] ?? [])];
    return about.every((id) => seen.get(row.id)?.has(id)) ? [[row.id, text(row.values.notes) ?? ""]] : [];
  }));
}

/** The calls, meetings and notes about the person, and those about the deal; with no person, those about the deal or else the company, each naming who was in it. */
export async function saidEntries(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, { contactId, dealId, accountId, about }: Omit<About, "contactId"> & { contactId?: string; accountId?: string }, now: number): Promise<{ entries: HistoryEntry[]; /** The tasks among the same activities. */ tasks: Task[]; /** Those the person's own name, the latest first. */ dealIds: string[]; projectedThrough: ProjectedThrough }> {
  const [own, ...rest] = await Promise.all([
    contactId ? activitiesForRecord(ctx, caller, "contact", contactId, about) : { activities: [], projectedThrough: {} },
    ...(dealId ? [activitiesForRecord(ctx, caller, "deal", dealId)] : []), ...(accountId && !contactId && !dealId ? [activitiesForRecord(ctx, caller, "account", accountId)] : []),
  ]);
  const reads = [own, ...rest];
  const activities = [...new Map(reads.flatMap((r) => r.activities).map((a) => [a.id, a])).values()].sort((a, b) => b.at - a.at);
  const theirs = contactId ? own.activities : activities.filter((a) => !a.targets?.some((t) => t.object === "contact"));
  return {
    entries: activityEntries(activities, new Set(theirs.map((a) => a.id)), await meetingNotes(ctx, caller, client, activities, about), now),
    tasks: activities.filter((a) => a.kind === "task"),
    dealIds: [...new Set(own.activities.flatMap((a) => (a.targets ?? []).filter((t) => t.object === "deal").map((t) => t.id)))],
    projectedThrough: lowestThrough(reads.map((r) => r.projectedThrough).filter((p) => Object.keys(p).length > 0)),
  };
}

/** The last deal lost with someone whose every deal was: what was said on it is still between us. */
async function lostWith(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, contactId: string): Promise<string | null> {
  // Someone the caller can't see: which deals they were on is not said either.
  if (!seesLosses(caller.access) || !(await client.getContact(caller.orgId, contactId))) return null;
  const deals = await ctx.runQuery(internal.dealCommittee.dealsOfContact, { orgId: caller.orgId as Id<"organizations">, contactId, access: caller.access });
  if (deals.some((d) => d.outcome !== "lost")) return null;
  const dated = await Promise.all((deals.length > 1 ? deals.slice(-DEALS_READ) : deals).map(async ({ streamId }) => ({
    streamId, on: deals.length > 1 ? text((await ctx.runQuery(api.objects.get, { streamId: streamId as Id<"canonEntities"> }).catch(() => null))?.values.closeDate) ?? "" : "",
  })));
  return dated.sort((a, b) => b.on.localeCompare(a.on))[0]?.streamId ?? null;
}

/** The name, stage and next step of the deal, or of the open ones the person is on, that their calls and meetings were about, or else the last one lost with them. Its amount and an open one's close date are ours alone, so no draft is given them. */
async function dealsHeld(ctx: ActionCtx, caller: ActionCaller, { contactId, dealId }: About, lost: string | null, named: Promise<{ dealIds: string[] }>): Promise<Held["deals"]> {
  if (!may(caller.access, "deal", "read")) return [];
  const orgId = caller.orgId as Id<"organizations">;
  const own = dealId ? [dealId] : (await openDealsOf(ctx, caller, contactId, undefined)).deals.map((d) => d.id);
  const about = own.length ? own : (await named).dealIds;
  const ids = (about.length || !lost ? about : [lost]).slice(0, DEALS_READ);
  const [deals, pipelines, reasons] = await Promise.all([
    // A link can hold an id that is no deal's here.
    Promise.all(ids.map((id) => ctx.runQuery(api.objects.get, { streamId: id as Id<"canonEntities"> }).catch(() => null))),
    ids.length ? ctx.runQuery(api.pipelines.list, {}) : null,
    ids.length ? ctx.runQuery(internal.lostBuyers.reasonFields, { orgId }) : [],
  ]);
  return deals.flatMap((deal) => {
    if (deal?.object !== "deal") return [];
    const stage = text(deal.values.stage), lostOn = deal.values.isClosed === true && deal.values.isWon === false && text(deal.values.closeDate);
    return [{ name: deal.title, stage: pipelines?.flatMap((p) => p.stages).find((s) => s.value === stage)?.label ?? stage, nextStep: text(deal.values.nextStep), about: text(deal.values.description)?.slice(0, DEAL_TEXT) ?? null, ...(lostOn && { lost: { on: lostOn, why: reasonOf(deal.values, reasons) } }) }];
  });
}

/** One buyer's deal never feeds a message to another: they are on it, among the company's people its message box offers, or named with it on a call, meeting or note. */
async function onDeal(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, { contactId, dealId }: { contactId: string; dealId: string }, named: Promise<{ dealIds: string[] }>): Promise<boolean> {
  const orgId = caller.orgId as Id<"organizations">;
  const [deal, contact, { dealIds }] = await Promise.all([
    ctx.runQuery(internal.dealCommittee.dealPeople, { orgId, userId: caller.userId as Id<"users">, streamId: dealId, access: caller.access }),
    client.getContact(orgId, contactId), named,
  ]);
  if (!deal) return false;
  if (dealIds.includes(dealId) || deal.members.some((m) => m.contactId === contactId) || (deal.companyId && contact?.accountId === deal.companyId)) return true;
  return Boolean(deal.companyId) && (await peopleOfCompany(ctx, client, orgId, deal.companyId!)).some((p) => p.id === contactId);
}

/** The emails, LinkedIn messages and website enquiries with this person. The caller has checked that they see the person. */
export async function writtenEntries(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, contactId: string): Promise<HistoryEntry[]> {
  const [messages, enquiries, last] = await Promise.all([
    admitThenRead(client, caller.orgId, (admitted) => ctx.runQuery(internal.observations.forContactFor, { contactId, admitted })),
    ctx.runQuery(internal.enquiries.read, { contactId }),
    ctx.runQuery(internal.unanswered.lastOf, { contactId }),
  ]);
  const sent = messages ? messageEntries(messages.log, messages.texts, caller.userId) : [];
  // An email that was not delivered told them nothing.
  const lost = last && (last.failed || last.returned) ? sent.find((e) => e.mine && e.kind === last.channel && e.subject === last.subject && Math.abs(e.at - last.sentAt) < 60_000) : undefined;
  return [...sent.map((e) => (e === lost ? { ...e, label: `${e.label} (not delivered)`, direction: null } : e)), ...enquiryEntries(enquiries)];
}

/** Everything a draft to this person reads, uncut and in no order (history.ts capHistory). The caller has checked that they see the person. */
export async function buyerHistory(ctx: ActionCtx, caller: ActionCaller, about: About, now: number): Promise<{ entries: HistoryEntry[]; deals: Held["deals"] }> {
  const client = callerClient(ctx, caller);
  const { contactId } = about;
  // A call saved a moment ago is what this is usually about. When it is late, the rest still makes a draft.
  await waitForProjector(ctx, client, caller.orgId, AbortSignal.timeout(SAVED_MS)).catch(() => undefined);
  const lost = about.dealId ? null : await lostWith(ctx, caller, client, contactId);
  const saying = saidEntries(ctx, caller, client, lost ? { ...about, dealId: lost } : about, now);
  if (about.dealId && !(await onDeal(ctx, caller, client, { contactId, dealId: about.dealId }, saying))) throw new ConvexError("This person isn’t on that deal or at its company. Add them to the deal, or write to them without it.");
  const [said, written, deals] = await Promise.all([saying, writtenEntries(ctx, caller, client, contactId), dealsHeld(ctx, caller, about, lost, saying)]);
  return { entries: [...said.entries, ...written], deals };
}

/** The language a message to this person would be drafted in, to see and change before Canon drafts it (history.ts languageToWrite). */
export const language = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<{ language: string | null }> => {
    const caller = await requireCaller(ctx, { read: true });
    const [messages, enquiries] = await Promise.all([
      admitThenRead(callerClient(ctx, caller), caller.orgId, (admitted) => ctx.runQuery(internal.observations.forContactFor, { contactId, admitted })),
      ctx.runQuery(internal.enquiries.read, { contactId }),
    ]);
    // Someone the caller can't see: nothing is said about them.
    return { language: messages && languageToWrite([...messageEntries(messages.log, messages.texts, caller.userId), ...enquiryEntries(enquiries)]) };
  },
});

/** The latest call, meeting or note with words about the person, or the deal, to have in view while writing to them; or the call or meeting they write `about`. */
export const lastNote = action({
  args: { contactId: v.string(), dealId: v.optional(v.string()), about: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ note: DraftSource | null; projectedThrough: ProjectedThrough }> => {
    const caller = await requireCaller(ctx, { read: true });
    const client = callerClient(ctx, caller);
    // They just saved it on the page they came from.
    if (args.about) await waitForProjector(ctx, client, caller.orgId, AbortSignal.timeout(SAVED_MS)).catch(() => undefined);
    const lost = args.dealId ? null : await lostWith(ctx, caller, client, args.contactId);
    const { entries, projectedThrough } = await saidEntries(ctx, caller, client, lost ? { ...args, dealId: lost } : args, Date.now());
    const written = entries.filter((e) => e.words).sort((a, b) => b.at - a.at);
    const note = written.find((e) => args.about && e.id === args.about) ?? written[0];
    return { note: note ? sourceOf(note, LAST_CHARS) : null, projectedThrough };
  },
});
