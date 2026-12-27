/**
 * The weekly deal review: the caller's open deals that need a decision, each with why, from what the workspace recorded
 * (lib/dealReview.ts). Home, the Opportunities review page and agents read the same list. It needs no AI plan and
 * sends nothing.
 */
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalQuery, mutation, type ActionCtx, type MutationCtx } from "./_generated/server";
import { theirsFirst } from "./callList";
import { contactHistory, inBatches, latestOf, peopleOnDeals, readsHistory } from "./contactHistory";
import { dealOfStream } from "./dealCommittee";
import { memberInOrg, requireUser } from "./lib";
import { hiddenFields, isRestricted, may } from "./lib/access";
import { can } from "./lib/capabilities";
import { lowestThrough } from "./lib/collections";
import { byUrgency, dayAfter, PUT_OFF_DAYS, reviewReasons, type ReviewReason } from "./lib/dealReview";
import { hygienePolicy } from "./lib/hygienePolicy";
import { LIST_LIMIT_MAX, type ListFilter, type ListRow, type ProjectedThrough } from "./lib/objects/listSpec";
import type { ListBatchItem, RecordClient } from "./lib/recordClient";
import { asListError } from "./objects";
import { accessFor, dealVisible } from "./permissions";
import { callerClient, requireCaller, type ActionCaller } from "./records";
import type { HygieneModel } from "../recipes/models";

/** Deals whose people and history are read at once. */
export const DEALS_AT_ONCE = 30;
/** Deals one member can have put off at once. */
const PUT_OFF_READ = 1000;
const DAY = 86_400_000;
const LINKS = ["dealId", "contactId", "accountId"] as const;
const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
const num = (x: unknown) => (typeof x === "number" ? x : null);

export type ReviewRow = {
  id: string; version: number; name: string; reasons: ReviewReason[];
  company: { id: string; name: string } | null;
  ownerId: string | null;
  amount: number | null; currency: string | null; stage: string | null; closeDate: string | null;
  /** What the deal's stage said of it, for undoing a change of stage. */
  forecastCategory: string | null; probability: number | null;
  /** The next step written on the deal, which has no date. */
  nextStep: string | null;
  /** An open follow-up on the deal whose day has passed, or that has none: not a plan. */
  task: { subject: string; dueDate: string | null } | null;
  /** Null when nobody was in touch, or the caller's role hides some of it. */
  lastContactAt: number | null;
  addedAt: number;
};
export type DealReview = {
  rows: ReviewRow[];
  /** Whose deals these are: the caller's (with unowned ones, for someone who edits every deal), everyone's, or one member's id. */
  whose: string;
  /** Whether the caller may ask for someone else's. */
  choose: boolean;
  /** Open deals looked at, and their amounts by currency, null when the caller's role hides them. */
  open: number; pipeline: Array<{ currency: string; amount: number }> | null;
  /** Deals left out because the caller said they are still fine, until each one's day. */
  putOff: number;
  /** There are more open deals than were looked at. */
  partial: boolean;
  /** Whether close dates were checked: the caller sees them, and the workspace has not turned that rule off. */
  dates: boolean;
  /** Whether the caller's role shows what contact and plans rest on. `some`: only the records they see count. */
  activity: "all" | "some" | "none";
  projectedThrough: ProjectedThrough;
};

/** What only the database knows: the deals this member put off, and until when. */
export const putOffBy = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), today: v.string() },
  handler: async (ctx, { orgId, userId, today }): Promise<string[]> =>
    (await ctx.db.query("dealReviews").withIndex("by_orgId_and_userId_and_until", (q) => q.eq("orgId", orgId).eq("userId", userId).gt("until", today)).take(PUT_OFF_READ)).map((r) => r.dealId),
});

/** Whether the member an admin is viewing the workspace as edits every deal. */
export const editsEveryDeal = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users") },
  handler: async (ctx, { orgId, userId }): Promise<boolean> => {
    const member = await memberInOrg(ctx, userId, orgId);
    return member !== null && can(member, "deals.write");
  },
});

export function calendarDay(today: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || Number.isNaN(Date.parse(today))) throw new ConvexError("today must be YYYY-MM-DD");
  return today;
}

/**
 * Reads deals, at most DEALS_AT_ONCE at a time, each with its last contact, what is planned on it and why it needs a decision,
 * with no reason for one that is fine. `readable`: whether the caller's role shows what contact and plans rest on.
 * What each read reflects is added to `through`.
 */
