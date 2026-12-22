/**
 * HubSpot deals that are copies of Salesforce opportunities. HubSpot's own Salesforce sync ties each opportunity
 * to a deal, so a workspace that connects both CRMs read each one twice. After a sync of either, the HubSpot copy of
 * a live Salesforce deal is archived (dealCopiesActions.ts); The Salesforce deal stays live.
 *
 * Only the id HubSpot stores for the opportunity ties the two: two deals with one name may be two deals. A copy someone
 * worked on in Canon stays, as archiving would hide that work.
 */
import { v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { normalizeSfId } from "../engine/src/sync/salesforceImport/mapping.ts";
import { saveDealLifecycle } from "./canon";
import { isPersonFact } from "./lib/canon/personHold";
import { holdWakes } from "./lib/heldWakes";
import { NOT_WRITTEN } from "./lib/syncUnchanged";

/** When HubSpot was connected, or null unless both CRMs are connected: only then can a deal be here twice. */
async function connectedAt(ctx: QueryCtx, orgId: Id<"organizations">): Promise<number | null> {
  const [hubspot, salesforce] = await Promise.all((["hubspot", "salesforce"] as const).map((provider) =>
    ctx.db.query("integrations").withIndex("by_orgId_provider", (q) => q.eq("orgId", orgId).eq("provider", provider)).first()));
  return hubspot?.isActive && salesforce?.isActive ? hubspot.connectedAt ?? null : null;
}

/** A page of the live HubSpot deals this connection synced and no sync archived as a copy before, by HubSpot id. */
export const candidates = internalQuery({
  args: { orgId: v.id("organizations"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { orgId, cursor }) => {
    const connected = await connectedAt(ctx, orgId);
    if (connected === null) return null;
    const page = await ctx.db.query("deals").withIndex("by_orgId_archivedAt", (q) => q.eq("orgId", orgId).eq("archivedAt", undefined)).paginate({ cursor, numItems: 200 });
    const deals = page.page.flatMap((d) =>
      d.crmProvider === "hubspot" && d.crmId && d.copyOf === undefined && (d.lastSyncAt ?? 0) >= connected ? [d.crmId] : []);
    return { connectedAt: connected, deals, cursor: page.isDone ? null : page.continueCursor };
  },
});

/** Links of one kind read per deal. A deal with more stays live, as not all of them could be checked. */
const LINKS_MAX = 100;
const ENTRIES_MAX = 20;

/** Whether a person or an agent, not a CRM sync, put someone on the deal or logged an activity on it. */
async function linkedInCanon(ctx: MutationCtx, orgId: Id<"organizations">, streamId: Id<"canonEntities">): Promise<boolean> {
  const [people, activities] = await Promise.all([
    ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", orgId).eq("association", "deal_contact").eq("fromId", streamId)).take(LINKS_MAX + 1),
    ctx.db.query("associations").withIndex("by_orgId_association_toId", (q) => q.eq("orgId", orgId).eq("association", "activity_target").eq("toId", streamId)).take(LINKS_MAX + 1),
  ]);
  if (people.length > LINKS_MAX || activities.length > LINKS_MAX) return true;
  for (const link of [...people, ...activities]) {
    // Written only when the link changes, so an entry or two. One too long to read whole counts as someone's.
    const entries = await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", link.streamId)).take(ENTRIES_MAX);
    if (entries.length === ENTRIES_MAX || entries.some((e) => e.actor.kind === "user" || e.actor.kind === "agent")) return true;
  }
  return false;
}

/** Whether anyone worked on the deal in Canon: a value or person they set, a play, a chat, a call, a commission and the like. */
async function workedOn(ctx: MutationCtx, deal: Doc<"deals">): Promise<boolean> {
  const byDeal = await Promise.all((["dealOverrides", "commissionLineItems", "callRecordings", "winLossRecords", "touchpoints", "dealContacts", "revenueContracts", "partnerDeals"] as const).map((table) =>
    ctx.db.query(table).withIndex("by_dealId", (q) => q.eq("dealId", deal._id)).first()));
  if (byDeal.some(Boolean)) return true;
  const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", deal.orgId).eq("projectionId", deal._id)).first();
  if (!entity) return false;
  const [play, chat, suggestion, line, row] = await Promise.all([
    ctx.db.query("dealPlays").withIndex("by_orgId_and_streamId", (q) => q.eq("orgId", deal.orgId).eq("streamId", entity._id)).first(),
    ctx.db.query("dealChats").withIndex("by_orgId_streamId", (q) => q.eq("orgId", deal.orgId).eq("streamId", entity._id)).first(),
    ctx.db.query("callSuggestions").withIndex("by_orgId_and_dealId_and_status", (q) => q.eq("orgId", deal.orgId).eq("dealId", entity._id)).first(),
    ctx.db.query("recordRows").withIndex("by_orgId_object_parentStreamId_lifecycleStatus", (q) => q.eq("orgId", deal.orgId).eq("object", "lineItem").eq("parentStreamId", entity._id)).first(),
    ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", deal.orgId).eq("streamId", entity._id)).first(),
  ]);
  return Boolean(play || chat || suggestion || line) || Object.values(row?.fields ?? {}).some((f) => f.candidates.some(isPersonFact)) || linkedInCanon(ctx, deal.orgId, entity._id);
}

/** Archive each named HubSpot deal whose Salesforce deal, by the id HubSpot just gave, is live here. */
export const archive = internalMutation({
  args: { orgId: v.id("organizations"), connectedAt: v.number(), deals: v.array(v.object({ crmId: v.string(), salesforceId: v.string() })) },
  handler: async (ctx, a) => {
    // After another portal is connected, what the last one said about these ids means nothing.
    if ((await connectedAt(ctx, a.orgId)) !== a.connectedAt) return 0;
    holdWakes(ctx);
    const byCrmId = (crmId: string) => ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => q.eq("orgId", a.orgId).eq("crmId", crmId)).first();
    let archived = 0;
    for (const { crmId, salesforceId } of a.deals) {
      const id = normalizeSfId(salesforceId);
      const deal = await byCrmId(crmId);
      if (!id || !deal || deal.crmProvider !== "hubspot" || deal.archivedAt !== undefined || deal.copyOf !== undefined) continue;
      const original = await byCrmId(id);
      if (!original || original.crmProvider !== "salesforce" || original.archivedAt !== undefined || original.lastSyncAt === NOT_WRITTEN) continue;
      if (await workedOn(ctx, deal)) continue;
      const result = await saveDealLifecycle(ctx, deal, "delete", { provider: "hubspot", crmId });
      if (result.status !== "applied" && result.status !== "unchanged") continue;
      await ctx.db.patch(deal._id, { copyOf: original._id });
      archived++;
    }
    return archived;
  },
});
