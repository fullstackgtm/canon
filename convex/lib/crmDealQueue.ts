/**
 * What waits to be written of a deal in HubSpot (docs/crm-deal-writeback.md): one row per deal in crmEntryWrites, with an
 * intent for each field a person changed. The compare and the request are crmDealWrites.ts.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { agentClientOf } from "../lib";
import type { DealSource } from "./canon/dealLedger";
import { groupOf, type FieldClaim } from "./canon/personHold";
import { newRef } from "./crmEntries";
import { DEAL_FIELDS, saidIn, type DealField, type DealIntent } from "./crmDeals";
import { grantStop, latestGrant } from "./crmEntryGrants";
import { step, waitMs } from "./crmEntryQueue";

type Deal = Doc<"deals">;
/** The first of several edits waits at most this many times the usual. */
const WAITS_MAX = 3;

export const dealValue = (deal: Deal, field: DealField) => deal[field] ?? null;
/** What a field says, an amount with its currency. */
export const stillSays = (deal: Deal, i: Pick<DealIntent, "field" | "value" | "currency">) =>
  dealValue(deal, i.field) === i.value && (i.field !== "amount" || (deal.currency ?? undefined) === i.currency);
export const intentOf = (deal: Deal, field: DealField) => ({ field, value: dealValue(deal, field), ...(field === "amount" && deal.currency ? { currency: deal.currency } : {}) });

export const dealRowOf = (ctx: Pick<QueryCtx, "db">, streamId: string) =>
  ctx.db.query("crmEntryWrites").withIndex("by_streamId", (q) => q.eq("streamId", streamId as Id<"canonEntities">)).unique();

/** Whether this write is a person's own act, there and then. The caller says so; an agent's client never is. */
export const isByHand = async (ctx: MutationCtx, source: DealSource) =>
  source.kind === "user" && source.byHand === true && !source.automation && !(await agentClientOf(ctx));

/**
 * In the transaction that changed a deal: put what a person changed by hand in line, and take out what anything else
 * changed. `claims`: what HubSpot was known to say differently before the write. `follows`: the groups an admin set to
 * always follow HubSpot, which takes them back at its next sync.
 */
export async function trackDeal(ctx: MutationCtx, before: Deal, streamId: string, source: DealSource, claims: readonly FieldClaim[], follows: ReadonlySet<string>): Promise<void> {
  if (before.crmProvider !== "hubspot" || !before.crmId) return;
  const after = await ctx.db.get(before._id);
  if (!after) return;
  const changed = DEAL_FIELDS.filter((f) => !stillSays(after, intentOf(before, f)));
  if (!changed.length) return;
  const row = await dealRowOf(ctx, streamId);
  const line = row?.deal;
  const waiting = line?.intents ?? [];
  const byHand = await isByHand(ctx, source);
  // Anything but a person's edit, using HubSpot's value included, takes back the whole edit the field came from: the date of a loss goes with the loss.
  const taken = byHand ? null : new Set(waiting.filter((i) => changed.includes(i.field)).map((i) => i.save));
  const rest = waiting.filter((i) => !changed.includes(i.field) && !taken?.has(i.save));
  const grant = byHand ? await latestGrant(ctx, before.orgId, "hubspot") : null;
  const on = grant?.kinds.includes("deal") && !(await grantStop(ctx, grant)) ? grant : null;
  if (!on) {
    if (row && line && rest.length !== waiting.length) await drop(ctx, row, rest);
    return;
  }
  const said = saidIn(before.rawData);
  const by = (source as { userId: string }).userId as Id<"users">;
  // Correcting a field in line is the edit it came from again, with all that goes with it.
  const joined = new Set(waiting.filter((i) => changed.includes(i.field)).map((i) => i.save));
  const save = Math.max(0, ...waiting.map((i) => i.save)) + 1;
  // Another currency alone is no new amount, but it corrects one the person has in line. An edit goes whole, so one of a field that follows HubSpot doesn't.
  const theirs = changed.filter((f) => dealValue(before, f) !== dealValue(after, f) || waiting.some((i) => i.field === f && i.value === dealValue(after, f)));
  const added = theirs.some((f) => follows.has(groupOf("deal", f))) ? [] : theirs.map((field): DealIntent => {
    // The first base stays: a colleague's change since is theirs to be asked about, not accepted by a correction here.
    const prior = waiting.find((i) => i.field === field);
    // The same amount in a corrected currency is no new edit: it stays under the approval it was made with.
    if (prior && prior.value === dealValue(after, field)) return { ...prior, currency: after.currency ?? undefined, save };
    const base = prior ? prior.base : claims.some((c) => c.provider === "hubspot" && c.field === groupOf("deal", field)) ? undefined : said?.[field];
    return { ...intentOf(after, field), by, grantId: on._id, save, ...(base !== undefined ? { base } : {}) };
  });
  const intents = [...rest.map((i) => (joined.has(i.save) ? { ...i, save } : i)), ...added];
  if (!added.length) {
    if (row && line && rest.length !== waiting.length) await drop(ctx, row, rest);
    return;
  }
  const now = Date.now();
  const since = row?.state === "waiting" && line && waiting.length ? line.since : now;
  const dueAt = Math.min(now + waitMs(), since + WAITS_MAX * waitMs());
  if (!row || !line) {
    const deal = { crmId: before.crmId, since, intents, sends: [] };
    const id = await ctx.db.insert("crmEntryWrites", { orgId: before.orgId, streamId: streamId as Id<"canonEntities">, kind: "deal", deal, ref: newRef(), by, grantId: on._id, state: "waiting", dueAt, tries: 0, tick: 0, createdAt: now });
    await ctx.scheduler.runAt(dueAt, internal.crmEntryWrites.advance, { id, tick: 0 });
    return;
  }
  const deal = { ...line, since, intents, asks: undefined, replaced: undefined };
  // One is on its way: what became of it is looked at first, then this goes.
  if (row.state === "sending") return void (await ctx.db.patch(row._id, { deal, by, dueAt }));
  await step(ctx, row, { deal, by, grantId: on._id, state: "waiting", reason: undefined, tries: 0, dueAt }, dueAt);
}

/** Some of what waited is no person's any more, or is what HubSpot says. */
async function drop(ctx: MutationCtx, row: Doc<"crmEntryWrites">, intents: DealIntent[]) {
  const deal = { ...row.deal!, intents };
  // Nothing left to send. What a request did is still looked at.
  if (!intents.length && row.state !== "sending" && !row.deal!.sent?.length) return step(ctx, row, { deal, state: "written", reason: undefined }, null);
  // A refusal may have been about what just left.
  if (row.state === "refused") { const at = Date.now() + waitMs(); return step(ctx, row, { deal, state: "waiting", reason: undefined, tries: 0, dueAt: at }, at); }
  await ctx.db.patch(row._id, { deal });
}
