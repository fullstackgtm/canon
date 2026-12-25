/**
 * Canon's hosted data on treg through the provider registry (registry.ts): the treg key (key.ts) for people search,
 * company lookups and enrichment, and the one way their adapters (lib/quickenrich.ts, lib/leadsforge.ts,
 * lib/companyenrich.ts, lib/crustdata.ts) are called. Each call reads its key from the registry's resolution of its
 * capability when it runs, and takes every other option as before. tests/providerCensus.test.ts fails on a caller
 * that goes round this.
 */
import { ConvexError } from "convex/values";
import { internal } from "../../_generated/api";
import type { ActionCtx, QueryCtx } from "../../_generated/server";
import type { Id } from "../../_generated/dataModel";
import { companiesNamed, companyNameFor, domainForName } from "../companyenrich";
import { identifyCompanies, identifyCompanyDetails } from "../crustdata";
import { searchLeads } from "../leadsforge";
import { quickEnrichPage, quickEnrichTam } from "../quickenrich";
import { tregCall, TregRefusal, type TregMeta } from "../treg";
import type { ProviderCapability } from "../../../modules/kernel/providers.ts";
import { pacedAs, tregToken } from "./key";
import { ProviderUnavailable, resolveCapability } from "./registry";

/** The capabilities Canon serves on its treg key. */
export type TregCapability = Exclude<ProviderCapability, "linkedin.send" | "linkedin.read">;

const resolve = (capability: TregCapability, key: string | null) =>
  resolveCapability(capability, { workspace: new Set(), env: { TREG_TOKEN: key ?? undefined } }, { sources: ["deployment"] });

/** The treg key `orgId` calls with when the registry resolves treg for `capability`, else null (nothing is set up). */
export async function tregKey(ctx: ActionCtx, orgId: string, capability: TregCapability): Promise<string | null> {
  const key = await tregToken(ctx, orgId);
  return resolve(capability, key).chain.some((c) => c.provider === "treg") ? key : null;
}

/** `tregKey`, throwing ProviderUnavailable when there is none. */
async function requireTregKey(ctx: ActionCtx, orgId: string, capability: TregCapability): Promise<string> {
  const key = await tregKey(ctx, orgId, capability);
  if (!key) throw new ProviderUnavailable(resolve(capability, null));
  return key;
}

/**
 * An adapter call for `capability`: the same options as the adapter, without `token`. The key is the one of the
 * workspace the call is tagged with (`meta.customer`), so a workspace's own key can't serve another's call.
 */
const keyed = <O extends { token: string; meta: TregMeta }, R>(capability: TregCapability, adapter: (opts: O) => Promise<R>) =>
  async (ctx: ActionCtx, opts: Omit<O, "token">): Promise<R> => adapter({ ...opts, token: await requireTregKey(ctx, (opts as O).meta.customer, capability) } as O);

/** One treg call for `capability`, as tregCall takes it, without `token`; the key as in `keyed`. */
export const tregFor = async (ctx: ActionCtx, capability: TregCapability, opts: Omit<Parameters<typeof tregCall>[0], "token">) =>
  tregCall({ ...opts, token: await requireTregKey(ctx, opts.meta.customer, capability) });

/** Whether treg answers its free people search on `key`: resolves when it does, and throws what treg said when not. */
export async function tryTregKey(key: string, orgId: string): Promise<void> {
  await quickEnrichPage({ token: key, query: { title: { include: ["Chief Executive Officer"], exclude: [] } }, meta: { customer: orgId, feature: "check_key" }, countryName: () => undefined, baseUrl: process.env.TREG_BASE_URL });
}

type Attempt = { jobId: Id<"backgroundJobs">; fillAttempt?: number; saving?: boolean };
export type CallState = "ok" | "paused" | "stopped" | "stale" | "gone";

