/**
 * A paid source run on the whole market (the paid choices of a search in Add accounts or Add people): the
 * population pipeline holds a page's credits before each call and charges the
 * confirmed price for each acceptable contact the source returns, even if
 * it never reaches the CRM (populateActions + credits.ts).
 * It stops at the agreed cap, waits when the workspace
 * runs out of credits, and holds what it finds for review like any Market fill.
 */
import { requireWritableAgent } from "./agentIdentityData";
import { ConvexError, v } from "convex/values";
import { action, query } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { startPopulation } from "./populateActions";
import { marketIsNarrow } from "./lib/addRecords";
import { agentClientOf, requireCap } from "./lib";
import { can, refusal } from "./lib/capabilities";
import { integrationEnabled } from "./lib/integrationsAvailable";
import { PAID_PROVIDERS, paidProvider } from "./lib/paidProviders";
import { MICRO, minCapCredits, creditsPerRecord } from "./lib/creditPacks";
import { paidCallsAllowed } from "./lib/treg";

const personaValidator = v.object({ levels: v.array(v.string()), departments: v.array(v.string()), titles: v.array(v.string()), countries: v.optional(v.array(v.string())) });
const marketValidator = v.object({ industries: v.array(v.string()), employeeBands: v.array(v.string()), countries: v.array(v.string()) });

/** Same latest test per source as Paid sources. Never return the provider's sample rows. */
export const sources = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireCap(ctx, "imports.run");
    if (!can(user, "integrations.manage")) throw new ConvexError(refusal("integrations.manage"));
    if (!integrationEnabled("treg") || !paidCallsAllowed()) throw new ConvexError("Paid sources are unavailable on this deployment.");
    const recent = await ctx.db.query("providerTests").withIndex("by_orgId_and_startedAt", q => q.eq("orgId", user.orgId)).order("desc").take(12);
    return PAID_PROVIDERS.flatMap(p => {
      const test = recent.find(t => t.provider === p.id);
      if (test?.status !== "done" || (test.acceptable ?? 0) <= 0) return [];
      return [{ provider: p.id, creditsPerRecord: creditsPerRecord(p.usdPerRecord), minRunCapCredits: minCapCredits(p) }];
    });
  },
});

export const start = action({
  args: { provider: v.string(), market: marketValidator, persona: personaValidator, capCredits: v.number(), confirmedCreditsPerRecord: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ jobId: Id<"backgroundJobs"> }> => {
    await requireWritableAgent(ctx);
    // Who may run a fill, and how many are running: the same rule as every Add records fill.
    const { orgId, running, starter } = await ctx.runQuery(internal.addRecords.scope, {});
    if (running >= 3) throw new ConvexError(`${running} fills are already running. Wait for one to finish, then try again.`);
    const provider = paidProvider(args.provider);
    if (!provider) throw new ConvexError(`Unknown source "${args.provider}".`);
    const sources = await ctx.runQuery(api.paidRuns.sources, {});
    const source = sources.find(s => s.provider === provider.id);
    if (!source) throw new ConvexError("This provider needs a completed test with acceptable contacts.");
    if ((args.confirmedCreditsPerRecord !== undefined || await agentClientOf(ctx)) && args.confirmedCreditsPerRecord !== source.creditsPerRecord) {
      throw new ConvexError("Confirm the current credits per acceptable contact returned by the source from paid_sources.");
    }
    if (!marketIsNarrow(args.market)) throw new ConvexError("Pick at least one industry, company size or country.");
    // The cap has to cover at least one page's hold, or the run could never fetch anything.
    const minCap = source.minRunCapCredits;
    if (!Number.isFinite(args.capCredits) || args.capCredits < minCap) throw new ConvexError(`Set a cap of at least ${minCap} credits for ${provider.label}.`);
    const capMicro = Math.floor(args.capCredits * MICRO);
    const { spendableMicro } = await ctx.runQuery(internal.credits.balanceOf, { orgId });
    if (spendableMicro < minCap * MICRO) throw new ConvexError("Not enough credits for one page. Buy credits in Settings → Billing & usage.");
    if (capMicro > spendableMicro) throw new ConvexError(`The cap is more than your ${Math.floor(spendableMicro / MICRO).toLocaleString("en-US")} credits.`);
    const jobId = await startPopulation(
      ctx, undefined, orgId,
      [{ kind: "people", source: "paid", provider: provider.id, confirmedCreditsPerRecord: source.creditsPerRecord, market: args.market, persona: args.persona, page: 1 }],
      { title: `${provider.label}: market run`, detail: `Searching with up to ${args.capCredits.toLocaleString("en-US")} credits…` },
      { stage: true, capMicro, starter },
    );
    return { jobId };
  },
});
