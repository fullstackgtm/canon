"use node";
/**
 * The requests behind the entries written to HubSpot or Salesforce (docs/crm-activity-writeback.md). What may be sent, and that it is
 * sent once, is decided in crmEntryWrites.ts. A read here may fail and be made again; the one create may not.
 */
import { ConvexError, v } from "convex/values";
import { action, internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import type { FunctionReturnType } from "convex/server";
import { accessTokenForOrg, fetchHubSpotAccountInfo } from "./hubspotActions";
import { crmProvider } from "./lib/crmHistory";
import { createInSalesforce, findInSalesforce, readSalesforce, salesforceMissing, salesforceSession } from "./lib/crmEntrySalesforceCalls";
import { answerOf, grantKind, HUBSPOT_BODY, HUBSPOT_ENTRY, HUBSPOT_TARGET, isEntryKind, refIn, type EntryTarget } from "./lib/crmEntries";
import { fixtureFetch } from "./lib/hubspotFixture";
import { twinFetch } from "./lib/twins";
import { clientFor } from "./records";
import { privateAppScopes } from "../engine/src/connectors/hubspotAuth.ts";
import { HUBSPOT_WRITE_SCOPES } from "../engine/src/connectors/hubspotScopes.ts";

const API = "https://api.hubapi.com";
const REQUEST_MS = 30_000;

type Asked = { status: number; body: Record<string, unknown> | null };
/** One request, never repeated here. Throws when there is no answer. */
export async function ask(token: string, path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<Asked> {
  const res = await (fixtureFetch(token) ?? twinFetch)(`${API}${path}`, {
    method, redirect: "manual", signal: AbortSignal.timeout(REQUEST_MS),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null };
}

export const portalOf = async (token: string) => {
  const id = (await fetchHubSpotAccountInfo(token))?.portalId;
  return id ? String(id) : null;
};

/** What the connection may do, as HubSpot says now: what is stored with it is what Canon asked for, not what it got. */
async function liveScopes(token: string): Promise<{ scopes: string[]; key: boolean } | null> {
  const own = await privateAppScopes(token, fixtureFetch(token) ?? twinFetch);
  if (own) return { scopes: own, key: true };
  const { status, body } = await ask(token, `/oauth/v1/access-tokens/${encodeURIComponent(token)}`).catch(() => ({ status: 0, body: null }));
  return status === 200 && Array.isArray(body?.scopes) ? { scopes: body.scopes.filter((s) => typeof s === "string"), key: false } : null;
}

/** Let the entries people log from now on be written to a CRM: only these kinds, and only while the admin who calls this stays one. */
export const save = action({
  // HubSpot when absent, as pages opened before Salesforce had a switch call it.
  args: { provider: v.optional(crmProvider), kinds: v.array(grantKind) },
  returns: v.null(),
  handler: async (ctx, { provider = "hubspot", kinds }): Promise<null> => {
    if (!kinds.length) throw new ConvexError("Pick what to write.");
    const { orgId } = await ctx.runQuery(internal.crmEntries.approver, { provider, kinds });
    if (provider === "salesforce") {
      const session = await salesforceSession(ctx, orgId);
      if (!session) throw new ConvexError("Salesforce didn’t say which organization this connection is for, so nothing was turned on. Try again in a minute.");
      const missing = await salesforceMissing(session, kinds.filter(isEntryKind));
      if (missing) throw new ConvexError(missing);
      await ctx.runMutation(internal.crmEntryWrites.approve, { provider, kinds, portal: session.portal, ...(session.connectedAt === undefined ? {} : { connectedAt: session.connectedAt }) });
      return null;
    }
    const { accessToken } = await accessTokenForOrg(ctx, orgId);
    const [portal, live] = await Promise.all([portalOf(accessToken), liveScopes(accessToken)]);
    if (!portal || !live) throw new ConvexError("HubSpot didn’t say what this connection may do, so nothing was turned on. Try again in a minute. If it goes on and you connected with a service key, HubSpot may not list what that key may do: sign in with HubSpot instead.");
    const missing = [...new Set(kinds.map((k) => (k === "deal" ? HUBSPOT_WRITE_SCOPES.deal : HUBSPOT_WRITE_SCOPES.entry)))].filter(({ scope }) => !live.scopes.includes(scope));
    if (missing.length) {
      throw new ConvexError(`This connection may not do that. HubSpot asks for ${missing.map(({ scope, lets }) => `${scope} to ${lets}`).join(" and for ")}. ${live.key
        ? `Add ${missing.length > 1 ? "them" : "it"} to the key in HubSpot, then connect again with that key.`
        : `Connect HubSpot again and allow ${missing.length > 1 ? "them" : "it"}.`}`);
    }
    await ctx.runMutation(internal.crmEntryWrites.approve, { provider, kinds, portal });
    return null;
  },
});

const NAMES: Record<EntryTarget, { properties: string; of: (p: Record<string, string | null | undefined>) => Array<string | null | undefined> }> = {
  account: { properties: "name,domain", of: (p) => [p.name, p.domain] },
  contact: { properties: "firstname,lastname,email", of: (p) => [p.email, [p.firstname, p.lastname].filter(Boolean).join(" ")] },
  deal: { properties: "dealname", of: (p) => [p.dealname] },
};

/** Write one waiting entry. Until it is claimed a failure leaves the row as it is, and `advance` comes back to it. */
export const send = internalAction({
  args: { id: v.id("crmEntryWrites") },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    const unbound = await ctx.runQuery(internal.crmEntryWrites.unbound, { id });
    if (!unbound) return null;
    const streams: Record<string, string> = {};
    for (const object of ["account", "contact"] as const) {
      const ids = unbound[object];
      if (!ids.length) continue;
      const { rows } = await clientFor(ctx).listRegister(unbound.orgId, object, { filter: [{ field: "id", op: "in", value: ids }], limit: ids.length });
      for (const row of rows) if (row.stream) streams[row.id] = row.stream;
    }
    const read = await ctx.runQuery(internal.crmEntryWrites.toRead, { id, streams });
    // Nothing to send now: the claim keeps why.
    if (!read) {
      await ctx.runMutation(internal.crmEntryWrites.claim, { id, portal: "", ownerId: null, streams, found: [] });
      return null;
    }
    if (read.provider === "salesforce") {
      const session = await salesforceSession(ctx, read.orgId);
      const seen = session && (session.portal === read.portal ? await readSalesforce(session, read) : { found: [], ownerId: null });
      if (!session || !seen) return null;
      const request = await ctx.runMutation(internal.crmEntryWrites.claim, { id, portal: session.portal, streams, ...(read.owner ? { owner: read.owner } : {}), ...seen });
      // The one request, with the token that was just asked which organization it is for.
      if (request) await ctx.runMutation(internal.crmEntryWrites.answered, { id, sentAt: request.sentAt, ...await createInSalesforce(session, request) });
      return null;
    }
    const { accessToken } = await accessTokenForOrg(ctx, read.orgId);
    const seen = await readHubspot(accessToken, read);
    const request = seen && await ctx.runMutation(internal.crmEntryWrites.claim, { id, streams, ...seen });
    if (!request) return null;
    // The one request. From here on this entry is never sent again unless HubSpot says it did not take it.
    const answer = await ask(accessToken, `/crm/v3/objects/${request.object}`, {
      properties: request.properties,
      associations: request.on.map((o) => ({ to: { id: o.id }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: o.typeId }] })),
    }).catch(() => null);
    const made = answer?.body?.id;
    await ctx.runMutation(internal.crmEntryWrites.answered, { id, sentAt: request.sentAt, answer: answerOf(answer?.status ?? null), ...(made ? { crmId: String(made) } : {}) });
    return null;
  },
});

