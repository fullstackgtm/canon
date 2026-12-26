import { action, internalMutation, internalQuery, query, mutation, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { can, refusal } from "./lib/capabilities";
import { internal } from "./_generated/api";
import { callerClient, requireCaller, type ActionCaller } from "./records";
import { ConvexError, v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, requireUser, userRowBelongsToOrg, userBelongsToOrg } from "./lib";
import { accessFor, dealForCaller, dealVisible, requireWriteAccess, unrestrictedUser, visibleDeals } from "./permissions";
import { admitRegisterIds, referenceErrors } from "./lib/recordReferences";
import { CRM_COMPANIES_PER_CALL, CRM_IDS_PER_CALL, CRM_ROWS_PER_COMPANY, type CrmContinuation } from "./lib/outbound/related";
import { hiddenFields, isRestricted, may, ownerScope, refuseHiddenUse, refuseLockedWrite, scopeFor, type Access } from "./lib/access";

/** Refuse an edit of a deal the caller's role may not edit or see, or of a field they may not change (CP14); a hidden deal reads as missing. */
export function requireDealEdit(access: Access, deal: Doc<"deals">, fields: string[]) {
  if (!may(access, "deal", "edit")) throw new ConvexError("Your role cannot edit deal records");
  if (!dealVisible(access, deal)) throw new ConvexError("Deal not found");
  refuseLockedWrite(access, "deal", fields);
}
import { listFilter } from "../modules/kernel/reportValidators";
import { asListError } from "./objects";
import { DEAL_GRAINS, DEAL_SPLITS, readDealOverview, type DealOverview, type DealOverviewInput } from "./lib/dealOverview";
import { dealSearchFilter } from "./lib/dealSearch";
import type { ListResponse } from "./lib/objects/listSpec";
import { listSort } from "./lib/objects/validators";
import type { RecordClient } from "./lib/recordClient";
import { orgPlayRows } from "./lib/orgPlays";
import { modelSettings } from "./lib/recipes";
import { readDealDef, saveDeal, saveDealValues, type DealSource } from "./canon";
import { allowedValues, coerce, resolveObjectDef, STANDARD_OBJECTS } from "./lib/objects/registry";
import { dealCreateArgs } from "./lib/objects/createArgs";
import { orgPipelines } from "./pipelines";
import { currentPeriod } from "./targets";
import { moneyIn, planDealCreate, withStageOutcome } from "./lib/pipelines";
import { syncedPipeline, workspaceCurrency } from "./lib/workspaceCurrency";
import { currencyCode } from "../modules/kernel/text";
import { closeDeal, heldOf, type Closing } from "./lib/dealClosing";
import { localTime, zoneOf } from "./lib/timeZone";
import type { AutomationMark } from "./lib/automations";
import type { DealValues } from "./lib/canon/dealLedger";
import type { FactValue } from "./lib/canon/policy";
import { companyDeals, companyLinkOf, readableCrmAccount } from "./lib/dealCompany";
import { ID, normalizeDomain } from "./lib/canon/identity";
import { createOnce } from "./lib/idempotency";
import { holdWakes } from "./lib/heldWakes";

const COMPANY_DEALS_MAX = 100;
const CRM_PROVIDERS = ["hubspot", "salesforce"] as const;

/**
 * The CRM accounts of a register company: those of the ledger stream that
 * holds its record id or its domain (a CRM sync identifies an account by its
 * domain too), or of the stream the register row is linked to.
 */
async function crmAccountsOfCompany(ctx: QueryCtx, orgId: Id<"organizations">, a: { companyId: string; domain?: string; stream?: string }, reserve: (rows: number) => void = () => {}): Promise<Id<"crmAccounts">[]> {
  const byId = (provider: string, externalId: string) => { reserve(1); return ctx.db.query("canonExternalIds")
    .withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", provider).eq("externalId", externalId))
    .first(); };
  const found = await Promise.all([byId(ID.recordAccount, a.companyId), a.domain ? byId(ID.domain, normalizeDomain(a.domain)) : null]);
  const streamId = a.stream ? ctx.db.normalizeId("canonEntities", a.stream) : null;
  const entityIds = new Set([...found.flatMap((x) => (x ? [x.entityId] : [])), ...(streamId ? [streamId] : [])]);
  // The companies merged into this one (CP15a): their CRM accounts' deals are this company's now.
  for (const entityId of [...entityIds]) {
    reserve(50);
    const merges = await ctx.db.query("recordMerges").withIndex("by_orgId_and_survivorStream", (q) => q.eq("orgId", orgId).eq("survivorStream", entityId)).take(50);
    for (const m of merges) if (!m.undoneAt) for (const l of m.losers) entityIds.add(l.stream);
  }
  const out = new Set<Id<"crmAccounts">>();
  for (const entityId of entityIds) {
    reserve(1);
    const entity = await ctx.db.get(entityId);
    if (!entity || entity.orgId !== orgId || entity.entityType !== "account") continue;
    const own = entity.projectionTable === "crmAccounts" ? ctx.db.normalizeId("crmAccounts", entity.projectionId) : null;
    if (own) out.add(own);
    reserve(20);
    for (const ext of await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", entityId)).take(20)) {
      const provider = CRM_PROVIDERS.find((p) => ext.provider === ID.crmAccount(p));
      if (!provider) continue;
      reserve(1);
      const row = await ctx.db.query("crmAccounts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId).eq("crmId", ext.externalId)).first();
      if (row && row.provider === provider) out.add(row._id);
    }
  }
  return [...out];
}

/** CRM-only deals as the generic list names them: canonical stream ids, inside this caller's access. */
export const crmDealIdsOfCompanies = internalQuery({
  args: { orgId: v.id("organizations"), access: v.union(v.any(), v.null()), companies: v.array(v.object({ id: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()) })),
    continuation: v.optional(v.object({ company: v.object({ id: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()) }), accountId: v.string(), cursor: v.union(v.string(), v.null()), scanned: v.number() })) },
  handler: async (ctx, args): Promise<{ ids: Record<string, string[]>; over: boolean; continuation?: CrmContinuation }> => {
    const ids: Record<string, string[]> = {};
    if (args.companies.length > CRM_COMPANIES_PER_CALL) return { ids, over: true };
    const resume = args.continuation;
    const company = args.companies[0];
    if (resume && (args.companies.length !== 1 || !company || resume.company.id !== company.id || resume.company.domain !== company.domain || resume.company.stream !== company.stream || !Number.isInteger(resume.scanned) || resume.scanned < 0 || resume.scanned > CRM_ROWS_PER_COMPANY)) return { ids: {}, over: true };
    const access = args.access as Access | null;
    if (access) refuseHiddenUse(access, "deal", ["companyId"]);
    let scanned = 0;
    let mappingReads = 0;
    let mappingQueries = 0;
    const limit = {};
    const reserve = (rows: number) => { mappingReads += rows; mappingQueries++; if (mappingReads > 5000 || mappingQueries > 1800) throw limit; };
    try {
      for (const company of args.companies) {
        const found = new Set<string>();
        const accounts = await crmAccountsOfCompany(ctx, args.orgId, { companyId: company.id, domain: company.domain, stream: company.stream }, reserve);
        const admitted: Id<"crmAccounts">[] = [];
        for (const id of accounts) {
          reserve(1);
          const account = await ctx.db.get(id);
          if (account && account.orgId === args.orgId && readableCrmAccount(access, account)) admitted.push(id);
        }
        if (resume && !admitted.some((id) => id === resume.accountId)) return { ids: {}, over: true };
        let paginated = false;
        for (const id of admitted.slice(resume ? admitted.findIndex((id) => id === resume.accountId) : 0)) {
          const query = ctx.db.query("deals").withIndex("by_accountId", (q) => q.eq("accountId", id));
          // At most one pagination per invocation; later full accounts restart next call.
          const page = args.companies.length === 1 && !paginated ? await query.paginate({ numItems: Math.min(CRM_IDS_PER_CALL, CRM_ROWS_PER_COMPANY - (resume?.scanned ?? 0) + 1), cursor: resume?.cursor ?? null, maximumRowsRead: CRM_IDS_PER_CALL }) : null;
          const deals = page ? page.page : await query.take(CRM_IDS_PER_CALL - scanned);
          if (scanned + deals.length + (resume?.scanned ?? 0) > CRM_ROWS_PER_COMPANY) return { ids: {}, over: true };
          if (!page && args.companies.length === 1 && deals.length === CRM_IDS_PER_CALL - scanned) {
            return { ids: { [company.id]: [...found] }, over: false, continuation: { company, accountId: id, cursor: null, scanned: scanned + deals.length + (resume?.scanned ?? 0) } };
          }
          if (page) paginated = true;
          scanned += deals.length;
          if (!page && scanned === CRM_IDS_PER_CALL) return { ids: {}, over: true };
          for (const d of deals) {
            if (d.orgId !== args.orgId || d.archivedAt !== undefined || d.companyId || (access && !dealVisible(access, d))) continue;
            const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", args.orgId).eq("projectionId", d._id)).first();
            if (entity?.orgId === args.orgId && entity.entityType === "opportunity" && entity.projectionTable === "deals") found.add(entity._id);
          }
          if (page && (!page.isDone || scanned === CRM_IDS_PER_CALL)) {
            const nextAccount = page.isDone ? admitted[admitted.indexOf(id) + 1] : id;
            return { ids: { [company.id]: [...found] }, over: false, ...(nextAccount ? { continuation: { company, accountId: nextAccount, cursor: page.isDone ? null : page.continueCursor, scanned: scanned + (resume?.scanned ?? 0) } } : {}) };
          }
        }
        ids[company.id] = [...found];
      }
      return { ids, over: false };
    } catch (error) {
      if (error === limit) return { ids: {}, over: true };
      throw error;
    }
  },
});

