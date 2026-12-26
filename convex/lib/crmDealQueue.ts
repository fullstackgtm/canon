/**
 * What waits to be written of a deal in its CRM (docs/crm-deal-writeback.md): one row per deal in crmEntryWrites, with an
 * intent for each field a person changed. The compare and the request are crmDealWrites.ts.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { agentClientOf } from "../lib";
import type { DealSource } from "./canon/dealLedger";
import { groupOf, type FieldClaim } from "./canon/personHold";
import { newRef } from "./crmEntries";
import { crmConnection, type CrmProvider } from "./crmHistory";
import { DEAL_FIELDS, saidIn, type DealField, type DealIntent } from "./crmDeals";
import { grantStop, latestGrant } from "./crmEntryGrants";
import { crmOf, step, waitMs } from "./crmEntryQueue";

type Deal = Doc<"deals">;
/** The first of several edits waits at most this many times the usual. */
const WAITS_MAX = 3;

/** The CRM a deal came from, which gets its changes. */
export const dealCrm = (deal: Pick<Deal, "crmProvider">): CrmProvider | null => (deal.crmProvider === "hubspot" || deal.crmProvider === "salesforce" ? deal.crmProvider : null);
/**
 * What the CRM said of a deal, when that is this connection's word. A Salesforce sandbox has the ids and dates of the org
 * it was copied from, so there it counts only once Canon read the deal from what is connected now.
 */
export function saidNow(deal: Deal, crm: CrmProvider, connection: Pick<Doc<"integrations">, "connectedAt"> | null) {
  return crm === "salesforce" && (deal.lastSyncAt ?? 0) < (connection?.connectedAt ?? 0) ? null : saidIn(deal.rawData, crm);
}

export const dealValue = (deal: Deal, field: DealField) => deal[field] ?? null;
/** What a field says, an amount with its currency. */
export const stillSays = (deal: Deal, i: Pick<DealIntent, "field" | "value" | "currency">) =>
  dealValue(deal, i.field) === i.value && (i.field !== "amount" || (deal.currency ?? undefined) === i.currency);
export const intentOf = (deal: Deal, field: DealField) => ({ field, value: dealValue(deal, field), ...(field === "amount" && deal.currency ? { currency: deal.currency } : {}) });

export const dealRowOf = (ctx: Pick<QueryCtx, "db">, streamId: string) =>
  ctx.db.query("crmEntryWrites").withIndex("by_streamId", (q) => q.eq("streamId", streamId as Id<"canonEntities">)).unique();

/**
 * Whether what a row holds is about this record of this CRM, in the account approved now if one is. What waited for another
 * says nothing of this one, though a copy of an org has the same ids.
 */
export const isSame = async (ctx: Pick<QueryCtx, "db">, row: Doc<"crmEntryWrites">, crm: CrmProvider, crmId: string | undefined, grant: Pick<Doc<"crmEntryGrants">, "portal"> | null) =>
  crmOf(row) === crm && row.deal?.crmId === crmId && (!grant || (await ctx.db.get(row.grantId))?.portal === grant.portal);

/** Whether this write is a person's own act, there and then. The caller says so; an agent's client never is. */
export const isByHand = async (ctx: MutationCtx, source: DealSource) =>
  source.kind === "user" && source.byHand === true && !source.automation && !(await agentClientOf(ctx));

/**
 * In the transaction that changed a deal: put what a person changed by hand in line, and take out what anything else
 * changed. `claims`: what the CRM was known to say differently before the write. `follows`: the groups an admin set to
 * always follow it, which takes them back at its next sync.
 */
