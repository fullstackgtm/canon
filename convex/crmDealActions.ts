"use node";
/**
 * The requests behind the deal changes written to HubSpot (docs/crm-deal-writeback.md). What may be sent is decided in
 * crmDealWrites.ts.
 */
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { accessTokenForOrg, connectorForOrg } from "./hubspotActions";
import { ask, portalOf } from "./crmEntryActions";
import { DEAL_FIELDS, DEAL_PROPERTY, propertiesNamed } from "./lib/crmDeals";
import { answerOf } from "./lib/crmEntries";
import { mirrorDeal } from "./lib/hubspotMirror";

/** More than anyone reads in one line. */
const ASKS_MAX = 3;
type Pipelines = Array<{ id: unknown; stages?: Array<{ id: unknown }> }>;

/** Whether HubSpot's record is the one just read. */
async function stillSo(token: string, crmId: string, raw: unknown): Promise<boolean> {
  const names = [...Object.values(DEAL_PROPERTY), "hs_lastmodifieddate"];
  const now = await ask(token, `/crm/v3/objects/deals/${encodeURIComponent(crmId)}?properties=${names.join(",")}`);
  const [was, is] = [raw, now.body].map((x) => (x as { properties?: Record<string, unknown> } | null)?.properties);
  // A field read from another property was not read before.
  return now.status === 200 && was !== undefined && is !== undefined && names.every((n) => !(n in was) || (was[n] ?? "") === (is[n] ?? ""));
}

/** One pass over a waiting deal. Until it is claimed a failure leaves the row as it is, and `advance` comes back to it. */
export const send = internalAction({
  args: { id: v.id("crmEntryWrites"), tick: v.number() },
  returns: v.null(),
  handler: async (ctx, { id, tick }): Promise<null> => {
    const read = await ctx.runQuery(internal.crmDealWrites.toRead, { id, tick });
    // Nothing to send now: the claim keeps why.
    if (!read) {
      await ctx.runMutation(internal.crmDealWrites.claim, { id, tick, portal: "", live: null, stages: [], past: {} });
      return null;
    }
    const { accessToken } = await accessTokenForOrg(ctx, read.orgId);
    const portal = await portalOf(accessToken);
    if (!portal) return null;
    if (portal !== read.portal) {
      await ctx.runMutation(internal.crmDealWrites.claim, { id, tick, portal, live: null, stages: [], past: {} });
      return null;
    }
    const pipelines = await ask(accessToken, "/crm/v3/pipelines/deals");
    if (pipelines.status !== 200 || !Array.isArray(pipelines.body?.results)) return null;
    const stages = (pipelines.body.results as Pipelines).flatMap((p) => (p.stages ?? []).map((s) => ({ id: String(s.id), pipeline: String(p.id) })));
    const found = await (await connectorForOrg(ctx, read.orgId)).readDeal(read.crmId, DEAL_FIELDS.map((f) => DEAL_PROPERTY[f]));
    // That takes several requests. This one, just before the claim, says it is still so: from here to the request is all
    // the time a change over there can slip into. Otherwise this comes back.
    if (found && !(await stillSo(accessToken, read.crmId, found.deal.raw))) {
      await ctx.runMutation(internal.crmDealWrites.later, { id, tick });
      return null;
    }
    const live = found && { ...mirrorDeal<Id<"users">, Id<"crmAccounts">>(found.deal, {}, {}, new Date().toISOString().split("T")[0]), accountCrmId: found.deal.accountId };
    const past = Object.fromEntries(DEAL_FIELDS.map((f) => [f, (found?.history[DEAL_PROPERTY[f]] ?? []).map((h) => String(h.value ?? "")).slice(0, 10)]));

    const request = await ctx.runMutation(internal.crmDealWrites.claim, { id, tick, portal, live, stages, past });
    if (!request) return null;
    const answer = await ask(accessToken, request.path, { properties: request.properties }, "PATCH").catch(() => null);
    const kind = answerOf(answer?.status ?? null);
    const named = kind === "refused" ? propertiesNamed(answer?.body) : [];
    const wants = named.filter((p) => !(p in request.properties)).slice(0, ASKS_MAX);
    const asks = await Promise.all(wants.map(async (name) => {
      const property = await ask(accessToken, `/crm/v3/properties/deals/${name}`).catch(() => null);
      return typeof property?.body?.label === "string" && property.body.label ? property.body.label.slice(0, 100) : name;
    }));
    await ctx.runMutation(internal.crmDealWrites.answered, {
      id, sentAt: request.sentAt, asks,
      answer: asks.length ? "needs" : named.some((p) => p === "dealstage" || p === "pipeline") ? "no_stage" : kind,
    });
    return null;
  },
});