/** A company's deals: those linked to it and those synced from its CRM accounts, by close date, the latest COMPANY_DEALS_MAX: a long history never hides what is open now. */
export async function dealsOfCompany(ctx: QueryCtx, orgId: Id<"organizations">, a: { companyId: string; domain?: string; stream?: string }, access?: Access) {
  let crmAccountIds = await crmAccountsOfCompany(ctx, orgId, a);
  if (access) {
    const accounts = await Promise.all(crmAccountIds.map((id) => ctx.db.get(id)));
    crmAccountIds = crmAccountIds.filter((_, i) => accounts[i]?.orgId === orgId && readableCrmAccount(access, accounts[i]));
  }
  const [linked, ...synced] = await Promise.all([
    ctx.db.query("deals").withIndex("by_orgId_companyId", (q) => q.eq("orgId", orgId).eq("companyId", a.companyId)).order("desc").take(COMPANY_DEALS_MAX),
    ...crmAccountIds.map((id) => ctx.db.query("deals").withIndex("by_accountId", (q) => q.eq("accountId", id)).order("desc").take(COMPANY_DEALS_MAX)),
  ]);
  return companyDeals(a.companyId, crmAccountIds, [...linked, ...synced.flat()].filter((d) => d.orgId === orgId && d.archivedAt === undefined)).slice(-COMPANY_DEALS_MAX);
}

type CompanyDealView = {
  dealId: Id<"deals">;
  streamId: Id<"canonEntities"> | null;
  name: string;
  stage: string | null;
  amount: number | null;
  currency: string;
  closeDate: string;
  isClosed: boolean;
  isWon: boolean;
  link: ReturnType<typeof companyDeals>[number]["link"];
  createdAt: number;
};

async function readCompanyDeals(
  ctx: QueryCtx,
  orgId: Id<"organizations">,
  company: { companyId: string; domain?: string; stream?: string },
  access: Access,
): Promise<CompanyDealView[]> {
  const deals = (await dealsOfCompany(ctx, orgId, company, access)).filter((d) => dealVisible(access, d));
  return Promise.all(deals.map(async (d) => {
    const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId).eq("projectionId", d._id)).first();
    return dealForCaller(access, {
      dealId: d._id, streamId: entity?._id ?? null, name: d.name, stage: d.stage ?? null, amount: d.amount ?? null, currency: d.currency,
      closeDate: d.closeDate, isClosed: d.isClosed, isWon: d.isWon, link: d.link, createdAt: d.createdAt,
    });
  }));
}

