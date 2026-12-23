import { requireWritableAgent } from "./agentIdentityData";
import { reserveDaily, WEBSITE_EXTRACTIONS_PER_DAY } from "./lib/spendLimits";
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, type ActionCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { callerClient, requireCaller } from "./records";
import { companyRootDomain, type CompanyWebFacts } from "./lib/tam/siteExtract";
import { companyWebFactsFields } from "./lib/tam/companyWebFactsValidator";
import { webPersonNameKey } from "./lib/tam/webPeople";
import type { CandidateSource } from "./lib/tam/dedupe";

const MAX_AGE = 90 * 24 * 60 * 60 * 1000;
const READ_TIMEOUT = 5 * 60_000;
type WebsiteCache = { domain: string; reading: boolean; limitReached?: boolean; facts: CompanyWebFacts | null };
export type WebsiteFactsRead = WebsiteCache & {
  canResearch: boolean;
  retryAt?: number;
  discoverySources: CandidateSource[];
  recordSize: { employees?: number; url: string };
};

export async function researchAccount(ctx: ActionCtx, accountId: string, expectedDomain?: string) {
  const caller = await requireCaller(ctx, { read: expectedDomain === undefined });
  const detail = await callerClient(ctx, caller).get(caller.orgId, accountId);
  const domain = detail && companyRootDomain(detail.account.domain);
  if (expectedDomain !== undefined && domain !== expectedDomain) {
    throw new ConvexError("This company or its domain changed. Load the saved results again before starting research.");
  }
  if (!detail || !domain) return null;
  return { domain, account: detail.account, orgId: caller.orgId, preview: Boolean(caller.access.preview) };
}

function needsRead(facts: CompanyWebFacts | null, retryUnavailable: boolean) {
  if (!facts) return true;
  if (retryUnavailable && facts.status !== "ok") return Date.now() - facts.fetchedAt >= READ_TIMEOUT;
  return facts.staff === undefined || (facts.status === "ok" && facts.sizeCluesVersion !== 1) || Date.now() - facts.fetchedAt > MAX_AGE;
}

async function factsForAccount(ctx: ActionCtx, accountId: string, expectedDomain?: string): Promise<WebsiteFactsRead | null> {
  const target = await researchAccount(ctx, accountId, expectedDomain);
  if (!target) return null;
  const { domain, account, orgId, preview } = target;
  const result: WebsiteCache = expectedDomain === undefined
    ? await ctx.runQuery(internal.companyWebFacts.get, { domain })
    : await ctx.runMutation(internal.companyWebFacts.readAndEnsure, { domain, orgId, refresh: true, retryUnavailable: true });
  const discoverySources = await ctx.runQuery(internal.tamInvestigations.sourcesForDomain, { orgId: orgId as Id<"organizations">, domain });
  const available = !preview && !result.reading && !result.limitReached;
  const canResearch = available && needsRead(result.facts, true);
  return {
    ...result, canResearch, discoverySources,
    ...(available && !canResearch && result.facts && result.facts.status !== "ok" ? { retryAt: result.facts.fetchedAt + READ_TIMEOUT } : {}),
    recordSize: { ...(account.employees !== undefined ? { employees: account.employees } : {}), url: `/dashboard/accounts/${encodeURIComponent(accountId)}` },
  };
}

export const cachedForAccount = action({
  args: { accountId: v.string() },
  handler: (ctx, { accountId }) => factsForAccount(ctx, accountId),
});

// Old tabs call forAccount on mount. New clients must never call that name on an old backend.
export const forAccount = cachedForAccount;

export const researchForAccount = action({
  args: { accountId: v.string(), expectedDomain: v.string() },
  handler: async (ctx, { accountId, expectedDomain }) => {
    await requireWritableAgent(ctx);
    return factsForAccount(ctx, accountId, expectedDomain);
  },
});

async function cached(ctx: QueryCtx, { domain }: { domain: string }): Promise<WebsiteCache> {
  const facts = await ctx.db.query("companyWebFacts").withIndex("by_domain", (q) => q.eq("domain", domain)).unique();
  const marker = await ctx.db.query("companyWebFactReads").withIndex("by_domain", (q) => q.eq("domain", domain)).unique();
  return { domain, reading: Boolean(marker), facts };
}

export const get = internalQuery({ args: { domain: v.string() }, handler: cached });

