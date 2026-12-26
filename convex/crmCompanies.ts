/**
 * Which company in Canon a CRM sync's people and deals are at (HubSpot and Salesforce alike). The CRM names its own
 * account; Canon's company is the register row of that account's ledger stream, which the record service makes a moment
 * after the account is written.
 */
import { v, type Infer } from "convex/values";
import { internalAction, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { saveDealValues } from "./canon";
import { asState, readStore } from "./objects";
import { clientFor, waitForProjector } from "./records";
import { writeInBatches } from "./lib/batchWrites";
import { providerModifiedAt } from "./lib/canon/ledger";
import { isPersonFact, winningFact } from "./lib/canon/personHold";
import { chunk } from "./lib/collections";
import { crmContactLinks, crmStreams, linkCrmContacts, linkCrmContactsById, type CrmAccount, type CrmContact } from "./lib/crmLinks";
import { bulkWaker, holdWakes } from "./lib/heldWakes";
import type { RecordClient } from "./lib/recordClient";
import { materialize, WRITE_FOLD_CAP } from "./lib/objects/write";
import { NOT_WRITTEN } from "./lib/syncUnchanged";

const crmProvider = v.union(v.literal("hubspot"), v.literal("salesforce"));
type Provider = Infer<typeof crmProvider>;
type Org = { orgId: Id<"organizations">; provider: Provider };

/** Records whose streams one query reads. */
const REFS_PER_QUERY = 200;
/** Deals one transaction links: each is a ledger write. */
const DEALS_PER_WRITE = 25;
/** How long one run starts new pages before it hands its place to the next. A page then has as long again, still inside the action limit. */
const RUN_MS = 4 * 60 * 1000;
/** When it tries again after the record service failed or had not made every company yet: a workspace that syncs by hand has no next sync to wait for. */
const RETRY_MS = [30_000, 5 * 60_000, 30 * 60_000];

/**
 * Reads the register ids of CRM companies or people by CRM id, waiting for the record service once when it has not made
 * them all yet. A record the register has no row for is `id: null`; one Canon has no stream for is left out.
 */
export function crmRegister(ctx: ActionCtx, client: RecordClient, { orgId, provider }: Org, signal: AbortSignal) {
  let projection: Promise<void> | undefined;
  return async (object: "contact" | "account" | "lead", crmIds: readonly string[]): Promise<Map<string, { id: string | null; stream: Id<"canonEntities"> }>> => {
    const streams = new Map<string, Id<"canonEntities">>();
    for (const batch of chunk([...new Set(crmIds)], REFS_PER_QUERY)) {
      const refs = await ctx.runQuery(internal.canon.crmPartyRefs, { orgId, provider, object, crmIds: batch });
      for (const ref of refs) if (ref.streamId) streams.set(ref.crmId, ref.streamId);
    }
    const wanted = [...new Set(streams.values())];
    const register = object === "lead" ? "contact" : object;
    let rows = await client.registerIds(orgId, register, wanted, signal);
    if (rows.size < wanted.length) {
      await (projection ??= waitForProjector(ctx, client, orgId, signal));
      rows = await client.registerIds(orgId, register, wanted, signal);
    }
    return new Map([...streams].map(([crmId, stream]) => [crmId, { id: rows.get(stream) ?? null, stream }]));
  };
}

/** Whether a company or person is live in Canon: not merged into another, archived or deleted. */
export async function activeParty(ctx: QueryCtx, orgId: Id<"organizations">, stream: Id<"canonEntities">, object: "account" | "contact"): Promise<boolean> {
  const entity = await ctx.db.get(stream);
  if (!entity || entity.orgId !== orgId || entity.entityType !== object || entity.mergedInto) return false;
  const record = await materialize(readStore(ctx), stream, WRITE_FOLD_CAP);
  return Boolean(record?.complete && record.state.lifecycle.status === "active");
}

/**
 * The register puts each of a sync's people at the company their CRM names (lib/crmLinks.ts). Never fails the sync: the
 * people it could not link yet are tried again (RETRY_MS), since the next sync reads only what changed.
 */
export async function linkPeople(ctx: ActionCtx, org: Org, run: string, readAccounts: () => Promise<readonly CrmAccount[]>, contacts: readonly CrmContact[], tried = 0): Promise<void> {
  const { orgId, provider } = org;
  let missed: string[] = [];
  try {
    const accounts = await readAccounts();
    const client = clientFor(ctx);
    const streams = await crmStreams(contacts, (crmIds) => ctx.runQuery(internal.canon.crmContactStreams, { orgId, provider, crmIds }));
    const links = crmContactLinks(accounts, contacts, streams);
    await linkCrmContacts(client, orgId, provider, run, links);
    if (!links.byId.length) return;
    const idsOf = crmRegister(ctx, client, org, AbortSignal.timeout(30_000));
    const companies = await idsOf("account", links.byId.map((l) => l.accountCrmId));
    const people = await idsOf("contact", links.byId.map((l) => l.crmId));
    missed = links.byId.filter((l) => companies.get(l.accountCrmId)?.id === null || people.get(l.crmId)?.id === null).map((l) => l.crmId);
    await linkCrmContactsById(client, orgId, provider, run, links.byId.flatMap((l) => {
      const accountId = companies.get(l.accountCrmId)?.id;
      return accountId && people.get(l.crmId)?.id ? [{ accountId, stream: l.stream, fullName: l.fullName, ...(l.email ? { email: l.email } : {}) }] : [];
    }));
  } catch (cause) {
    console.warn(`${provider} sync: linking people to companies in the register failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    missed = contacts.filter((c) => c.accountCrmId).map((c) => c.crmId);
  }
  if (missed.length && tried < RETRY_MS.length) await ctx.scheduler.runAfter(RETRY_MS[tried], internal.crmCompanies.linkPeopleAgain, { orgId, provider, run, crmIds: missed, tried: tried + 1 });
}

/** People as the last sync left them, with the CRM account each is at. */
export const syncedPeople = internalQuery({
  args: { orgId: v.id("organizations"), provider: crmProvider, crmIds: v.array(v.string()) },
  handler: async (ctx, { orgId, provider, crmIds }) => (await Promise.all(crmIds.map(async (crmId) => {
    const person = await ctx.db.query("crmContacts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId).eq("crmId", crmId)).first();
    const account = person?.provider === provider && person.accountId ? await ctx.db.get(person.accountId) : null;
    return person && account ? [{
      contact: { crmId, email: person.email, firstName: person.firstName, lastName: person.lastName, accountCrmId: account.crmId },
      account: { crmId: account.crmId, domain: account.domain, name: account.name },
    }] : [];
  }))).flat(),
});

/** linkPeople for the people a sync could not link, read again: the CRM may have moved them since. */
export const linkPeopleAgain = internalAction({
  args: { orgId: v.id("organizations"), provider: crmProvider, run: v.string(), crmIds: v.array(v.string()), tried: v.number() },
  handler: async (ctx, { orgId, provider, run, crmIds, tried }): Promise<null> => {
    const people: Array<{ contact: CrmContact; account: CrmAccount }> = [];
    for (const batch of chunk(crmIds, REFS_PER_QUERY)) people.push(...await ctx.runQuery(internal.crmCompanies.syncedPeople, { orgId, provider, crmIds: batch }));
    await linkPeople(ctx, { orgId, provider }, run, async () => people.map((p) => p.account), people.map((p) => p.contact), tried);
    return null;
  },
});

/** A deal whose company comes from its CRM account and is not set yet. */
const awaitsCompany = (d: Doc<"deals">): d is Doc<"deals"> & { crmId: string; crmProvider: Provider; accountId: Id<"crmAccounts"> } =>
  !d.companyId && d.accountId !== undefined && Boolean(d.crmId) && (d.crmProvider === "hubspot" || d.crmProvider === "salesforce")
  && d.archivedAt === undefined && d.lastSyncAt !== NOT_WRITTEN;

/** A page of the org's live deals from `provider` with a CRM account and no company in Canon. */
export const dealsAwaitingCompany = internalQuery({
  args: { orgId: v.id("organizations"), provider: crmProvider, cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { orgId, provider, cursor }) => {
    const page = await ctx.db.query("deals").withIndex("by_orgId_archivedAt", (q) => q.eq("orgId", orgId).eq("archivedAt", undefined)).paginate({ cursor, numItems: 200 });
    const deals = await Promise.all(page.page.filter(awaitsCompany).filter((d) => d.crmProvider === provider).map(async (d) => {
      const account = await ctx.db.get(d.accountId);
      return account && account.orgId === orgId ? [{ dealId: d._id, accountId: account._id, accountCrmId: account.crmId }] : [];
    }));
    return { deals: deals.flat(), cursor: page.isDone ? null : page.continueCursor };
  },
});

/**
 * Set these deals' companies, as their CRM says. A person's choice stays (lib/canon/personHold.ts), and a company that
 * was archived gets no deals. Returns whether a company was merged away since it was read, so its deals still wait.
 */
export const setDealCompanies = internalMutation({
  args: { orgId: v.id("organizations"), deals: v.array(v.object({ dealId: v.id("deals"), accountId: v.id("crmAccounts"), companyId: v.string(), stream: v.id("canonEntities") })) },
  handler: async (ctx, { orgId, deals }): Promise<boolean> => {
    holdWakes(ctx);
    const active = new Map<string, boolean>();
    let merged = false;
    for (const { dealId, accountId, companyId, stream } of deals) {
      const deal = await ctx.db.get(dealId);
      // The CRM may have moved it to another account since it was read.
      if (!deal || deal.orgId !== orgId || !awaitsCompany(deal) || deal.accountId !== accountId) continue;
      if (!active.has(stream)) {
        active.set(stream, await activeParty(ctx, orgId, stream, "account"));
        if ((await ctx.db.get(stream))?.mergedInto) merged = true;
      }
      if (!active.get(stream)) continue;
      await saveDealValues(ctx, deal, { kind: deal.crmProvider, crmId: deal.crmId }, { companyId }, { deferMirror: true, asOf: providerModifiedAt(deal.rawData) });
    }
    return merged;
  },
});

/** After a CRM sync: link its deals to the companies their CRM accounts are in Canon. What can't be linked yet is tried again (RETRY_MS), then at the next sync. */
export const linkDeals = internalAction({
  args: { orgId: v.id("organizations"), provider: crmProvider, cursor: v.optional(v.string()), tried: v.optional(v.number()), missed: v.optional(v.boolean()) },
  handler: async (ctx, { orgId, provider, cursor, tried = 0, missed: missedBefore = false }): Promise<null> => {
    const until = Date.now() + RUN_MS;
    const wakes = bulkWaker(ctx, orgId);
    const idsOf = crmRegister(ctx, clientFor(ctx), { orgId, provider }, AbortSignal.timeout(2 * RUN_MS));
    let at: string | null = cursor ?? null;
    let missed = missedBefore;
    try {
      do {
        const page: { deals: Array<{ dealId: Id<"deals">; accountId: Id<"crmAccounts">; accountCrmId: string }>; cursor: string | null } =
          await ctx.runQuery(internal.crmCompanies.dealsAwaitingCompany, { orgId, provider, cursor: at });
        const companies = page.deals.length ? await idsOf("account", page.deals.map((d) => d.accountCrmId)) : new Map<string, { id: string | null; stream: Id<"canonEntities"> }>();
        const found = page.deals.flatMap(({ dealId, accountId, accountCrmId }) => {
          const company = companies.get(accountCrmId);
          // Not in the register yet. An account Canon has no record of is for the next sync.
          if (company?.id === null) missed = true;
          return company?.id ? [{ dealId, accountId, companyId: company.id, stream: company.stream }] : [];
        });
        await writeInBatches(found, {
          size: DEALS_PER_WRITE,
          submit: async (deals) => { if (await wakes.write(() => ctx.runMutation(internal.crmCompanies.setDealCompanies, { orgId, deals }))) missed = true; },
        });
        at = page.cursor;
      } while (at && Date.now() < until);
    } catch (cause) {
      console.warn(`${provider} sync: linking deals to their companies stopped: ${cause instanceof Error ? cause.message : String(cause)}`);
      missed = true;
      at = null;
    } finally {
      await wakes.finish();
    }
    if (at) await ctx.scheduler.runAfter(0, internal.crmCompanies.linkDeals, { orgId, provider, cursor: at, tried, missed });
    // From the start: the deals linked so far are no longer waiting.
    else if (missed && tried < RETRY_MS.length) await ctx.scheduler.runAfter(RETRY_MS[tried], internal.crmCompanies.linkDeals, { orgId, provider, tried: tried + 1 });
    // Its deals are at their companies, as far as they can be: which of them the workspace had already can be told now.
    if (!at) await ctx.scheduler.runAfter(0, internal.dealTwins.count, { orgId });
    return null;
  },
});

/** For a deal its CRM moved to another account: take the old account's company off it, so linkDeals sets the new one. A company a person chose stays. */
export async function clearCrmCompany(ctx: MutationCtx, { _id, orgId }: Doc<"deals">, source: { kind: Provider; crmId: string }): Promise<void> {
  const deal = await ctx.db.get(_id);
  if (!deal?.companyId) return;
  const stream = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId).eq("projectionId", _id)).first();
  const record = stream && await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", stream._id)).first();
  const set = record && winningFact(asState(record).fields.companyId?.candidates ?? []);
  if (set && !isPersonFact(set)) await saveDealValues(ctx, deal, source, { companyId: null }, { deferMirror: true, asOf: providerModifiedAt(deal.rawData) });
}