/**
 * A company's deals for its account page: those linked to it and those synced
 * from its CRM accounts, each with its stage, amount, close date and stream
 * (the deal's record page). Returns null when the caller's role narrows
 * accounts (CP14), signalling useScopedQuery to call `forCompanyScoped`.
 */
export const forCompany = query({
  args: { companyId: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()) },
  handler: async (ctx, args): Promise<CompanyDealView[] | null> => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const access = await accessFor(ctx, user);
    refuseHiddenUse(access, "deal", ["companyId"]);
    if (ownerScope(access, "account", true)) return null;
    if (args.domain) refuseHiddenUse(access, "account", ["domain"]);
    return readCompanyDeals(ctx, user.orgId, args, access);
  },
});

export const forCompanyAdmitted = internalQuery({
  args: { orgId: v.id("organizations"), companyId: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()), access: v.any() },
  handler: async (ctx, args): Promise<CompanyDealView[]> => readCompanyDeals(ctx, args.orgId, args, args.access as Access),
});

/** Action twin of `forCompany` for roles whose account visibility is narrowed (CP14). */
export const forCompanyScoped = action({
  args: { companyId: v.string(), domain: v.optional(v.string()), stream: v.optional(v.string()) },
  handler: async (ctx, args): Promise<CompanyDealView[]> => {
    const caller = await requireCaller(ctx, { read: true });
    refuseHiddenUse(caller.access, "deal", ["companyId"]);
    const orgId = caller.orgId as Id<"organizations">;
    let company = args;
    if (ownerScope(caller.access, "account", true)) {
      const detail = await callerClient(ctx, caller).get(caller.orgId, args.companyId);
      if (!detail) return [];
      company = {
        companyId: args.companyId,
        ...(detail.account.domain ? { domain: detail.account.domain } : {}),
        ...(detail.account.stream ? { stream: detail.account.stream } : {}),
      };
    } else if (args.domain) {
      refuseHiddenUse(caller.access, "account", ["domain"]);
    }
    return ctx.runQuery(internal.deals.forCompanyAdmitted, { orgId, ...company, access: caller.access });
  },
});

function dealReadinessFromRows(deals: any[], callInsights: any[], currency: string) {
  const openDeals = deals.filter((deal) => !deal.isClosed);
  const openPipeline = moneyIn(currency, openDeals);
  const missingNextStep = openDeals.filter((deal) => !deal.nextStep).length;
  return {
    noun: "deal",
    required: true,
    relevant: deals.length > 0,
    configured: deals.length > 0,
    lifecycle: deals.length > 0 ? "pipeline_available" : "not_connected",
    signals: {
      dealCount: deals.length,
      openDealCount: openDeals.length,
      openPipeline,
      missingNextStep,
      callInsightCount: callInsights.length,
    },
    nextActions: deals.length > 0
      ? missingNextStep > 0
        ? ["find call insights", "set deal.next_step", "set deal.forecast_category"]
        : ["find deal forecast", "do deal.inspect"]
      : ["connect CRM", "sync deals", "parse deal_evidence"],
  };
}

function emptyDealReadiness() {
  return {
    noun: "deal",
    required: true,
    relevant: false,
    configured: false,
    lifecycle: "not_connected",
    signals: { dealCount: 0, openDealCount: 0, openPipeline: 0, missingNextStep: 0, callInsightCount: 0 },
    nextActions: ["Sign in to inspect deal readiness"],
  };
}

const forecastCategoryValidator = v.union(
  v.literal("omit"),
  v.literal("pipeline"),
  v.literal("best_case"),
  v.literal("commit"),
  v.literal("closed_won"),
  v.literal("closed_lost"),
);

/**
 * Read budget: org 1 + recent-deals probe 100 + callInsights probe 250 +
 * viewer lookup ~2 ≈ 353 worst case (was take(5000) deals + take(1000)
 * insights ≈ 6,000). Deal counts/pipeline come from org.crmCounts (maintained
 * at sync end); missingNextStep is sampled over the 100 most recent deals and
 * callInsightCount saturates at 250 ("250 = 250 or more").
 */
export const readiness = query({
  args: {},
  handler: async (ctx) => {
    const user = await unrestrictedUser(ctx);
    if (!user) return emptyDealReadiness();
    const [org, recentDeals, callInsights] = await Promise.all([
      ctx.db.get(user.orgId),
      // The deals the caller's role sees (CP14).
      accessFor(ctx, user).then((access) => visibleDeals(ctx, user.orgId, access, 100)),
      ctx.db.query("callInsights").withIndex("by_orgId", (q) => q.eq("orgId", user.orgId)).take(250),
    ]);
    const crmCounts = org?.crmCounts;
    const openRecent = recentDeals.filter((deal) => !deal.isClosed);
    const dealCount = crmCounts?.deals ?? recentDeals.length;
    const openDealCount = crmCounts?.openDeals ?? openRecent.length;
    const missingNextStep = openRecent.filter((deal) => !deal.nextStep).length;
    return {
      noun: "deal",
      required: true,
      relevant: dealCount > 0,
      configured: dealCount > 0,
      lifecycle: dealCount > 0 ? "pipeline_available" : "not_connected",
      signals: {
        dealCount,
        openDealCount,
        openPipeline: syncedPipeline(org) ?? moneyIn(currencyCode(org?.defaultCurrency), openRecent),
        // Sampled over the 100 most recent deals — a hygiene signal, not a census.
        missingNextStep,
        callInsightCount: callInsights.length,
      },
      nextActions: dealCount > 0
        ? missingNextStep > 0
          ? ["find call insights", "set deal.next_step", "set deal.forecast_category"]
          : ["find deal forecast", "do deal.inspect"]
        : ["connect CRM", "sync deals", "parse deal_evidence"],
    };
  },
});