export async function callState(ctx: QueryCtx, a: Partial<Attempt> & { freeProvider?: string }): Promise<CallState> {
  if (a.jobId) {
    const job = await ctx.db.get(a.jobId);
    if (!job || (job.counters?.fillAttempt ?? 0) !== (a.fillAttempt ?? 0) || job.status !== "processing") return "stale";
    // A refusal stops new searches. Only a member's stop discards a page already fetched.
    if (job.counters?.stoppedByUser || (!a.saving && job.counters?.stopped)) return "stopped";
    const org = await ctx.db.get(job.orgId);
    if (!org || org.clerkDeletedAt !== undefined) return "gone";
  }
  if (a.freeProvider) {
    const row = await ctx.db.query("providerPacing").withIndex("by_provider", q => q.eq("provider", a.freeProvider!)).unique();
    if (row?.freeBlocked) return "paused";
  }
  return "ok";
}

export function mayCall(ctx: ActionCtx, attempt?: Attempt, freeProvider?: string): Promise<CallState> {
  return ctx.runQuery(internal.populateActions.canCall, { jobId: attempt?.jobId, fillAttempt: attempt?.fillAttempt, saving: attempt?.saving, freeProvider });
}

export class PeopleSourcePaused extends ConvexError<string> {
  constructor() {
    super("The people source is paused.");
  }
}

export class CallBlocked extends Error {
  readonly state: Exclude<CallState, "ok">;
  constructor(state: Exclude<CallState, "ok">) {
    super(state);
    this.state = state;
  }
}

export async function checkCall(ctx: ActionCtx, attempt: Attempt) {
  const state = await mayCall(ctx, attempt);
  if (state !== "ok") throw new CallBlocked(state);
}

export async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= 6) throw error;
      await new Promise((r) => setTimeout(r, 250 * 2 ** attempt + Math.random() * 500));
    }
  }
}

export async function blockFree(ctx: ActionCtx, provider: string) {
  await withRetry(() => ctx.runMutation(internal.populateActions.pause, { provider, reason: "not_free" }));
}

/** Check every free page, including previews and later pages of signup research. */
function freeSearch<O extends { token: string; meta: TregMeta }, R>(provider: string, adapter: (opts: O) => Promise<R>) {
  const search = keyed("people.search", adapter);
  return async (ctx: ActionCtx, opts: Omit<O, "token">, attempt?: Attempt): Promise<R> => {
    const paced = await pacedAs(ctx, (opts as O).meta.customer, provider);
    const state = await mayCall(ctx, attempt, paced);
    if (state !== "ok") {
      if (attempt) throw new CallBlocked(state);
      throw new PeopleSourcePaused();
    }
    try {
      return await search(ctx, opts);
    } catch (error) {
      if (error instanceof TregRefusal && error.code === "not_free") {
        await blockFree(ctx, paced);
        if (!attempt) throw new PeopleSourcePaused();
      }
      throw error;
    }
  };
}

export const peoplePage = freeSearch("quickenrich", quickEnrichPage);
export const leadsPage = freeSearch("leadsforge", searchLeads);
export async function peopleTam(ctx: ActionCtx, opts: Omit<Parameters<typeof quickEnrichTam>[0], "token" | "page">) {
  return quickEnrichTam({ ...opts, token: await requireTregKey(ctx, opts.meta.customer, "people.search"), page: args => peoplePage(ctx, args) });
}

/** A company's real name for its domain, from CompanyEnrich autocomplete (lib/companyenrich.ts companyNameFor). */
export const companyName = keyed("company.enrich", companyNameFor);
/** The domain of a company by its name, from CompanyEnrich autocomplete (domainForName). */
export const companyDomain = keyed("company.enrich", domainForName);
/** The companies a name could mean, from CompanyEnrich autocomplete (companiesNamed). */
export const companyMatches = keyed("company.enrich", companiesNamed);
/** Domain to real name, from Crustdata identify (lib/crustdata.ts identifyCompanies). */
export const identifyNames = keyed("company.enrich", identifyCompanies);
/** Domain to firmographics, from Crustdata identify (identifyCompanyDetails). */
export const identifyDetails = keyed("company.enrich", identifyCompanyDetails);
