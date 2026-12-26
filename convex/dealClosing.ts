/** What the app asks once a person marks a deal won or lost, what they answer, and its undo (docs/record-api.md, "Closing a deal"). */
import { ConvexError, v, type Infer } from "convex/values";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { can } from "./lib/capabilities";
import { fieldLevel, hiddenFields, mayWriteField } from "./lib/access";
import { CLOSING_FIELDS } from "./lib/dealClosing";
import { getCurrentUser, requireUser } from "./lib";
import { createOnce } from "./lib/idempotency";
import { localTime, zoneOf } from "./lib/timeZone";
import { resolveInterface } from "./lib/modules/interfaceChoices";
import { systemScope, type ModuleDoc } from "./lib/modules/scope";
import { DEFAULT_REASONS, lossLabels } from "../modules/kernel/dealReasons";
import { logAsCaller } from "./activityTargets";
import { dealOfStream } from "./dealCommittee";
import { calendarDay } from "./dealReview";
import { lifecycle, streamVersion, writeAs } from "./objects";
import { accessFor, dealVisible } from "./permissions";

type Save = { shard: number; seq: number };

/** More than a list anyone picks from. */
const REASONS_MAX = 200;

/** The workspace's reasons for a loss: the module's that keeps them, else Canon's own. */
async function lossReasons(ctx: QueryCtx, orgId: Id<"organizations">): Promise<string[]> {
  const from = await resolveInterface(ctx, orgId, "dealReasons.v1");
  const scope = "moduleId" in from ? await systemScope(ctx, orgId, from.moduleId) : null;
  const kept = scope ? lossLabels(((await scope.provide("dealReasons.v1", {}, REASONS_MAX)) as ModuleDoc[]).map((d) => ({ label: d.data.label, applies: d.data.applies }))) : [];
  return kept.length ? kept : lossLabels(DEFAULT_REASONS);
}

/**
 * A deal someone closed in Canon, with what it was before. Null for an open deal, one a CRM or a file closed, and one
 * the caller cannot see. `closing` is the version of the save that closed it. A field hidden from the caller's role is
 * null, and `may` says which they can still change. A role that can't see whether a deal is won is told nothing.
 */
async function closedDeal(ctx: QueryCtx, user: Doc<"users">, streamId: string) {
  const deal = await dealOfStream(ctx, user.orgId, streamId);
  const access = await accessFor(ctx, user);
  if (!deal?.closing || !deal.isClosed || deal.archivedAt !== undefined || !dealVisible(access, deal)) return null;
  if (hiddenFields(access, "deal").some((f) => f === "isClosed" || f === "isWon")) return null;
  const { closing } = deal;
  const seen = <T>(field: string, value: T | undefined): T | null => (fieldLevel(access, "deal", field) === "hidden" ? null : value ?? null);
  const each = <T>(of: (field: (typeof CLOSING_FIELDS)[number]) => T) => Object.fromEntries(CLOSING_FIELDS.map((f) => [f, of(f)])) as Record<(typeof CLOSING_FIELDS)[number], T>;
  return {
    name: deal.name, won: deal.isWon, closing: closing.version ?? null, version: await streamVersion(ctx, user.orgId, streamId as Id<"canonEntities">),
    closeDate: seen("closeDate", deal.closeDate), openCloseDate: seen("closeDate", closing.openCloseDate),
    amount: seen("amount", deal.amount), currency: seen("currency", deal.currency), lossReason: seen("lossReason", deal.lossReason),
    companyId: seen("companyId", deal.companyId),
    // A CRM's deals all say one-time revenue: its sync knows no better.
    oneTime: seen("dealType", deal.dealType) === "one_time" || (deal.revenueType === "one_time" && !deal.crmProvider), renewal: seen("dealType", deal.dealType) === "renewal", contractLengthMonths: deal.contractLengthMonths ?? null,
    from: each((f) => seen<string | number>(f, closing.from[f])),
    may: each((f) => can(user, "deals.write") && !access.preview && mayWriteField(access, "deal", f)),
  };
}

export const asked = query({
  args: { streamId: v.string() },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    const deal = user && await closedDeal(ctx, user, args.streamId);
    return deal && {
      ...deal,
      today: localTime(Date.now(), zoneOf(await ctx.db.get(user.orgId))).date,
      reasons: deal.won ? [] : await lossReasons(ctx, user.orgId),
    };
  },
});

const nullable = { number: v.union(v.number(), v.null()), string: v.union(v.string(), v.null()) };
const itemArg = { object: v.union(v.literal("task"), v.literal("meeting")), id: v.id("canonEntities"), version: v.number() };
/** What `finish` did, for `undo`: the deal's version after it, whether it set the amount, the tasks and meetings it finished and the task it added. */
const doneArg = v.object({
  version: v.number(), amount: v.boolean(),
  items: v.array(v.object({ ...itemArg, was: nullable.string })),
  task: v.union(v.object({ id: v.id("canonEntities"), version: v.number() }), v.null()),
});
const SHOWN = ["closing", "closeDate", "amount", "lossReason"] as const;

type Written = Awaited<ReturnType<typeof writeAs>> | Awaited<ReturnType<typeof logAsCaller>>;
/** A write that landed. Any other ends the transaction, so the step is saved whole or not at all. */
function landed(out: Written, conflict: string) {
  if (out.status === "applied" || out.status === "unchanged") return out;
  throw new ConvexError(out.status === "conflict" ? conflict : out.status === "invalid" ? out.errors.map((e) => e.message).join("; ") : "Not saved");
}
const saveOf = (out: Written) => ("shard" in out && out.shard !== undefined && out.seq !== undefined ? [{ shard: out.shard, seq: out.seq }] : []);

