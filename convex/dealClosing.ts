/** What the app asks once a person marks a deal won or lost, what they answer, and its undo (docs/record-api.md, "Closing a deal"). */
import { ConvexError, v } from "convex/values";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { can } from "./lib/capabilities";
import { fieldLevel, hiddenFields, mayWriteField } from "./lib/access";
import { CLOSING_FIELDS, heldOf } from "./lib/dealClosing";
import { mayWithholdWords } from "./lib/meetingWords";
import { getCurrentUser, requireUser } from "./lib";
import { createOnce } from "./lib/idempotency";
import { localTime, zoneOf } from "./lib/timeZone";
import { resolveInterface } from "./lib/modules/interfaceChoices";
import { systemScope, type ModuleDoc } from "./lib/modules/scope";
import { DEFAULT_REASONS, lossLabels } from "../modules/kernel/dealReasons";
import { logAsCaller } from "./activityTargets";
import { dealOfStream } from "./dealCommittee";
import { calendarDay } from "./dealReview";
import { GET_FOLD_CAP, lifecycle, recordVisibleTo, requireWritable, streamVersion, view, writeAs } from "./objects";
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
  const may = each((f) => can(user, "deals.write") && !access.preview && mayWriteField(access, "deal", f));
  return {
    name: deal.name, won: deal.isWon, closing: closing.version ?? null, version: await streamVersion(ctx, user.orgId, streamId as Id<"canonEntities">),
    closeDate: seen("closeDate", deal.closeDate), openCloseDate: seen("closeDate", closing.openCloseDate),
    amount: seen("amount", deal.amount), currency: seen("currency", deal.currency), lossReason: seen("lossReason", deal.lossReason),
    companyId: seen("companyId", deal.companyId),
    // A CRM's deals all say one-time revenue: its sync knows no better.
    oneTime: seen("dealType", deal.dealType) === "one_time" || (deal.revenueType === "one_time" && !deal.crmProvider), renewal: seen("dealType", deal.dealType) === "renewal", contractLengthMonths: deal.contractLengthMonths ?? null,
    from: each((f) => seen<string | number>(f, closing.from[f])),
    may,
    // What the step set comes back, its stage too, and it is open again: by its stage, or for a deal that had none by its forecast category.
    mayUndo: (!closing.done?.amount || may.amount) && (may.stage || deal.stage === closing.from.stage) && (may.forecastCategory || (may.stage && closing.from.stage !== undefined)),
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
/** An app opened before the deal kept this itself still sends it. It is not read. */
const unread = v.optional(v.any());
type Finished = NonNullable<NonNullable<Doc<"deals">["closing"]>["done"]>;
/** What each finished one is told, and by which field. */
const FINISHED = { task: ["status", "completed"], meeting: ["outcome", "canceled"] } as const;
const SHOWN = ["closing", "closeDate", "amount", "lossReason"] as const;

type Written = Awaited<ReturnType<typeof writeAs>> | Awaited<ReturnType<typeof logAsCaller>>;
/** A write that landed. Any other ends the transaction, so the step is saved whole or not at all. */
function landed(out: Written, conflict: string) {
  if (out.status === "applied" || out.status === "unchanged") return out;
  throw new ConvexError(out.status === "conflict" ? conflict : out.status === "invalid" ? out.errors.map((e) => e.message).join("; ") : "Not saved");
}
const saveOf = (out: Written) => ("shard" in out && out.shard !== undefined && out.seq !== undefined ? [{ shard: out.shard, seq: out.seq }] : []);

/** Keep on the deal what the step did, beside what an earlier one did, and the values it gave the deal: what `undo` goes by. `before`: its closing fields as the step found them. */
async function keep(ctx: MutationCtx, dealId: Id<"deals">, before: ReturnType<typeof heldOf>, items: Finished["items"], tasks: Finished["tasks"]) {
  const deal = await ctx.db.get(dealId);
  if (!deal?.closing) return;
  const { to, done } = deal.closing;
  const changed = CLOSING_FIELDS.filter((f) => deal[f] !== before[f]);
  // A field someone else changed before the step stays told apart, whatever the step says of it. A deal closed before
  // `to` was kept has it from its step on.
  const left = to ? heldOf({ ...to, ...Object.fromEntries(changed.filter((f) => before[f] === to[f]).map((f) => [f, deal[f]])) }) : heldOf(deal);
  const again = new Set(items.map((i) => i.id));
  await ctx.db.patch(deal._id, { closing: {
    ...deal.closing, to: left,
    done: { amount: changed.includes("amount") || Boolean(done?.amount), items: [...(done?.items ?? []).filter((i) => !again.has(i.id)), ...items], tasks: [...(done?.tasks ?? []), ...tasks] },
  } });
}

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
    items: v.array(v.object({ object: v.union(v.literal("task"), v.literal("meeting")), id: v.id("canonEntities"), version: v.number(), was: unread })),
    next: v.optional(v.object({ subject: v.string(), dueDate: v.string() })),
    /** When a won deal's company comes up again (lib/renewals.ts). Reopening the deal takes it back. */
    comesUpOn: v.optional(v.string()),
  },
  handler: async (ctx, { key, ...args }): Promise<{ saves: Save[]; done: { amount: boolean; task: boolean } } | null> => {
    const user = await requireUser(ctx);
    return createOnce(ctx, { orgId: user.orgId, userId: user._id }, key, { op: "dealClosing.finish", ...args }, async () => {
      const now = await closedDeal(ctx, user, args.streamId);
      if (!now || SHOWN.some((f) => now[f] !== args.seen[f])) return null;
      // It writes on the deal what an undo by anyone goes by, so it takes someone who may edit the deal.
      const deal = await dealOfStream(ctx, user.orgId, args.streamId);
      if (!deal || !Object.values(now.may).some(Boolean)) throw new ConvexError("You can't edit this deal, so you can't finish closing it.");
      const before = heldOf(deal);
      const saves: Save[] = [], items: Finished["items"] = [], tasks: Finished["tasks"] = [];
      if (Object.keys(args.values).length) {
        const out = landed(await writeAs(ctx, { object: "deal", streamId: args.streamId, values: args.values, expectedVersion: now.version }, new Set()), "The deal has changed since.");
        saves.push(...saveOf(out));
      }
      for (const { object, id, version } of args.items) {
        const [field, finished] = FINISHED[object];
        const was = (await view(ctx, user.orgId, id, GET_FOLD_CAP, new Map()))?.values[field];
        const out = landed(await writeAs(ctx, { object, streamId: id, values: { [field]: finished }, expectedVersion: version }, new Set()), "A task or meeting here has changed since. Look at the list again, then save.");
        saves.push(...saveOf(out));
        if (out.status === "applied") items.push({ object, id, version: await streamVersion(ctx, user.orgId, id), was: typeof was === "string" ? was : null });
      }
      if (args.comesUpOn !== undefined) {
        if (!now.won) throw new ConvexError("Only a won deal's customer comes up again.");
        await ctx.db.patch(deal._id, { comesUpOn: calendarDay(args.comesUpOn), comesUpSaidAt: Date.now() });
      }
      if (args.next) {
        const added = await logAsCaller(ctx, user, { object: "task", values: { ...args.next, status: "not_started", ownerId: user._id }, targets: [{ object: "deal", id: args.streamId }] }, new Set());
        if (added.status !== "applied") throw new ConvexError(added.status === "invalid" ? added.errors.map((e) => e.message).join("; ") : "The follow-up was not saved");
        saves.push(...saveOf(added));
        tasks.push({ id: added.streamId as Id<"canonEntities">, version: added.version });
      }
      await keep(ctx, deal._id, before, items, tasks);
      return { saves, done: { amount: "amount" in args.values, task: Boolean(args.next) } };
    }, (out) => out !== null);
  },
});

