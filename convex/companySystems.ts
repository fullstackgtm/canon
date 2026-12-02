import { v } from "convex/values";
import { action, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { callerClient, requireCaller } from "./records";
import { companyRootDomain } from "./lib/tam/siteExtract";
import { companySystemsFields, systemsStale, SYSTEMS_PROBES_PER_DAY } from "./lib/companySystemsValidator";
import { reserveDaily } from "./lib/spendLimits";
import { probeSystems } from "../engine/src/systemsProbe.ts";

export type CompanySystems = Omit<Doc<"companySystems">, "_id" | "_creationTime">;
export type CompanySystemsRead = { domain: string; systems: CompanySystems | null; limitReached?: boolean };

/** Which CRM the account's company runs. Probes (free, public DNS and portals) when there is no fresh read. */
export const forAccount = action({
  args: { accountId: v.string() },
  handler: async (ctx, { accountId }): Promise<CompanySystemsRead | null> => {
    const caller = await requireCaller(ctx, { read: true });
    const detail = await callerClient(ctx, caller).get(caller.orgId, accountId);
    if (!detail) return null;
    const domain = companyRootDomain(detail.account.domain);
    if (!domain) return null;
    const cached = await ctx.runQuery(internal.companySystems.get, { domain });
    if (!systemsStale(cached, Date.now()) || caller.access.preview) return { domain, systems: cached };
    if (!(await ctx.runMutation(internal.companySystems.reserve, { orgId: caller.orgId }))) return { domain, systems: cached, limitReached: true };
    const probe = await probeSystems({ domain, companyName: detail.account.name ?? undefined });
    const systems: CompanySystems = { ...probe, domain, probedAt: Date.now() };
    await ctx.runMutation(internal.companySystems.save, { systems });
    return { domain, systems };
  },
});

export const get = internalQuery({
  args: { domain: v.string() },
  handler: async (ctx, { domain }): Promise<CompanySystems | null> => {
    const row = await ctx.db.query("companySystems").withIndex("by_domain", (q) => q.eq("domain", domain)).unique();
    if (!row) return null;
    const { _id, _creationTime, ...systems } = row;
    return systems;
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
    // Two viewers can probe at once; keep the newer read.
    if (old && old.probedAt >= systems.probedAt) return;
    if (old) await ctx.db.replace(old._id, systems);
    else await ctx.db.insert("companySystems", systems);
  },
});