export function dealFacts(ctx: ActionCtx, caller: ActionCaller, client: RecordClient, today: string, model: HygieneModel, through: ProjectedThrough[]) {
  const { access } = caller;
  const orgId = caller.orgId as Id<"organizations">;
  const hidden = new Set(hiddenFields(access, "deal"));
  const policy = hygienePolicy(model, today);
  const now = Date.now();
  const taskHidden = new Set(hiddenFields(access, "task"));
  const readable = may(access, "contact", "read") && readsHistory(caller, "call", LINKS) && readsHistory(caller, "meeting", LINKS)
    && may(access, "task", "read") && ![...LINKS, "status", "dueDate"].some((f) => taskHidden.has(f)) && !hidden.has("companyId");

  async function read(batch: readonly ListRow[]): Promise<ReviewRow[]> {
    const { companies, contacts, of: people } = await peopleOnDeals(ctx, caller, client, batch.map((d) => ({ id: d.id, companyId: text(d.values.companyId) })));
    const ids = { dealId: batch.map((d) => d.id), contactId: [...new Set(people.flat())], accountId: [...companies.keys()] };
    const open = { field: "status", op: "neq", value: "completed" } as const;
    const reads: ListBatchItem[] = !readable ? [] : LINKS.flatMap((field) => (!ids[field].length ? [] : [{
      kind: "projection" as const, object: "task", body: {
        filter: [{ field, op: "in" as const, value: ids[field] }, open, { field: "dueDate", op: "gte" as const, value: today }], sort: { field: "dueDate", dir: "asc" as const }, limit: LIST_LIMIT_MAX, skipCount: true },
    }])).concat({ kind: "projection", object: "task", body: { filter: [{ field: "dealId", op: "in", value: ids.dealId }, open], sort: { field: "dueDate", dir: "asc" }, limit: LIST_LIMIT_MAX, skipCount: true } });
    const [history, pages] = readable ? await Promise.all([
      contactHistory(ctx, caller, client, { dealIds: ids.dealId, contactIds: ids.contactId, companyIds: ids.accountId, rows: [...contacts.values(), ...batch] }, now),
      asListError(() => client.listBatch(orgId, reads)),
    ]) : [null, []];
    through.push(...history?.through ?? [], ...pages.map((p) => p.projectedThrough));
    const tasks = [...new Map(pages.flatMap((p) => p.rows).map((t) => [t.id, t])).values()];
    return batch.map((d, i): ReviewRow => {
      const company = companies.get(text(d.values.companyId) ?? "");
      const about = new Set([d.id, ...people[i], ...(company ? [company.id] : [])]);
      // What names another deal is planned for that one.
      const here = (dealId: string | null) => dealId === null || dealId === d.id;
      const planned = tasks.some((t) => (text(t.values.dueDate) ?? "") >= today && here(text(t.values.dealId)) && LINKS.some((f) => about.has(text(t.values[f]) ?? "")))
        || [...about].some((id) => history?.ahead.get(id)?.some((m) => here(m.dealId)));
      const last = history && latestOf(history.last, [...about]), lastContactAt = last?.at ?? null;
      // A deal just brought in with an old last contact gets the same few days as any new one.
      const quietSince = last && last.channel === null ? Math.max(last.at, d.createdAt) : lastContactAt;
      const closeDate = text(d.values.closeDate);
      const reasons = reviewReasons({ closeDate, activity: history && { lastContactAt: quietSince, planned }, addedAt: d.createdAt }, policy, model.disabledRules);
      const left = tasks.filter((t) => text(t.values.dealId) === d.id && (text(t.values.dueDate) ?? "") < today).sort((a, b) => (text(b.values.dueDate) ?? "").localeCompare(text(a.values.dueDate) ?? ""))[0];
      const currency = text(d.values.currency)?.toUpperCase() ?? null;
      return {
        id: d.id, version: d.version, name: d.title, reasons, company: company ? { id: company.id, name: company.title || company.id } : null,
        ownerId: text(d.values.ownerId), amount: currency ? num(d.values.amount) : null, currency, stage: text(d.values.stage), closeDate, forecastCategory: text(d.values.forecastCategory), probability: num(d.values.probability),
        nextStep: text(d.values.nextStep), task: left ? { subject: text(left.values.subject) ?? left.title, dueDate: text(left.values.dueDate) } : null,
        lastContactAt, addedAt: d.createdAt,
      };
    });
  }
  return { read, readable };
}