/** What an undo leaves as it is: someone changed it since, or the caller's role can't change it. Nothing but that for one they can't see. */
type Left = { object: "task" | "meeting"; why: "changed" | "role"; id?: Id<"canonEntities">; name?: string };

/** Whether requireWritable lets the caller do it. It judges and writes nothing. */
const mayDo = (...args: Parameters<typeof requireWritable>) => requireWritable(...args).then(() => true, (cause: unknown) => {
  if (cause instanceof ConvexError) return false;
  throw cause;
});

/**
 * Put the deal back as it was before it closed, and what `finish` did with it, in one transaction. `closing` is the
 * version that closed it. Null, with nothing changed, once anyone changed what this puts back. A task or meeting that
 * was changed since, or that the caller's role can't change, stays as it is, in `left`. What their role can't write of
 * the deal comes back with the stage (lib/dealClosing.ts).
 */
export const undo = mutation({
  args: { streamId: v.id("canonEntities"), closing: nullable.number, done: unread },
  handler: async (ctx, { streamId, closing }): Promise<{ saves: Save[]; left: Left[]; version: number } | null> => {
    const user = await requireUser(ctx);
    const now = await closedDeal(ctx, user, streamId);
    const deal = now && await dealOfStream(ctx, user.orgId, streamId);
    if (!now || !deal?.closing || now.closing !== closing) return null;
    if (!now.mayUndo) throw new ConvexError("Your role can't put this deal back as it was.");
    const { from, to, done } = deal.closing;
    const fields = CLOSING_FIELDS.filter((f) => f !== "amount" || done?.amount);
    if (to ? fields.some((f) => deal[f] !== to[f]) : now.version !== closing) return null;
    const values = Object.fromEntries(fields.flatMap((f) => (now.may[f] ? [[f, from[f] ?? null]] : [])));
    const saves = saveOf(landed(await writeAs(ctx, { object: "deal", streamId, values, expectedVersion: now.version }, new Set()), "The deal has changed since."));
    if (now.won && deal.comesUpOn !== undefined) await ctx.db.patch(deal._id, { comesUpOn: undefined, comesUpSaidAt: undefined });

    const access = await accessFor(ctx, user);
    const left: Left[] = [];
    /** Take one back, unless it is archived already. */
    const back = async (object: Left["object"], id: Id<"canonEntities">, expectedVersion: number, was?: Record<string, string | null>) => {
      const record = await view(ctx, user.orgId, id, GET_FOLD_CAP, new Map());
      if (record?.lifecycle.status !== "active") return;
      const may = await mayDo(ctx, user, access, object, was ? "edit" : "delete", id, was);
      const out = !may ? null : was ? await writeAs(ctx, { object, streamId: id, values: was, expectedVersion }, new Set()) : await lifecycle(ctx, { object, streamId: id, expectedVersion }, "delete");
      if (out?.status === "applied" || out?.status === "unchanged") return void saves.push(...saveOf(out));
      const seen = await recordVisibleTo(ctx, access, user.orgId, id);
      // Whom a meeting is with can't be judged here (lib/meetingWords.ts): a role some records are hidden from is told of it without its title.
      const named = seen && fieldLevel(access, object, object === "task" ? "subject" : "title") !== "hidden" && !(object === "meeting" && mayWithholdWords(access));
      left.push({ object, why: may ? "changed" : "role", ...(seen ? { id } : {}), ...(named ? { name: record.title } : {}) });
    };
    for (const { object, id, version, was } of done?.items ?? []) await back(object, id, version, { [FINISHED[object][0]]: was });
    for (const { id, version } of done?.tasks ?? []) await back("task", id, version);
    return { saves, left, version: await streamVersion(ctx, user.orgId, streamId) };
  },
});