export const context = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return { readiness: emptyDealReadiness(), deals: [], forecast: null };
    // The Revenue page: the deals the caller's role sees, without the fields hidden from it, in the list and its totals (CP14).
    const access = await accessFor(ctx, user);
    const [deals, callInsights] = await Promise.all([
      visibleDeals(ctx, user.orgId, access, 200).then((rows) => rows.map((d) => dealForCaller(access, d))),
      ctx.db.query("callInsights").withIndex("by_orgId", (q) => q.eq("orgId", user.orgId)).take(1000),
    ]);
    return {
      readiness: dealReadinessFromRows(deals, callInsights, await workspaceCurrency(ctx, user.orgId)),
      forecast: await modelSettings(ctx, user.orgId, "forecast.model"),
      quarter: await currentPeriod(ctx, user.orgId, "quarter"),
      deals: await withCommissions(ctx, access, deals),
    };
  },
});

async function relatedLabels(ctx: QueryCtx, access: Access, deals: Doc<"deals">[]) {
  const reps = new Map<Id<"users">, Doc<"users">>();
  const accounts = new Map<Id<"crmAccounts">, Doc<"crmAccounts">>();
  await Promise.all([
    ...Array.from(new Set(deals.map((d) => d.primaryRepId)), async (id) => {
      if (!id) return;
      const rep = await ctx.db.get(id);
      if (rep && await userRowBelongsToOrg(ctx, rep, deals[0].orgId)) reps.set(id, rep);
    }),
    ...Array.from(new Set(deals.map((d) => d.accountId)), async (id) => {
      if (!id) return;
      const account = await ctx.db.get(id);
      if (account?.orgId === deals[0].orgId) accounts.set(id, account);
    }),
  ]);
  return deals.map((deal) => {
    const rep = deal.primaryRepId ? reps.get(deal.primaryRepId) : null;
    const account = readableCrmAccount(access, deal.accountId ? accounts.get(deal.accountId) : null);
    return dealForCaller(access, {
      ...deal,
      primaryRepName: rep?.name ?? (deal.primaryRepId ? "Unknown rep" : "Unassigned"),
      primaryRepEmail: rep?.email ?? null,
      accountName: account?.name ?? null,
      accountDomain: account?.domain ?? null,
    });
  });
}

// Legacy summaries hold at most 200 deals. Read the common case in parallel
// (at most 200 × 21 lines), then share another 4,000 reads among large deals.
// Never present a partial commission as the amount earned.
async function withCommissions(ctx: QueryCtx, access: Access, deals: Doc<"deals">[]) {
  const read = (deal: Doc<"deals">, limit: number) => ctx.db.query("commissionLineItems")
    .withIndex("by_dealId", (q) => q.eq("dealId", deal._id)).take(limit);
  const [rows, samples] = await Promise.all([
    relatedLabels(ctx, access, deals),
    Promise.all(deals.map((deal) => read(deal, 21))),
  ]);
  let remaining = 4000;
  const result = [];
  for (const [i, deal] of rows.entries()) {
    let lines = samples[i];
    if (lines.length === 21) {
      const limit = remaining;
      lines = limit ? await read(deal, limit) : [];
      remaining -= lines.length;
      if (lines.length === limit) {
        result.push({ ...deal, totalCommission: null, commissionLineItems: null, commissionIncomplete: true });
        continue;
      }
    }
    const own = lines.filter((line) => line.orgId === deal.orgId);
    result.push({ ...deal, totalCommission: own.reduce((sum, line) => sum + line.commissionAmount, 0), commissionLineItems: own.length });
  }
  return result;
}

async function dealStream(ctx: QueryCtx, deal: Doc<"deals">) {
  return (await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) =>
    q.eq("orgId", deal.orgId).eq("projectionId", deal._id)).first())?._id ?? null;
}

export const list = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const access = await accessFor(ctx, user);
    const rows = await withCommissions(ctx, access, await visibleDeals(ctx, user.orgId, access, 200));
    return Promise.all(rows.map(async (deal) => ({
      ...deal, company: companyLinkOf(deal), streamId: await dealStream(ctx, deal),
    })));
  },
});

/** Rows one rowDetails read describes. */
const ROW_DETAILS_MAX = 100;

/**
 * What the Opportunities list shows beside a listed deal's own values: its deals row (module badges name it), its link
 * in the CRM, and the account a CRM sync gave it. Aligned with `streamIds`; null for a deal the caller does not see.
 */
export const rowDetails = query({
  args: { streamIds: v.array(v.id("canonEntities")) },
  handler: async (ctx, { streamIds }) => {
    if (streamIds.length > ROW_DETAILS_MAX) throw new ConvexError(`Read at most ${ROW_DETAILS_MAX} deals at a time`);
    const user = await getCurrentUser(ctx);
    if (!user || !streamIds.length) return streamIds.map(() => null);
    const access = await accessFor(ctx, user);
    const deals = await Promise.all(streamIds.map(async (id) => {
      const entity = await ctx.db.get(id);
      const dealId = entity?.orgId === user.orgId && entity.projectionTable === "deals" ? ctx.db.normalizeId("deals", entity.projectionId) : null;
      const deal = dealId && await ctx.db.get(dealId);
      return deal && deal.orgId === user.orgId && dealVisible(access, deal) ? deal : null;
    }));
    const seen = deals.filter((d) => d !== null);
    const labels = new Map((seen.length ? await relatedLabels(ctx, access, seen) : []).map((d) => [d._id, d]));
    return deals.map((deal) => {
      const d = deal && labels.get(deal._id);
      return d ? { dealId: d._id, crmUrl: d.crmUrl ?? null, accountName: d.accountName, accountDomain: d.accountDomain } : null;
    });
  },
});

const overviewArgs = { today: v.string(), grain: v.union(...DEAL_GRAINS.map((g) => v.literal(g))), split: v.union(...DEAL_SPLITS.map((s) => v.literal(s))) };

/** When each deal's play last recorded a touch; a role with restricted records does not see touches (dealPlays.list). */
async function dealTouches(ctx: ActionCtx, caller: ActionCaller): Promise<DealOverviewInput["touches"]> {
  if (isRestricted(caller.access)) return [];
  return (await orgPlayRows(ctx, caller.orgId)).flatMap((p) => (p.keeper?.lastTouch ? [{ id: p.streamId as string, at: p.keeper.lastTouch.at }] : []));
}