/**
 * Save the step in one transaction: what the deal closed at, the tasks and meetings it finishes (a task completed, a
 * meeting canceled) and a follow-up task. `seen` is what the step showed. Null, with nothing saved, once anyone
 * reopened the deal or changed a field it shows; a task or meeting changed since refuses the save. `key` makes a save
 * sent again after a lost answer the same save.
 */
export const finish = mutation({
  args: {
    streamId: v.id("canonEntities"), key: v.string(),
    seen: v.object({ closing: nullable.number, closeDate: nullable.string, amount: nullable.number, lossReason: nullable.string }),
    values: v.object({ closeDate: v.optional(v.string()), amount: v.optional(nullable.number), lossReason: v.optional(nullable.string) }),
    items: v.array(v.object({ ...itemArg, was: nullable.string })),
    next: v.optional(v.object({ subject: v.string(), dueDate: v.string() })),
    /** When a won deal's company comes up again (lib/renewals.ts). Reopening the deal takes it back. */
    comesUpOn: v.optional(v.string()),
  },
  handler: async (ctx, { key, ...args }): Promise<{ saves: Save[]; done: Infer<typeof doneArg> } | null> => {
    const user = await requireUser(ctx);
    return createOnce(ctx, { orgId: user.orgId, userId: user._id }, key, { op: "dealClosing.finish", ...args }, async () => {
      const now = await closedDeal(ctx, user, args.streamId);
      if (!now || SHOWN.some((f) => now[f] !== args.seen[f])) return null;
      const saves: Save[] = [], items: Infer<typeof doneArg>["items"] = [];
      let version = now.version;
      if (Object.keys(args.values).length) {
        const out = landed(await writeAs(ctx, { object: "deal", streamId: args.streamId, values: args.values, expectedVersion: version }, new Set()), "The deal has changed since.");
        saves.push(...saveOf(out));
        version = await streamVersion(ctx, user.orgId, args.streamId);
      }
      for (const { object, id, version: expectedVersion, was } of args.items) {
        const values = object === "task" ? { status: "completed" } : { outcome: "canceled" };
        const out = landed(await writeAs(ctx, { object, streamId: id, values, expectedVersion }, new Set()), "A task or meeting here has changed since. Look at the list again, then save.");
        saves.push(...saveOf(out));
        items.push({ object, id, version: await streamVersion(ctx, user.orgId, id), was });
      }
      if (args.comesUpOn !== undefined) {
        const deal = await dealOfStream(ctx, user.orgId, args.streamId);
        if (!deal || !now.won || !Object.values(now.may).some(Boolean)) throw new ConvexError("You can't say when this customer comes up again: that takes a won deal you may edit.");
        await ctx.db.patch(deal._id, { comesUpOn: calendarDay(args.comesUpOn), comesUpSaidAt: Date.now() });
      }
      if (!args.next) return { saves, done: { version, amount: "amount" in args.values, items, task: null } };
      const added = await logAsCaller(ctx, user, { object: "task", values: { ...args.next, status: "not_started", ownerId: user._id }, targets: [{ object: "deal", id: args.streamId }] }, new Set());
      if (added.status !== "applied") throw new ConvexError(added.status === "invalid" ? added.errors.map((e) => e.message).join("; ") : "The follow-up was not saved");
      saves.push(...saveOf(added));
      return { saves, done: { version, amount: "amount" in args.values, items, task: { id: added.streamId as Id<"canonEntities">, version: added.version } } };
    }, (out) => out !== null);
  },
});

/**
 * Put the deal back as it was before it closed, and what `finish` did with it, in one transaction. Null, with nothing
 * changed, once anyone changed the deal after the step. A task or meeting changed since stays as it is, in `left`. What
 * the caller's role can't write comes back with the stage (lib/dealClosing.ts).
 */
export const undo = mutation({
  args: { streamId: v.id("canonEntities"), closing: nullable.number, done: doneArg },
  handler: async (ctx, { streamId, closing, done }): Promise<{ saves: Save[]; left: string[] } | null> => {
    const user = await requireUser(ctx);
    const now = await closedDeal(ctx, user, streamId);
    if (!now || now.closing !== closing || now.version !== done.version) return null;
    const { amount, ...held } = now.from;
    const values = {
      ...Object.fromEntries(Object.entries(held).filter(([f, value]) => value !== null && now.may[f as keyof typeof held])),
      ...(done.amount ? { amount } : {}),
    };
    const saves = saveOf(landed(await writeAs(ctx, { object: "deal", streamId, values, expectedVersion: done.version }, new Set()), "The deal has changed since."));
    const deal = await dealOfStream(ctx, user.orgId, streamId);
    if (deal?.comesUpOn !== undefined) await ctx.db.patch(deal._id, { comesUpOn: undefined, comesUpSaidAt: undefined });
    const left: string[] = [];
    for (const { object, id, version: expectedVersion, was } of done.items) {
      const out = await writeAs(ctx, { object, streamId: id, values: object === "task" ? { status: was } : { outcome: was }, expectedVersion }, new Set());
      if (out.status === "conflict") left.push(id);
      else saves.push(...saveOf(landed(out, "")));
    }
    if (done.task) {
      const out = await lifecycle(ctx, { object: "task", streamId: done.task.id, expectedVersion: done.task.version }, "delete");
      if (out.status === "conflict") left.push(done.task.id);
      else saves.push(...saveOf(landed(out, "")));
    }
    return { saves, left };
  },
});
