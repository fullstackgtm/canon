import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, requireUser } from "./lib";
import { accessFor, requireWriteAccess } from "./permissions";
import { can } from "./lib/capabilities";
import { fieldLevel, may, refuseLockedWrite, withoutHidden, type Access } from "./lib/access";
import { GET_FOLD_CAP, saveDealLinesAsCaller, saveDealAsCaller, view } from "./objects";
import { LINE_EDIT_FIELDS, lineTotal, MAX_DEAL_LINES } from "./lib/objects/lineItems";
import { currentLines, parentDeal } from "./lib/objects/lineItemRecords";
import type { SaveCommand, SaveResult } from "./lib/objects/write";
import type { MutationCtx } from "./_generated/server";
import type { AutomationMark } from "./lib/automations";

type RuleScope = { access: Access; automation: AutomationMark };

const lineVersion = v.object({ id: v.id("canonEntities"), version: v.number() });
type LineVersion = { id: string; version: number };
/** A replacement or total read against lines that have changed since: nothing was written, and these are the lines now. */
export type LinesChanged = { status: "conflict"; message: string; current: LineVersion[] };
const versionsOf = (rows: Array<{ streamId: string; version: number }>): LineVersion[] => rows.map((r) => ({ id: r.streamId, version: r.version }));
function changed(rows: Array<{ streamId: string; version: number }>, expected: readonly LineVersion[], message = "The line items changed. Reload them before saving"): LinesChanged | null {
  const stamp = (list: readonly LineVersion[]) => JSON.stringify([...list].sort((a, b) => a.id.localeCompare(b.id)).map((r) => [r.id, r.version]));
  return stamp(versionsOf(rows)) === stamp(expected) ? null : { status: "conflict", message, current: versionsOf(rows) };
}
function editable(user: Doc<"users">, access: Access) {
  return can(user, "deals.write") && may(access, "deal", "edit") && may(access, "lineItem", "create") && may(access, "lineItem", "edit") && may(access, "lineItem", "delete")
    && LINE_EDIT_FIELDS.every((f) => fieldLevel(access, "lineItem", f) === "editable");
}

export const forDeal = query({
  args: { deal: v.id("canonEntities") },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const access = await accessFor(ctx, user);
    if (!(await parentDeal(ctx, user.orgId, access, args.deal))) return null;
    if (!may(access, "lineItem", "read")) return null;
    const rows = await currentLines(ctx, user.orgId, args.deal);
    const lines: Array<{ id: Id<"canonEntities">; version: number } & Record<string, unknown>> = rows.map((r) => ({ id: r.streamId, version: r.version, ...withoutHidden(access, "lineItem", r.values) }));
    const total = fieldLevel(access, "lineItem", "totalPrice") === "hidden" ? null : lineTotal(rows.map((r) => ({ totalPrice: Number(r.values.totalPrice) })));
    return { lines, total, editable: editable(user, access) };
  },
});

const inputLine = v.object({
  id: v.optional(v.id("canonEntities")), version: v.optional(v.number()),
  productId: v.id("canonEntities"), quantity: v.number(), unitPrice: v.union(v.number(), v.null()), totalPrice: v.number(),
});

export type InputLine = { id?: Id<"canonEntities">; version?: number; productId: Id<"canonEntities">; quantity: number; unitPrice: number | null; totalPrice: number };

/**
 * Replace a deal's lines, as the deal page's Products section saves them: the one writer of `replace` and the deal's
 * replaceLineItems method (objects.callScoped). A line the caller read at another version answers conflict.
 */