export async function trackDeal(ctx: MutationCtx, before: Deal, streamId: string, source: DealSource, claims: readonly FieldClaim[], follows: ReadonlySet<string>): Promise<void> {
  const crm = dealCrm(before);
  if (!crm || !before.crmId) return;
  const after = await ctx.db.get(before._id);
  if (!after) return;
  const changed = DEAL_FIELDS.filter((f) => !stillSays(after, intentOf(before, f)));
  if (!changed.length) return;
  const row = await dealRowOf(ctx, streamId);
  const byHand = await isByHand(ctx, source);
  const grant = byHand ? await latestGrant(ctx, before.orgId, crm) : null;
  const on = grant?.kinds.includes("deal") && !(await grantStop(ctx, grant)) ? grant : null;
  const same = row !== null && await isSame(ctx, row, crm, before.crmId, on);
  const line = row?.deal && !same ? { ...row.deal, crmId: before.crmId, intents: [], sent: undefined } : row?.deal;
  const waiting = line?.intents ?? [];
  // Anything but a person's edit, using the CRM's value included, takes back the whole edit the field came from: the date of a loss goes with the loss.
  const taken = byHand ? null : new Set(waiting.filter((i) => changed.includes(i.field)).map((i) => i.save));
  const rest = waiting.filter((i) => !changed.includes(i.field) && !taken?.has(i.save));
  if (!on) {
    if (row && line && rest.length !== waiting.length) await drop(ctx, row, rest);
    return;
  }
  const said = saidNow(before, crm, await crmConnection(ctx, before.orgId, crm));
  const by = (source as { userId: string }).userId as Id<"users">;
  // Correcting a field in line is the edit it came from again, with all that goes with it.
  const joined = new Set(waiting.filter((i) => changed.includes(i.field)).map((i) => i.save));
  // A close date a person still has in line goes with the outcome they mark now.
  if (crm === "salesforce" && changed.includes("stage") && after.isClosed) for (const i of waiting) if (i.field === "closeDate") joined.add(i.save);
  const save = Math.max(0, ...waiting.map((i) => i.save)) + 1;
  // Another currency alone is no new amount, but it corrects one the person has in line. An edit goes whole, so one of a field that follows the CRM doesn't.
  const theirs = changed.filter((f) => dealValue(before, f) !== dealValue(after, f) || waiting.some((i) => i.field === f && i.value === dealValue(after, f)));
  const added = theirs.some((f) => follows.has(groupOf("deal", f))) ? [] : theirs.map((field): DealIntent => {
    // The first base stays: a colleague's change since is theirs to be asked about, not accepted by a correction here.
    const prior = waiting.find((i) => i.field === field);
    // The same amount in a corrected currency is no new edit: it stays under the approval it was made with.
    if (prior && prior.value === dealValue(after, field)) return { ...prior, currency: after.currency ?? undefined, save };
    const base = prior ? prior.base : claims.some((c) => c.provider === crm && c.field === groupOf("deal", field)) ? undefined : said?.[field];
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
    const id = await ctx.db.insert("crmEntryWrites", { orgId: before.orgId, streamId: streamId as Id<"canonEntities">, kind: "deal", deal, provider: crm, ref: newRef(), by, grantId: on._id, state: "waiting", dueAt, tries: 0, tick: 0, createdAt: now });
    await ctx.scheduler.runAt(dueAt, internal.crmEntryWrites.advance, { id, tick: 0 });
    return;
  }
  const deal = { ...line, since, intents, asks: undefined, replaced: undefined };
  if (!same) return step(ctx, row, { deal, by, provider: crm, grantId: on._id, portal: undefined, state: "waiting", reason: undefined, said: undefined, tries: 0, dueAt }, dueAt);
  // One is on its way: what became of it is looked at first, then this goes.
  if (row.state === "sending") return void (await ctx.db.patch(row._id, { deal, by, dueAt }));
  await step(ctx, row, { deal, by, grantId: on._id, state: "waiting", reason: undefined, said: undefined, tries: 0, dueAt }, dueAt);
}

/** Some of what waited is no person's any more, or is what the CRM says. */
async function drop(ctx: MutationCtx, row: Doc<"crmEntryWrites">, intents: DealIntent[]) {
  const deal = { ...row.deal!, intents };
  // Nothing left to send. What a request did is still looked at.
  if (!intents.length && row.state !== "sending" && !row.deal!.sent?.length) return step(ctx, row, { deal, state: "written", reason: undefined, said: undefined }, null);
  // A refusal may have been about what just left.
  if (row.state === "refused") { const at = Date.now() + waitMs(); return step(ctx, row, { deal, state: "waiting", reason: undefined, said: undefined, tries: 0, dueAt: at }, at); }
  await ctx.db.patch(row._id, { deal });
}