async function overviewOf(client: RecordClient, caller: ActionCaller, input: Omit<DealOverviewInput, "now">): Promise<DealOverview> {
  if (Number.isNaN(Date.parse(`${input.today}T00:00:00Z`))) throw new ConvexError("today must be a date (YYYY-MM-DD)");
  const hidden = new Set(hiddenFields(caller.access, "deal"));
  return asListError(() => readDealOverview((requests) => client.aggregateBatch(caller.orgId, "deal", requests), { ...input, now: Date.now() }, (field) => !hidden.has(field)));
}

/** The Opportunities page's count, money and charts over every deal its filters match (lib/dealOverview.ts). */
export const overview = action({
  args: { filter: v.array(listFilter), ...overviewArgs },
  handler: async (ctx, args): Promise<DealOverview> => {
    const caller = await requireCaller(ctx, { read: true });
    return overviewOf(callerClient(ctx, caller), caller, { ...args, touches: await dealTouches(ctx, caller) });
  },
});

/** Companies and deals one account search adds to a deal search; past either it says so (`partial`). */
const SEARCH_COMPANIES = 200;
const SEARCH_CRM_ACCOUNTS = 50;
const SEARCH_CRM_DEALS = 500;

type AccountMatches = { companyIds: string[]; dealIds: string[]; partial: boolean };

/** The deals whose account's name holds `words` (lib/dealSearch.ts), as the caller sees both; none when the account is hidden. */
async function accountMatches(ctx: ActionCtx, client: RecordClient, caller: ActionCaller, words: string): Promise<AccountMatches> {
  const q = words.trim().slice(0, 200);
  if (!q || !may(caller.access, "account", "read") || hiddenFields(caller.access, "account").includes("name") || hiddenFields(caller.access, "deal").includes("companyId")) return { companyIds: [], dealIds: [], partial: false };
  const [companies, crm] = await Promise.all([
    client.listRegister(caller.orgId, "account", { filter: [{ field: "name", op: "contains", value: q }], fields: [], limit: SEARCH_COMPANIES }),
    ctx.runQuery(internal.deals.crmAccountDeals, { orgId: caller.orgId as Id<"organizations">, q, access: caller.access }),
  ]);
  return { companyIds: companies.rows.map((r) => r.id), dealIds: crm.dealIds, partial: crm.partial || companies.nextCursor !== null };
}

/**
 * An Opportunities search in one answer: the accounts its words match, and the list's first page and the overview of the
 * deals `filter` and the search leave. Asking for them one after another costs the browser a round trip and two more
 * action starts. A part that fails is null, and the page reads it on its own, which says why.
 */
export const search = action({
  args: {
    q: v.string(), filter: v.array(listFilter), overview: v.object(overviewArgs),
    /** Left out by a grouped page, which reads its rows by group. */
    list: v.optional(v.object({ sort: v.optional(listSort), limit: v.number() })),
  },
  handler: async (ctx, args): Promise<AccountMatches & { list: ListResponse | null; overview: DealOverview | null }> => {
    const caller = await requireCaller(ctx, { read: true });
    const client = callerClient(ctx, caller);
    const touches = dealTouches(ctx, caller).catch(() => null);
    // Without the accounts, the search still finds deals by name.
    const matches = await accountMatches(ctx, client, caller, args.q).catch((): AccountMatches => ({ companyIds: [], dealIds: [], partial: true }));
    const filter = [...args.filter, ...dealSearchFilter({ q: args.q, ...matches })];
    const [list, overview] = await Promise.all([
      args.list ? client.listObjects(caller.orgId, "deal", { filter, ...args.list }).catch(() => null) : null,
      touches.then((read) => read && overviewOf(client, caller, { ...args.overview, filter, touches: read })).catch(() => null),
    ]);
    return { ...matches, list, overview };
  },
});

export const crmAccountDeals = internalQuery({
  args: { orgId: v.id("organizations"), q: v.string(), access: v.any() },
  handler: async (ctx, { orgId, q, ...args }): Promise<{ dealIds: string[]; partial: boolean }> => {
    const access = args.access as Access;
    const accounts = await ctx.db.query("crmAccounts").withSearchIndex("search_name", (s) => s.search("name", q).eq("orgId", orgId)).take(SEARCH_CRM_ACCOUNTS);
    const dealIds: string[] = [];
    let read = 0;
    // The limits count records the caller may not see, so only a role that sees them all is told that one was reached.
    const allAccounts = scopeFor(access, "account") === null, allDeals = allAccounts && scopeFor(access, "deal") === null;
    // Best match first, until the budget is spent: a deal row carries its CRM record, so few are read.
    for (const account of accounts) {
      if (!readableCrmAccount(access, account) || !account.name.toLowerCase().includes(q.toLowerCase())) continue;
      const deals = await ctx.db.query("deals").withIndex("by_accountId", (d) => d.eq("accountId", account._id)).take(SEARCH_CRM_DEALS - read);
      read += deals.length;
      const streams = await Promise.all(deals.filter((d) => d.orgId === orgId && d.archivedAt === undefined && !d.companyId && dealVisible(access, d)).map((d) => dealStream(ctx, d)));
      for (const id of streams) if (id) dealIds.push(id);
      if (read >= SEARCH_CRM_DEALS) return { dealIds, partial: allDeals };
    }
    return { dealIds, partial: allAccounts && accounts.length === SEARCH_CRM_ACCOUNTS };
  },
});

/**
 * The list Opportunities read until #1949. No page calls it now, but a tab opened before a release does, and Convex
 * deploys before the app: without it that tab shows an error until it is reloaded.
 */