export async function replaceLines(ctx: MutationCtx, user: Doc<"users">, deal: Id<"canonEntities">, expected: readonly LineVersion[], lines: readonly InputLine[], scope?: RuleScope): Promise<LinesChanged | null> {
  const access = scope?.access ?? await requireWriteAccess(ctx, user);
  if (!(await parentDeal(ctx, user.orgId, access, deal))) throw new ConvexError("Deal not found");
  if (!editable(user, access)) throw new ConvexError("Your role cannot change this deal's line items");
  refuseLockedWrite(access, "lineItem", LINE_EDIT_FIELDS);
  if (lines.length > MAX_DEAL_LINES) throw new ConvexError(`Add at most ${MAX_DEAL_LINES} lines`);
  const current = await currentLines(ctx, user.orgId, deal);
  const stale = changed(current, expected);
  if (stale) return stale;
  const byId = new Map(current.map((r) => [r.streamId, r]));
  const kept = new Set<string>();
  const commands: SaveCommand[] = [];
  for (const [position, line] of lines.entries()) {
    // A line id the deal does not have is stale too, with or without a version (#1569).
    if (line.id && (kept.has(line.id) || !byId.has(line.id) || byId.get(line.id)!.version !== line.version)) return { status: "conflict", message: "Line item not found or changed", current: versionsOf(current) };
    if (line.id) kept.add(line.id);
    const values = { dealId: deal, productId: line.productId, quantity: line.quantity, unitPrice: line.unitPrice, totalPrice: line.totalPrice, position };
    commands.push(line.id ? { op: "update", streamId: line.id, values, expectedVersion: line.version } : { op: "create", values });
  }
  for (const row of current) if (!kept.has(row.streamId)) commands.push({ op: "delete", streamId: row.streamId, expectedVersion: row.version });
  const results = await saveDealLinesAsCaller(ctx, user, deal, commands, scope);
  if (results.some((r) => r.status !== "applied" && r.status !== "unchanged")) throw new ConvexError("Could not save the line items");
  return null;
}

export const replace = mutation({
  args: { deal: v.id("canonEntities"), expected: v.array(lineVersion), lines: v.array(inputLine) },
  handler: async (ctx, args) => {
    const stale = await replaceLines(ctx, await requireUser(ctx), args.deal, args.expected, args.lines);
    if (stale) throw new ConvexError(stale.message);
    return null;
  },
});

/**
 * Set a deal's amount to its lines' total: the one writer of `useAsAmount` and the deal's applyLineItemsAmount method.
 * Lines the caller read at another version answer conflict; a stale deal version answers the save's own conflict.
 */
export async function amountFromLines(ctx: MutationCtx, user: Doc<"users">, deal: Id<"canonEntities">, expectedVersion: number, expected: readonly LineVersion[], scope?: RuleScope): Promise<SaveResult | LinesChanged> {
  const access = scope?.access ?? await requireWriteAccess(ctx, user);
  if (!(await parentDeal(ctx, user.orgId, access, deal))) throw new ConvexError("Deal not found");
  if (!can(user, "deals.write") || !may(access, "deal", "edit") || !may(access, "lineItem", "read") || fieldLevel(access, "lineItem", "totalPrice") === "hidden") throw new ConvexError("Your role cannot use the line items total");
  refuseLockedWrite(access, "deal", ["amount"]);
  const rows = await currentLines(ctx, user.orgId, deal);
  const stale = changed(rows, expected);
  if (stale) return stale;
  if (!rows.length) throw new ConvexError("Add line items first");
  // saveDealAsCaller checks expectedVersion against the deal's hot row; a deal written before hot rows has none, so it
  // is checked here against the version objects.get reports for it (#1569).
  const hot = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", user.orgId).eq("streamId", deal)).unique();
  const version = hot ? null : (await view(ctx, user.orgId, deal, GET_FOLD_CAP, new Map()))?.version ?? 0;
  if (version !== null && version !== expectedVersion) return { status: "conflict", streamId: deal, version, expectedVersion };
  return saveDealAsCaller(ctx, user, deal, { amount: lineTotal(rows.map((r) => ({ totalPrice: Number(r.values.totalPrice) }))) }, expectedVersion, scope?.automation);
}

export const useAsAmount = mutation({
  args: { deal: v.id("canonEntities"), expectedVersion: v.number(), expected: v.array(lineVersion) },
  handler: async (ctx, args) => {
    const result = await amountFromLines(ctx, await requireUser(ctx), args.deal, args.expectedVersion, args.expected);
    if (result.status === "conflict" && "message" in result) throw new ConvexError(result.message);
    return result;
  },
});
