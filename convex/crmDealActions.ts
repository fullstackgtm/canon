"use node";
/**
 * The requests behind the deal changes written to HubSpot and Salesforce (docs/crm-deal-writeback.md). What may be sent is decided in
 * crmDealWrites.ts.
 */
import { v } from "convex/values";
import type { FunctionReturnType } from "convex/server";
import { internalAction, type ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { accessTokenForOrg, connectorForOrg } from "./hubspotActions";
import { ask, portalOf } from "./crmEntryActions";
import { connectorForOrg as salesforceConnectorForOrg, mirrorDeal as mirrorOpportunity } from "./salesforceActions";
import { DEAL_FIELDS, DEAL_PROPERTY, propertiesNamed } from "./lib/crmDeals";
import { answerOf } from "./lib/crmEntries";
import { dealPast, patchDeal, readDealRules, salesforceSession } from "./lib/crmEntrySalesforceCalls";
import { mirrorDeal } from "./lib/hubspotMirror";

/** More than anyone reads in one line. */
const ASKS_MAX = 3;
type Pipelines = Array<{ id: unknown; stages?: Array<{ id: unknown }> }>;

/** Whether HubSpot's record is the one just read. */
async function stillSo(token: string, crmId: string, raw: unknown): Promise<boolean> {
  const names = [...Object.values(DEAL_PROPERTY.hubspot), "hs_lastmodifieddate"];
  const now = await ask(token, `/crm/v3/objects/deals/${encodeURIComponent(crmId)}?properties=${names.join(",")}`);
  const [was, is] = [raw, now.body].map((x) => (x as { properties?: Record<string, unknown> } | null)?.properties);
  // A field read from another property was not read before.
  return now.status === 200 && was !== undefined && is !== undefined && names.every((n) => !(n in was) || (was[n] ?? "") === (is[n] ?? ""));
}

type ToRead = NonNullable<FunctionReturnType<typeof internal.crmDealWrites.toRead>>;
type Claim = Omit<typeof internal.crmDealWrites.claim._args, "id" | "tick">;
type Request = NonNullable<FunctionReturnType<typeof internal.crmDealWrites.claim>>;
type Answer = Omit<typeof internal.crmDealWrites.answered._args, "id" | "sentAt">;
/** What a CRM says of the deal just now with the way to write to it. "later" when it changed while it was read; null when it didn't answer. */
type Read = { claim: Claim; write: (request: Request) => Promise<Answer> } | "later" | null;
const NOTHING = { live: null, stages: null, past: {} };
const today = () => new Date().toISOString().split("T")[0];

async function hubspotDeal(ctx: ActionCtx, read: ToRead): Promise<Read> {
  const { accessToken } = await accessTokenForOrg(ctx, read.orgId);
  const write = (request: Request) => writeHubspot(accessToken, request);
  const portal = await portalOf(accessToken);
  if (!portal) return null;
  if (portal !== read.portal) return { claim: { portal, ...NOTHING }, write };
  const pipelines = await ask(accessToken, "/crm/v3/pipelines/deals");
  if (pipelines.status !== 200 || !Array.isArray(pipelines.body?.results)) return null;
  const stages = (pipelines.body.results as Pipelines).flatMap((p) => (p.stages ?? []).map((s) => ({ id: String(s.id), pipeline: String(p.id) })));
  const properties = DEAL_PROPERTY.hubspot;
  const found = await (await connectorForOrg(ctx, read.orgId)).readDeal(read.crmId, DEAL_FIELDS.map((f) => properties[f]));
  // That takes several requests. This one, just before the claim, says it is still so: from here to the request is all
  // the time a change over there can slip into. Otherwise this comes back.
  if (found && !(await stillSo(accessToken, read.crmId, found.deal.raw))) return "later";
  const live = found && { ...mirrorDeal<Id<"users">, Id<"crmAccounts">>(found.deal, {}, {}, today()), accountCrmId: found.deal.accountId };
  const past = Object.fromEntries(DEAL_FIELDS.map((f) => [properties[f], (found?.history[properties[f]] ?? []).map((h) => String(h.value ?? "")).slice(0, 10)]));
  return { claim: { portal, live, stages, past }, write };
}

async function writeHubspot(accessToken: string, request: Request): Promise<Answer> {
  const answer = await ask(accessToken, request.path, { properties: request.properties }, "PATCH").catch(() => null);
  const kind = answerOf(answer?.status ?? null);
  const named = kind === "refused" ? propertiesNamed(answer?.body) : [];
  const wants = named.filter((p) => !(p in request.properties)).slice(0, ASKS_MAX);
  const asks = await Promise.all(wants.map(async (name) => {
    const property = await ask(accessToken, `/crm/v3/properties/deals/${name}`).catch(() => null);
    return typeof property?.body?.label === "string" && property.body.label ? property.body.label.slice(0, 100) : name;
  }));
  return { asks, answer: asks.length ? "needs" : named.some((p) => p === "dealstage" || p === "pipeline") ? "no_stage" : kind };
}

async function salesforceDeal(ctx: ActionCtx, read: ToRead): Promise<Read> {
  const session = await salesforceSession(ctx, read.orgId);
  if (!session) return null;
  const { portal } = session;
  const write = (request: Request) => patchDeal(session, request);
  if (portal !== read.portal) return { claim: { portal, ...NOTHING }, write };
  const rules = await readDealRules(session, read.crmId, read.stage);
  if (rules === null || rules === "later") return rules;
  if (rules === "gone") return { claim: { portal, ...NOTHING }, write };
  const past = await dealPast(session, read.crmId);
  // Last, so that little time passes to the request, which Salesforce refuses if the record changed since.
  const found = await (await salesforceConnectorForOrg(ctx, read.orgId)).connector.readDeal(read.crmId);
  if (found && (found.raw as { SystemModstamp?: unknown }).SystemModstamp !== rules.stamp) return "later";
  const { stages, process, products } = rules;
  return { claim: { portal, live: found && mirrorOpportunity(found, {}, today()), stages, past, products, ...(process === undefined ? {} : { process }) }, write };
}

/** One pass over a waiting deal. Until it is claimed a failure leaves the row as it is, and `advance` comes back to it. */
export const send = internalAction({
  args: { id: v.id("crmEntryWrites"), tick: v.number() },
  returns: v.null(),
  handler: async (ctx, { id, tick }): Promise<null> => {
    const what = await ctx.runQuery(internal.crmDealWrites.toRead, { id, tick });
    // Nothing to send now: the claim keeps why.
    if (!what) {
      await ctx.runMutation(internal.crmDealWrites.claim, { id, tick, portal: "", ...NOTHING });
      return null;
    }
    const read: Read = await (what.provider === "hubspot" ? hubspotDeal : salesforceDeal)(ctx, what);
    if (!read) return null;
    if (read === "later") {
      await ctx.runMutation(internal.crmDealWrites.later, { id, tick });
      return null;
    }
    const request: Request | null = await ctx.runMutation(internal.crmDealWrites.claim, { id, tick, ...read.claim });
    if (request) await ctx.runMutation(internal.crmDealWrites.answered, { id, sentAt: request.sentAt, ...await read.write(request) });
    return null;
  },
});