export const page = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    const user = await getCurrentUser(ctx);
    const empty = { page: [], isDone: true, continueCursor: "" };
    if (!user) return empty;
    const access = await accessFor(ctx, user);
    const scope = ownerScope(access, "deal", true);
    if (scope && !scope.owners.length && !scope.unowned) return empty;
    const owner = scope && !scope.unowned && scope.owners.length === 1
      ? ctx.db.normalizeId("users", scope.owners[0]) : null;
    const source = owner
      ? ctx.db.query("deals").withIndex("by_orgId_and_primaryRepId", (q) => q.eq("orgId", user.orgId).eq("primaryRepId", owner))
      : ctx.db.query("deals").withIndex("by_orgId_archivedAt", (q) => q.eq("orgId", user.orgId).eq("archivedAt", undefined));
    const result = await source.order("desc")
      .paginate({ ...paginationOpts, numItems: Math.min(150, paginationOpts.numItems), maximumRowsRead: 300, maximumBytesRead: 2_000_000 });
    const rows = await relatedLabels(ctx, access, result.page.filter((deal) => deal.archivedAt === undefined && dealVisible(access, deal)));
    const page = await Promise.all(rows.map(async (d) => ({
      _id: d._id, name: d.name ?? "", amount: d.amount, currency: d.currency, stage: d.stage,
      closeDate: d.closeDate ?? "", isClosed: d.isClosed, isWon: d.isWon, dealType: d.dealType ?? "",
      primaryRepId: d.primaryRepId, primaryRepName: d.primaryRepName ?? "",
      company: companyLinkOf(d), accountName: d.accountName, accountDomain: d.accountDomain,
      crmUrl: d.crmUrl, streamId: await dealStream(ctx, d),
    })));
    return { ...result, page };
  },
});

export const get = query({
  args: { dealId: v.id("deals") },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const deal = await ctx.db.get(args.dealId);
    const access = await accessFor(ctx, user);
    if (!deal || deal.orgId !== user.orgId || !dealVisible(access, deal)) return null;
    return dealForCaller(access, deal);
  },
});

/**
 * Create a deal in Canon, as the caller: the stage must be one of the chosen
 * pipeline's and sets the deal's forecast category, probability, closed and
 * won. Like deal edits, admins and managers only. The owner defaults to the
 * caller. The row and its ledger stream (a create entry naming the caller,
 * then the values) are written in this one mutation. A role that sees only
 * some companies links one through createScoped, which admits it first (CP14):
 * here a company only the record service can judge reads as missing for that
 * role. The arguments are `dealCreateArgs` (lib/objects/createArgs.ts).
 */
export const create = mutation({
  args: dealCreateArgs,
  handler: async (ctx, args) => createDealAsUser(ctx, await requireUser(ctx), { ...args, custom: args.custom ?? {} }, { admitted: new Set() }),
});

export const createAdmitted = internalMutation({
  args: { ...dealCreateArgs, admitted: v.array(v.string()), idempotencyKey: v.optional(v.string()) },
  handler: async (ctx, { admitted, idempotencyKey, ...args }) => {
    const user = await requireUser(ctx);
    return createOnce(ctx, { orgId: user.orgId, userId: user._id }, idempotencyKey, { op: "deals.create", ...args },
      () => createDealAsUser(ctx, user, { ...args, custom: args.custom ?? {} }, { admitted: new Set(admitted) }));
  },
});

/** deals.create with its company admitted through the caller's scoped client: what the deal form, the API and MCP call. */
export const createScoped = action({
  args: { ...dealCreateArgs, idempotencyKey: v.optional(v.string()) },
  handler: async (ctx, args): Promise<Awaited<ReturnType<typeof createDealAsUser>>> => {
    const caller = await requireCaller(ctx);
    const admitted = await admitRegisterIds(callerClient(ctx, caller), caller.orgId, { companyId: args.companyId, ...args.custom });
    return ctx.runMutation(internal.deals.createAdmitted, { ...args, admitted });
  },
});

/** How long after a deal is created, or loses its company, Canon looks for its gaps: time to add them by hand first. */
const GAP_CHECK_DELAY_MS = 2 * 60_000;

export type DealCreateArgs = {
  name: string; amount?: number; currency?: string; closeDate: string; stage: string; pipelineId?: string | null;
  dealType?: string; revenueType?: string; primaryRepId?: Id<"users">; companyId?: string;
  /** Custom field values by `custom.<slug>`. When given (deals.create always gives it), required custom fields and rules are checked (CP7b); lead conversion leaves it out. */
  custom?: Record<string, unknown>;
};

/** Why a deal cannot be created, with the stages to pick from when the stage was the problem. */
export const dealPlanError = (plan: Extract<ReturnType<typeof planDealCreate>, { ok: false }>) => (plan.stages ? `${plan.error}; ${allowedValues(plan.stages)}` : plan.error);