export const readAndEnsure = internalMutation({
  args: { domain: v.string(), orgId: v.string(), refresh: v.boolean(), retryUnavailable: v.optional(v.boolean()) },
  handler: async (ctx, { domain, orgId, refresh, retryUnavailable }): Promise<WebsiteCache> => {
    const result = await cached(ctx, { domain });
    if (!refresh || result.reading || !needsRead(result.facts, Boolean(retryUnavailable))) return result;
    if (!await reserveDaily(ctx, `website:extract:${orgId}`, WEBSITE_EXTRACTIONS_PER_DAY)) return { ...result, limitReached: true };
    const startedAt = Date.now();
    await ctx.db.insert("companyWebFactReads", { domain, startedAt });
    await ctx.scheduler.runAfter(0, internal.companyWebFactsFetch.extract, { domain, startedAt, orgId });
    await ctx.scheduler.runAfter(READ_TIMEOUT, internal.companyWebFacts.expire, { domain, startedAt });
    return { ...result, reading: true };
  },
});

export const finish = internalMutation({
  args: { facts: v.object(companyWebFactsFields), startedAt: v.number() },
  handler: async (ctx, { facts, startedAt }) => {
    const marker = await ctx.db.query("companyWebFactReads").withIndex("by_domain", (q) => q.eq("domain", facts.domain)).unique();
    if (!marker || marker.startedAt !== startedAt) return;
    const staff = [];
    for (const person of (facts.staff ?? []).slice(0, 25)) {
      const suppressed = await ctx.db.query("webPeopleSuppressions").withIndex("by_domain_and_nameKey", (q) => q.eq("domain", facts.domain).eq("nameKey", webPersonNameKey(person.fullName))).unique();
      if (!suppressed) staff.push(person);
    }
    facts = { ...facts, staff };
    const old = await ctx.db.query("companyWebFacts").withIndex("by_domain", (q) => q.eq("domain", facts.domain)).unique();
    if (old) await ctx.db.replace(old._id, facts);
    else await ctx.db.insert("companyWebFacts", facts);
    await ctx.db.delete(marker._id);
  },
});

export const expire = internalMutation({
  args: { domain: v.string(), startedAt: v.number() },
  handler: async (ctx, { domain, startedAt }) => {
    const marker = await ctx.db.query("companyWebFactReads").withIndex("by_domain", (q) => q.eq("domain", domain)).unique();
    if (!marker || marker.startedAt !== startedAt) return;
    const facts: CompanyWebFacts = { domain, status: "error", error: "The website read timed out.", fetchedAt: Date.now(), pages: [], socials: [], addresses: [], emails: [], staff: [] };
    const old = await ctx.db.query("companyWebFacts").withIndex("by_domain", (q) => q.eq("domain", domain)).unique();
    if (old) await ctx.db.replace(old._id, facts);
    else await ctx.db.insert("companyWebFacts", facts);
    await ctx.db.delete(marker._id);
  },
});

export const erasePerson = internalMutation({
  args: { domain: v.string(), fullName: v.string(), reason: v.string() },
  handler: async (ctx, { domain: rawDomain, fullName, reason }) => {
    const domain = companyRootDomain(rawDomain), nameKey = webPersonNameKey(fullName);
    if (!domain || !nameKey || !reason.trim()) throw new Error("Domain, name and deletion reason are required.");
    const existing = await ctx.db.query("webPeopleSuppressions").withIndex("by_domain_and_nameKey", (q) => q.eq("domain", domain).eq("nameKey", nameKey)).unique();
    if (!existing) await ctx.db.insert("webPeopleSuppressions", { domain, nameKey, reason, createdAt: Date.now() });
    const facts = await ctx.db.query("companyWebFacts").withIndex("by_domain", (q) => q.eq("domain", domain)).unique();
    const staff = (facts?.staff ?? []).filter((person) => webPersonNameKey(person.fullName) !== nameKey);
    const removed = (facts?.staff?.length ?? 0) - staff.length;
    if (facts) await ctx.db.patch(facts._id, { staff });
    const keys = await ctx.db.query("reviewedPeople").withIndex("by_domain", q => q.eq("domain", domain)).take(400);
    for (const key of keys) await ctx.db.delete(key._id);
    if (keys.length === 400) await ctx.scheduler.runAfter(0, internal.companyWebFacts.erasePerson, { domain, fullName, reason });
    return { domain, removed };
  },
});
