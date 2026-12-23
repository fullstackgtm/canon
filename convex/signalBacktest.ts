/**
 * Signal backtest over the workspace's closed deals and its signal ledger (docs/signal-backtest.md). Read-only.
 * The rules live in lib/signalBacktest.ts.
 */
import { action, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, requireCap } from "./lib";
import { accessFor, unrestrictedUser } from "./permissions";
import { principalClient } from "./records";
import { rowsById } from "./associations";
import type { Access } from "./lib/access";
import { normalizeDomain } from "./lib/canon/identity";
import {
  backtest, dealOpenedAt, DEFAULT_STRONG, DEFAULT_WINDOW_DAYS, isSignalClass, signalClass, suggestedStrong,
  type BacktestDeal, type BacktestResult, type BacktestSighting, type SignalClass, type SignalSource,
} from "./lib/signalBacktest";

const DEAL_CAP = 4000;
const DOMAIN_CAP = 600;
const OBSERVATIONS_PER_DOMAIN = 300;
const COMPANY_LOOKUP_CHUNK = 200;

const SOURCES = new Set<SignalSource>(["job", "site", "blog"]);

type PreparedDeal = Omit<BacktestDeal, "domain"> & { domain: string | null; companyId: string | null };

/** The workspace's deals as the backtest reads them; a deal linked only by `companyId` has its domain resolved after. */
export const prepare = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await unrestrictedUser(ctx);
    if (!user) return null;
    const dealRows = await ctx.db.query("deals")
      .withIndex("by_orgId_archivedAt", (q) => q.eq("orgId", user.orgId).eq("archivedAt", undefined))
      .take(DEAL_CAP + 1);
    const rows = dealRows.slice(0, DEAL_CAP);
    const accountIds = [...new Set(rows.flatMap((d) => (d.accountId ? [d.accountId] : [])))];
    const accounts = new Map<Id<"crmAccounts">, Doc<"crmAccounts"> | null>();
    await Promise.all(accountIds.map(async (id) => accounts.set(id, await ctx.db.get(id))));
    const deals: PreparedDeal[] = rows.map((d) => ({
      id: d._id,
      accountKey: d.companyId ?? d.accountId ?? d._id,
      domain: d.accountId ? domainOf(accounts.get(d.accountId)?.domain) : null,
      companyId: d.companyId ?? null,
      dealType: d.dealType,
      isClosed: d.isClosed,
      isWon: d.isWon,
      openedAt: dealOpenedAt(d.rawData, d.createdAt),
      closedAt: d.closedAt ?? (Date.parse(d.closeDate) || d.updatedAt),
    }));
    return { orgId: user.orgId, access: await accessFor(ctx, user), deals, dealsTruncated: dealRows.length > DEAL_CAP };
  },
});

/**
 * Each domain's signal observations. A domain with more history than the cap returns none and is listed as
 * incomplete, so its signals read unknown instead of a partial read passing for absence.
 */
export const sightingsFor = internalQuery({
  args: { orgId: v.id("organizations"), domains: v.array(v.string()) },
  handler: async (ctx, args) => {
    const sightings: BacktestSighting[] = [];
    const incomplete: string[] = [];
    await Promise.all(args.domains.map(async (domain) => {
      const rows = await ctx.db.query("observations")
        .withIndex("by_orgId_subjectDomain_observedAt", (q) => q.eq("orgId", args.orgId).eq("subject.domain", domain))
        .take(OBSERVATIONS_PER_DOMAIN + 1);
      if (rows.length > OBSERVATIONS_PER_DOMAIN) { incomplete.push(domain); return; }
      for (const row of rows) {
        const body = row.body;
        if (body.type !== "signal_seen" && body.type !== "signal_gone") continue;
        const source = body.key.slice(0, body.key.indexOf(":")) as SignalSource;
        if (!SOURCES.has(source)) continue;
        sightings.push({
          domain,
          source,
          signalClass: body.type === "signal_seen" ? signalClass(body.signal.bucket, body.signal.trigger) : null,
          at: row.occurredAt ?? row.observedAt,
          seenAt: row.observedAt,
        });
      }
    }));
    return { sightings, incomplete };
  },
});