/** deals.create's work for a caller already known: lead conversion creates its deal inside its own transaction. */
export async function createDealAsUser(ctx: MutationCtx, user: Doc<"users">, { primaryRepId, companyId, custom, ...input }: DealCreateArgs, opts: {
  /** Companies an action admitted through the caller's scoped client; lead conversion, which matched its company that way already, leaves it out. */
  admitted?: ReadonlySet<string>;
  access?: Access;
  automation?: AutomationMark;
  initial?: { description?: string; nextStep?: string };
} = {}) {
  if (!can(user, "deals.write")) throw new ConvexError(refusal("deals.write"));
  const access = opts.access ?? await requireWriteAccess(ctx, user);
  if (!may(access, "deal", "create")) throw new ConvexError("Your role cannot create deal records");
  // The owner is an active member and the company one the caller sees; a company they may not see reads as missing (CP14).
  if (opts.admitted) {
    const named = { ownerId: primaryRepId, companyId, ...custom };
    const errors = (await referenceErrors(ctx, { orgId: user.orgId, access, admitted: opts.admitted }, resolveObjectDef(STANDARD_OBJECTS.deal, (await readDealDef(ctx, user.orgId)).ext), named))
      .map((e) => (e.field === "ownerId" ? { ...e, field: "primaryRepId" } : e));
    if (errors.length) throw new ConvexError({ code: "validation_failed", message: errors.map((e) => e.message).join("; "), errors });
  }
  refuseLockedWrite(access, "deal", [...Object.keys(input), ...(primaryRepId ? ["ownerId"] : []), ...(companyId ? ["companyId"] : []), ...Object.keys(custom ?? {}), ...Object.keys(opts.initial ?? {})]);
  const rep = primaryRepId ? await ctx.db.get(primaryRepId) : user;
  if (!rep || !await userBelongsToOrg(ctx, rep, user.orgId)) throw new ConvexError("That owner is not in this workspace");
  const plan = planDealCreate(await orgPipelines(ctx, user.orgId), input, await workspaceCurrency(ctx, user.orgId));
  if (!plan.ok) throw new ConvexError(dealPlanError(plan));
  // The owner goes into the ledger with the rest, so the deal's history names who owned it from the start.
  const values = { ...plan.deal, ownerId: rep._id, ...(companyId?.trim() ? { companyId: companyId.trim() } : {}) };
  const source: DealSource = { kind: "user", userId: user._id, ...(opts.automation ? { automation: opts.automation } : {}) };
  let customValues: Record<string, FactValue> = {};
  if (custom) {
    // Checked before the row exists: the values as the ledger will hold them, then the required custom fields they leave out (the standard ones are planDealCreate's).
    const def = resolveObjectDef(STANDARD_OBJECTS.deal, (await readDealDef(ctx, user.orgId)).ext);
    const given = Object.fromEntries(Object.entries(custom).filter(([k]) => k.startsWith("custom.")));
    const checked = coerce(def, given, { mode: "update" });
    const missing = coerce(def, given, { mode: "create" });
    const refused = [...(checked.ok ? [] : checked.errors), ...(missing.ok ? [] : missing.errors.filter((e) => e.field.startsWith("custom.")))];
    if (refused.length) throw new ConvexError([...new Set(refused.map((e) => e.message))].join("; "));
    if (checked.ok) customValues = Object.fromEntries(checked.values.map((c) => [def.byFieldId.get(c.fieldId)!.apiName, c.value as FactValue]));
  }
  const initial = opts.automation ? { ...values, ...opts.initial, ...customValues } : values;
  const { dealId, entityId, result, rejected } = await insertDeal(ctx, { orgId: user.orgId, repId: rep._id, plan, values: initial, source });
  if (opts.automation && rejected.length) throw new ConvexError(rejected.map((e) => e.message).join("; "));
  // A new deal has no people yet, and often no company: Canon looks for them a little later (convex/dealGaps.ts).
  if (!plan.deal.isClosed) await ctx.scheduler.runAfter(GAP_CHECK_DELAY_MS, internal.dealGapActions.check, { orgId: user.orgId, streamId: entityId });
  if (!opts.automation && Object.keys(customValues).length) {
    const row = await ctx.db.get(dealId);
    if (row) await saveDealEdit(ctx, row, source, customValues);
  }
  return { dealId, streamId: entityId, result };
}

/**
 * Insert a planned deal and write its values (the plan's, and any more, such
 * as a company link) as its stream's create entry from `source`. deals.create
 * and CSV imports create deals this one way.
 */
export async function insertDeal(
  ctx: MutationCtx,
  a: { orgId: Id<"organizations">; repId: Id<"users">; plan: Extract<ReturnType<typeof planDealCreate>, { ok: true }>; values: DealValues; source: DealSource; now?: number;
    /** When an imported deal closed and was created. Now when not given. */
    closedAt?: number; createdAt?: number },
) {
  const now = a.now ?? Date.now();
  const { plan } = a;
  const dealId = await ctx.db.insert("deals", {
    orgId: a.orgId, ...plan.deal, revenueType: plan.revenueType, primaryRepId: a.repId, ...(plan.deal.isClosed ? { closedAt: a.closedAt ?? now } : {}),
    origin: a.source.kind === "csv" ? "csv" : "manual", createdAt: a.createdAt ?? now, updatedAt: now,
  });
  const deal = await ctx.db.get(dealId);
  if (!deal) throw new ConvexError("Deal not found");
  const { result, rejected, entityId } = await saveDealValues(ctx, deal, a.source, { ...a.values, ownerId: a.repId }, { now, creates: true, ...(a.createdAt !== undefined ? { columns: { createdAt: a.createdAt } } : {}) });
  return { dealId, entityId, result, rejected };
}

/**
 * Edit a deal's values from `source`: a stage sets its pipeline's probability
 * and forecast category, and the category sets closed and won
 * (withStageOutcome). An edit made in Canon that closes or reopens the deal
 * sets its close date too (lib/dealClosing.ts); a file's row keeps its own. A change stamps the row, as the Deals page's own edits
 * do (hygiene falls back to updatedAt for freshness). Record edits and CSV
 * imports edit deals this one way.
 */
export async function saveDealEdit(ctx: MutationCtx, deal: Doc<"deals">, source: DealSource, edited: Record<string, FactValue>, opts: { evidence?: string; closedOn?: number } = {}) {
  const outcome: Record<string, FactValue> = withStageOutcome(await orgPipelines(ctx, deal.orgId), edited);
  const { values, closing } = source.kind === "user" ? await closingOf(ctx, deal, edited, outcome) : { values: outcome, closing: undefined };
  const out = await saveDealValues(ctx, deal, source, values, opts.evidence ? { evidence: opts.evidence } : {});
  await stampDealEdit(ctx, deal, out, closing, opts.closedOn);
  if (out.result.status === "applied" || out.result.status === "deferred") {
    // The deal lost its company: Canon looks for one again (convex/dealGaps.ts).
    if ("companyId" in edited && !edited.companyId && deal.companyId) {
      const stream = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", deal.orgId).eq("projectionId", deal._id)).first();
      if (stream) await ctx.scheduler.runAfter(GAP_CHECK_DELAY_MS, internal.dealGapActions.check, { orgId: deal.orgId, streamId: stream._id });
    }
  }
  return out;
}

const closingOf = async (ctx: MutationCtx, deal: Doc<"deals">, edited: Record<string, FactValue>, outcome: Record<string, FactValue>) =>
  closeDeal(deal, edited, outcome, localTime(Date.now(), zoneOf(await ctx.db.get(deal.orgId))).date);

/** The row's own marks of an edit that landed: when, when it closed (`closedOn`: the day an import says; a deal closed before keeps its own), and what the edit that closed it changed. */
async function stampDealEdit(ctx: MutationCtx, deal: Doc<"deals">, out: Awaited<ReturnType<typeof saveDealValues>>, closing: Closing | null | undefined, closedOn?: number) {
  if (out.result.status !== "applied" && out.result.status !== "deferred") return;
  // closedAt follows the closed state the ledger resolved, which a lower-ranked source (an import) may not have changed.
  const after = await ctx.db.get(deal._id);
  const now = Date.now(), closedAt = after?.isClosed ? (deal.isClosed ? undefined : closedOn) ?? after.closedAt ?? now : undefined;
  const asked = closing && { ...closing, ...(after ? { to: heldOf(after) } : {}), at: now, ...(out.result.status === "applied" ? { version: out.result.version } : {}) };
  await ctx.db.patch(deal._id, { updatedAt: now, closedAt, ...(closing !== undefined ? { closing: asked ?? undefined } : {}) });
}