type ToRead = NonNullable<FunctionReturnType<typeof internal.crmEntryWrites.toRead>>;
/** What HubSpot says now of an entry's records and its owner. Null when it didn't answer. */
async function readHubspot(accessToken: string, read: ToRead) {
  const portal = await portalOf(accessToken);
  if (!portal) return null;
  const found: Array<{ object: EntryTarget; id: string; now: string }> = [];
  if (portal === read.portal) {
    for (const t of read.targets) {
      const { status, body } = await ask(accessToken, `/crm/v3/objects/${HUBSPOT_TARGET[t.object]}/${encodeURIComponent(t.id)}?properties=${NAMES[t.object].properties}`);
      if (status === 404) continue;
      if (status !== 200 || !body?.id) return null;
      const names = NAMES[t.object].of((body.properties ?? {}) as Record<string, string | null>).map((n) => n?.trim().toLowerCase());
      // A record merged in HubSpot answers under the id it has now.
      if (!t.known || t.known.some((n) => names.includes(n))) found.push({ object: t.object, id: t.id, now: String(body.id) });
    }
  }
  const owner = read.owner?.id && found.length ? await ask(accessToken, `/crm/v3/owners/${encodeURIComponent(read.owner.id)}`).catch(() => null) : null;
  return { portal, found, ownerId: read.owner && String(owner?.body?.email ?? "").toLowerCase() === read.owner.email ? read.owner.id : null };
}

/** HubSpot's clock and Canon's may differ. */
const CLOCKS_MS = 5 * 60_000;
const PAGE = 200;
/** HubSpot's search ends at 10,000 results. */
const PAGES_MAX = 50;

/** Look in the CRM for an entry whose request got no clear answer. It only reads. Not finding it says nothing; `advance` counts the looks. */
export const look = internalAction({
  args: { id: v.id("crmEntryWrites") },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    const lost = await ctx.runQuery(internal.crmEntryWrites.toFind, { id });
    if (!lost) return null;
    if (lost.provider === "salesforce") {
      const session = await salesforceSession(ctx, lost.orgId);
      const crmId = session?.portal === lost.portal ? await findInSalesforce(session, lost) : null;
      if (crmId) await ctx.runMutation(internal.crmEntryWrites.answered, { id, sentAt: lost.sentAt, answer: "written", crmId });
      return null;
    }
    const { accessToken } = await accessTokenForOrg(ctx, lost.orgId);
    if (await portalOf(accessToken) !== lost.portal) return null;
    const text = HUBSPOT_BODY[lost.kind];
    for (let page = 0, after: string | undefined; page < PAGES_MAX; page++) {
      const { status, body } = await ask(accessToken, `/crm/v3/objects/${HUBSPOT_ENTRY[lost.kind]}/search`, {
        filterGroups: [{ filters: [{ propertyName: "hs_createdate", operator: "GTE", value: String(lost.sentAt - CLOCKS_MS) }] }],
        sorts: [{ propertyName: "hs_createdate", direction: "ASCENDING" }], properties: [text], limit: PAGE, ...(after ? { after } : {}),
      });
      if (status !== 200 || !body) return null;
      const hit = (body.results as Array<{ id: string; properties: Record<string, string | null> }> | undefined)?.find((r) => refIn(r.properties[text]) === lost.ref);
      if (hit) {
        await ctx.runMutation(internal.crmEntryWrites.answered, { id, sentAt: lost.sentAt, answer: "written", crmId: String(hit.id) });
        return null;
      }
      after = (body.paging as { next?: { after?: string } } | undefined)?.next?.after;
      if (!after) return null;
    }
    return null;
  },
});