export type BacktestRun = BacktestResult & {
  suggestedStrong: SignalClass[];
  truncated: { deals: boolean; domains: boolean; observations: number };
};

export const run = action({
  args: { windowDays: v.optional(v.number()) },
  handler: async (ctx, args): Promise<BacktestRun | null> => {
    const prepared: { orgId: Id<"organizations">; access: Access; deals: PreparedDeal[]; dealsTruncated: boolean } | null =
      await ctx.runQuery(internal.signalBacktest.prepare, {});
    if (!prepared) return null;
    const windowDays = Math.min(365, Math.max(7, Math.round(args.windowDays ?? DEFAULT_WINDOW_DAYS)));
    const comparable = (d: PreparedDeal) => d.isClosed && d.dealType === "new_business";

    // Today's deals link their company by `companyId`; its domain lives in the register.
    const missing = [...new Set(prepared.deals.filter((d) => comparable(d) && !d.domain && d.companyId).map((d) => d.companyId!))];
    const companyDomain = new Map<string, string | null>();
    if (missing.length) {
      const client = principalClient(ctx, prepared.orgId, [prepared.access]);
      for (let i = 0; i < missing.length; i += COMPANY_LOOKUP_CHUNK) {
        const rows = await rowsById(client, prepared.orgId, "account", missing.slice(i, i + COMPANY_LOOKUP_CHUNK));
        for (const [id, row] of rows) {
          const value = row.values.domain;
          companyDomain.set(id, typeof value === "string" ? domainOf(value) : null);
        }
      }
    }
    const deals: BacktestDeal[] = prepared.deals.map(({ companyId, ...d }) =>
      ({ ...d, domain: d.domain ?? (companyId ? companyDomain.get(companyId) ?? null : null) }));

    const domains = [...new Set(deals.filter((d) => comparable({ ...d, companyId: null }) && d.domain).map((d) => d.domain!))];
    const { sightings, incomplete }: { sightings: BacktestSighting[]; incomplete: string[] } =
      await ctx.runQuery(internal.signalBacktest.sightingsFor, { orgId: prepared.orgId, domains: domains.slice(0, DOMAIN_CAP) });
    const result = backtest(deals, sightings, windowDays);
    return {
      ...result,
      suggestedStrong: suggestedStrong(result),
      truncated: { deals: prepared.dealsTruncated, domains: domains.length > DOMAIN_CAP, observations: incomplete.length },
    };
  },
});

/** The workspace's strong signal classes, or the default hypothesis when nobody has decided. A workspace setting: any member reads it. */
export const strong = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return { classes: DEFAULT_STRONG, decided: false };
    const row = await ctx.db.query("signalPriorities").withIndex("by_orgId", (q) => q.eq("orgId", user.orgId)).unique();
    return row ? { classes: row.strongClasses.filter(isSignalClass), decided: true, decidedAt: row.decidedAt } : { classes: DEFAULT_STRONG, decided: false };
  },
});

export const setStrong = mutation({
  args: { classes: v.array(v.string()) },
  handler: async (ctx, args) => {
    const user = await requireCap(ctx, "strategy.edit");
    const classes = [...new Set(args.classes)];
    if (!classes.every(isSignalClass)) throw new ConvexError("Unknown signal class");
    const row = await ctx.db.query("signalPriorities").withIndex("by_orgId", (q) => q.eq("orgId", user.orgId)).unique();
    const doc = { strongClasses: classes, decidedBy: user._id, decidedAt: Date.now() };
    if (row) await ctx.db.patch(row._id, doc);
    else await ctx.db.insert("signalPriorities", { orgId: user.orgId, ...doc });
    return null;
  },
});

function domainOf(domain: string | undefined): string | null {
  const d = domain ? normalizeDomain(domain) : "";
  return d ? d : null;
}