/**
 * The rest of an accepted proposal that moved a deal's stage or category: what the same edit by a person would have set
 * beside it. `before` is the deal as the decision found it, `decided` what the decision changed, `userId` who accepted it.
 */
export async function followDealDecision(ctx: MutationCtx, before: Doc<"deals">, decided: Record<string, FactValue>, userId: string) {
  const { values, closing } = await closingOf(ctx, before, decided, withStageOutcome(await orgPipelines(ctx, before.orgId), decided));
  const rest = Object.fromEntries(Object.entries(values).filter(([f, value]) => !(f in decided) || decided[f] !== value));
  const deal = await ctx.db.get(before._id);
  if (deal && Object.keys(rest).length) await stampDealEdit(ctx, deal, await saveDealValues(ctx, deal, { kind: "user", userId }, rest), closing);
}

/**
 * Record `origin` on the deals created before insertDeal wrote it: `csv` when the deal's stream starts with a CSV row's
 * entry, else `manual`. A deal a CRM sync created keeps `crmProvider` alone. Run once per deployment (a human runs it
 * on dev and prod); it schedules itself through every page and is safe to run again.
 */
export const backfillOrigin = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db.query("deals").paginate({ cursor: cursor ?? null, numItems: 200 });
    let patched = 0;
    for (const d of page.page) {
      if (d.origin || d.crmProvider) continue;
      const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", d.orgId).eq("projectionId", d._id)).first();
      const first = entity ? await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", entity._id)).first() : null;
      await ctx.db.patch(d._id, { origin: first?.source.ref.startsWith("csv:") ? "csv" : "manual" });
      patched++;
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.deals.backfillOrigin, { cursor: page.continueCursor });
    return { patched, done: page.isDone };
  },
});

/** 1970: a CRM dates its values by its own clock, which can be earlier than when Canon first stored the deal. */
const SEEDED_AT = 1;

/**
 * Put each deal's owner on its ledger stream, once per workspace: a deal a CRM sync wrote before owners went through
 * the ledger holds it on the row only, so the record service (lists, groups, reports) reads it as unowned. Dated
 * before any CRM record (SEEDED_AT), so whatever a CRM or a person says of the owner, a clear included, wins. Runs after a sync, page by page.
 * A page with more history to convert than one transaction holds runs again for the rest.
 */
export const seedOwners = internalMutation({
  args: { orgId: v.id("organizations"), cursor: v.optional(v.string()) },
  handler: async (ctx, { orgId, cursor }): Promise<null> => {
    const org = await ctx.db.get(orgId);
    if (!org || org.dealOwnersSeededAt !== undefined) return null;
    holdWakes(ctx);
    const page = await ctx.db.query("deals").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).paginate({ cursor: cursor ?? null, numItems: 25 });
    const heldOwner = async (deal: Doc<"deals">) => {
      const streamId = await dealStream(ctx, deal);
      const row = streamId && (await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).first());
      return Boolean(row && row.meta.ownerId?.factId);
    };
    /** Deals whose stream has an owner after this run, so the next run passes over them. */
    let seeded = 0;
    let deferred = 0;
    for (const deal of page.page) {
      if (!deal.primaryRepId || deal.archivedAt !== undefined) continue;
      if (await heldOwner(deal)) continue;
      const { result } = await saveDealValues(ctx, deal, { kind: "csv", ref: `import:deal-owner:${deal._id}`, actorId: "backfill", validFrom: SEEDED_AT }, { ownerId: deal.primaryRepId }, { deferMirror: true });
      if (result.status === "deferred") deferred++;
      // `unchanged` counts too: converting the deal's history can bring the owner an earlier deferred run left in it.
      else if (await heldOwner(deal)) seeded++;
    }
    // Deferred with no other deal seeded: a history too large to convert, which running again would not change.
    if (deferred && seeded) await ctx.scheduler.runAfter(0, internal.deals.seedOwners, { orgId, ...(cursor ? { cursor } : {}) });
    else if (!page.isDone) await ctx.scheduler.runAfter(0, internal.deals.seedOwners, { orgId, cursor: page.continueCursor });
    else {
      await ctx.db.patch(orgId, { dealOwnersSeededAt: Date.now() });
      await ctx.scheduler.runAfter(0, internal.objects.wakeHeldWrites, { orgId, drain: true });
    }
    return null;
  },
});

export const updateNextStep = mutation({
  args: {
    dealId: v.id("deals"),
    nextStep: v.string(),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (!can(user, "deals.write")) throw new ConvexError(refusal("deals.write"));
    const deal = await ctx.db.get(args.dealId);
    if (!deal || deal.orgId !== user.orgId) throw new ConvexError("Deal not found");
    requireDealEdit(await requireWriteAccess(ctx, user), deal, ["nextStep"]);
    const nextStep = args.nextStep.trim();
    if (!nextStep) throw new ConvexError("Next step is required");
    await ctx.db.patch(args.dealId, { nextStep, updatedAt: Date.now() });
    const updated = await ctx.db.get(args.dealId);
    if (updated) await saveDeal(ctx, updated, { kind: "user", userId: user._id }, ["nextStep"]);
    return { dealId: args.dealId, nextStep };
  },
});

export const updateForecast = mutation({
  args: {
    dealId: v.id("deals"),
    forecastCategory: forecastCategoryValidator,
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (!can(user, "deals.write")) throw new ConvexError(refusal("deals.write"));

    const deal = await ctx.db.get(args.dealId);
    if (!deal || deal.orgId !== user.orgId) {
      throw new ConvexError("Deal not found");
    }
    requireDealEdit(await requireWriteAccess(ctx, user), deal, ["forecastCategory"]);

    await saveDealEdit(ctx, deal, { kind: "user", userId: user._id }, { forecastCategory: args.forecastCategory });
  },
});
