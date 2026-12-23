import { requireWritableAgent } from "./agentIdentityData";
import { v } from "convex/values";
import { action, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { researchAccount } from "./companyWebFacts";
import { companySystemsFields, systemsStale, SYSTEMS_PROBES_PER_DAY, SYSTEMS_RETRY_AFTER_ERROR } from "./lib/companySystemsValidator";
import { reserveDaily } from "./lib/spendLimits";
import { probeSystems } from "../engine/src/systemsProbe.ts";

export type CompanySystems = Omit<Doc<"companySystems">, "_id" | "_creationTime">;
export type CompanySystemsRead = { domain: string; systems: CompanySystems | null; canResearch: boolean; retryAt?: number; limitReached?: boolean };

async function systemsForAccount(ctx: ActionCtx, accountId: string, expectedDomain?: string): Promise<CompanySystemsRead | null> {
  const target = await researchAccount(ctx, accountId, expectedDomain);
  if (!target) return null;
  const { domain, account, orgId, preview } = target;
  const cached: CompanySystems | null = await ctx.runQuery(internal.companySystems.get, { domain });
  const canResearch = !preview && systemsStale(cached, Date.now());
  if (expectedDomain === undefined || !canResearch) {
    return {
      domain, systems: cached, canResearch,
      ...(!preview && !canResearch && cached?.errors.length ? { retryAt: cached.probedAt + SYSTEMS_RETRY_AFTER_ERROR } : {}),
    };
  }
  if (!await ctx.runMutation(internal.companySystems.reserve, { orgId })) return { domain, systems: cached, canResearch: false, limitReached: true };
  const probe = await probeSystems({ domain, companyName: account.name ?? undefined });
  const systems: CompanySystems = { ...probe, domain, probedAt: Date.now() };
  await ctx.runMutation(internal.companySystems.save, { systems });
  return { domain, systems, canResearch: false, ...(systems.errors.length ? { retryAt: systems.probedAt + SYSTEMS_RETRY_AFTER_ERROR } : {}) };
}

export const cachedForAccount = action({
  args: { accountId: v.string() },
  handler: (ctx, { accountId }) => systemsForAccount(ctx, accountId),
});

export const forAccount = cachedForAccount;

export const researchForAccount = action({
  args: { accountId: v.string(), expectedDomain: v.string() },
  handler: async (ctx, { accountId, expectedDomain }) => {
    await requireWritableAgent(ctx);
    return systemsForAccount(ctx, accountId, expectedDomain);
  },
});

export const get = internalQuery({
  args: { domain: v.string() },
  handler: async (ctx, { domain }): Promise<CompanySystems | null> => {
    const row = await ctx.db.query("companySystems").withIndex("by_domain", (q) => q.eq("domain", domain)).unique();
    if (!row) return null;
    const { probedAt, salesforce, hubspot, errors } = row;
    return { domain, probedAt, salesforce, hubspot, errors };
  },
});

export const reserve = internalMutation({
  args: { orgId: v.string() },
  handler: async (ctx, { orgId }) => reserveDaily(ctx, `systems:probe:${orgId}`, SYSTEMS_PROBES_PER_DAY),
});

export const save = internalMutation({
  args: { systems: v.object(companySystemsFields) },
  handler: async (ctx, { systems }) => {
    const old = await ctx.db.query("companySystems").withIndex("by_domain", (q) => q.eq("domain", systems.domain)).unique();
    // Concurrent requests can finish out of order.
    if (old && old.probedAt >= systems.probedAt) return;
    if (old) await ctx.db.replace(old._id, systems);
    else await ctx.db.insert("companySystems", systems);
  },
});