export const list = action({
  args: {
    /** The caller's calendar day (YYYY-MM-DD). */
    today: v.string(),
    /** `mine`, `everyone` or a member's id. Without it, the caller's own, else everyone's for someone who edits every deal. */
    owner: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<DealReview | null> => dealsToReview(ctx, await requireCaller(ctx, { read: true }), args),
});

/** The same as `list` for a caller already known: the morning email reads it as its member (homeMorningRead.ts). */
export async function dealsToReview(ctx: ActionCtx, caller: ActionCaller, args: { today: string; owner?: string }): Promise<DealReview | null> {
  const today = calendarDay(args.today);
  const { access } = caller;
  const orgId = caller.orgId as Id<"organizations">;
  const hidden = new Set(hiddenFields(access, "deal"));
  if (!may(access, "deal", "read") || hidden.has("isClosed")) return null;
  // Under "View as", the member being viewed.
  const memberId = access.userId;
  const editsAll = access.preview ? await ctx.runQuery(internal.dealReview.editsEveryDeal, { orgId, userId: memberId as Id<"users"> }) : can(caller, "deals.write");
  const choose = editsAll && !hidden.has("ownerId");
  // Without owners, whose a deal is can't be told, so there is no list of one's own.
  if (hidden.has("ownerId") && !editsAll) return null;
  const client = callerClient(ctx, caller);
  const open = (filter: ListFilter[]) => asListError(() => client.listObjects(orgId, "deal", {
    filter: [{ field: "isClosed", op: "eq", value: false }, ...filter], limit: LIST_LIMIT_MAX,
    // The earliest to close first, so what one read leaves out closes last.
    ...(hidden.has("closeDate") ? {} : { sort: { field: "closeDate", dir: "asc" as const } }),
  }));
  const of = async (owner: string) => {
    const page = await open(owner === "everyone" ? [] : [{ field: "ownerId", op: "eq", value: owner }]);
    return { rows: page.rows, total: page.total, through: page.projectedThrough };
  };
  const owner = hidden.has("ownerId") ? "everyone" : choose ? args.owner : "mine";
  const own = owner === undefined || owner === "mine";
  // Someone who edits every deal also settles the ones nobody owns.
  const first = own && choose ? await theirsFirst(open, memberId, false) : null;
  const whose = !own ? owner : first?.whose === "everyone" && owner === undefined ? "everyone" : "mine";
  const found = !own ? await of(owner) : !first ? await of(memberId) : whose === "everyone" || first.whose === "mine" ? first : { rows: [], total: 0, through: first.through };

  const [off, model] = await Promise.all([
    ctx.runQuery(internal.dealReview.putOffBy, { orgId, userId: memberId as Id<"users">, today }),
    ctx.runQuery(internal.hygiene.modelFor, { orgId }),
  ]);
  const held = new Set(off);
  const deals = found.rows.filter((d) => !held.has(d.id));
  const through: ProjectedThrough[] = [found.through];

  const rows: ReviewRow[] = [];
  const { read, readable } = dealFacts(ctx, caller, client, today, model, through);
  for (const batch of inBatches(deals, DEALS_AT_ONCE)) rows.push(...(await read(batch)).filter((r) => r.reasons.length));
  const sums = new Map<string, number>();
  for (const d of found.rows) {
    const currency = text(d.values.currency)?.toUpperCase(), amount = num(d.values.amount);
    if (currency && amount) sums.set(currency, (sums.get(currency) ?? 0) + amount);
  }
  return {
    rows: rows.sort(byUrgency), whose, choose, open: found.rows.length, putOff: found.rows.length - deals.length, partial: found.total > found.rows.length,
    pipeline: hidden.has("amount") || hidden.has("currency") ? null : [...sums].map(([currency, amount]) => ({ currency, amount })).sort((a, b) => b.amount - a.amount),
    dates: !hidden.has("closeDate") && !model.disabledRules.includes("past-close-date"),
    activity: !readable ? "none" : isRestricted(access) ? "some" : "all",
    projectedThrough: lowestThrough(through),
  };
}

/** The caller's own answer on a deal they can see. */
async function answerOf(ctx: MutationCtx, dealId: string) {
  const user = await requireUser(ctx);
  const deal = await dealOfStream(ctx, user.orgId, dealId);
  const access = await accessFor(ctx, user);
  if (!deal || deal.archivedAt !== undefined || !may(access, "deal", "read") || !dealVisible(access, deal)) throw new ConvexError("Deal not found");
  const row = await ctx.db.query("dealReviews").withIndex("by_orgId_and_userId_and_dealId", (q) => q.eq("orgId", user.orgId).eq("userId", user._id).eq("dealId", dealId)).unique();
  return { user, row };
}

/** "Still fine, ask me next week": the deal stays off the caller's review for a week, whatever it says. */
export const putOff = mutation({
  args: { id: v.string(), today: v.string() },
  handler: async (ctx, { id, today }): Promise<{ until: string }> => {
    // A calendar day is at most a day from the server's, wherever the caller is.
    if (Math.abs(Date.parse(calendarDay(today)) - Date.now()) > 2 * DAY) throw new ConvexError("today must be your current calendar day");
    const { user, row } = await answerOf(ctx, id);
    const until = dayAfter(today, PUT_OFF_DAYS);
    if (row) await ctx.db.patch(row._id, { until });
    else await ctx.db.insert("dealReviews", { orgId: user.orgId, userId: user._id, dealId: id, until });
    return { until };
  },
});

/** Take "Still fine" back. */
export const askAgain = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    const { row } = await answerOf(ctx, id);
    if (row) await ctx.db.delete(row._id);
    return null;
  },
});
