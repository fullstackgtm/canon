import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { userBelongsToOrg } from "./lib";
import { importProfile, networkProfile } from "./lib/linkedin/networkValidators";
import { employerIds, publicIdentifier } from "./lib/linkedin/warmPaths";
import { queueColleagueRefresh } from "./linkedinNetworkColleagues";

const EMPLOYER_INDEX_BATCH = 8;
const EMPLOYER_INDEX_STALL_MS = 5 * 60_000;

async function indexEmployers(ctx: MutationCtx, profile: Pick<Doc<"linkedinNetworkProfiles">, "_id" | "orgId" | "publicIdentifier" | "jobs">) {
  const { orgId, publicIdentifier } = profile;
  const existing = await ctx.db.query("linkedinNetworkEmployers").withIndex("by_orgId_publicIdentifier", (q) =>
    q.eq("orgId", orgId).eq("publicIdentifier", publicIdentifier)).take(200);
  const companies = new Set(employerIds(profile));
  for (const row of existing) if (!companies.delete(row.companyId)) await ctx.db.delete(row._id);
  for (const companyId of companies) await ctx.db.insert("linkedinNetworkEmployers", { orgId, companyId, publicIdentifier });
  await ctx.db.patch(profile._id, { employersIndexed: true });
}

async function queueEmployerIndex(ctx: MutationCtx, orgId: Id<"organizations">) {
  const now = Date.now();
  const row = await ctx.db.query("linkedinNetworkColleagueIndexes").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).unique();
  if (row?.employersIndexingAt !== undefined && now - row.employersIndexingAt < EMPLOYER_INDEX_STALL_MS) return;
  if (row) await ctx.db.patch(row._id, { employersIndexingAt: now });
  else await ctx.db.insert("linkedinNetworkColleagueIndexes", { orgId, published: 0, dirty: false, employersIndexingAt: now });
  await ctx.scheduler.runAfter(0, internal.linkedinNetwork.indexEmployerBatch, { orgId, scheduleNext: true });
}

export const scheduleEmployerIndex = internalMutation({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }): Promise<void> => {
    await queueEmployerIndex(ctx, orgId);
  },
});

/** Also backfills existing histories. One transaction reads at most eight full profiles. */
export const indexEmployerBatch = internalMutation({
  args: { orgId: v.id("organizations"), scheduleNext: v.optional(v.boolean()) },
  handler: async (ctx, { orgId, scheduleNext }): Promise<{ indexed: number; hasMore: boolean }> => {
    const raw = await ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_employersIndexed", (q) =>
      q.eq("orgId", orgId).eq("employersIndexed", undefined)).take(EMPLOYER_INDEX_BATCH + 1);
    const profiles = raw.slice(0, EMPLOYER_INDEX_BATCH);
    const hasMore = raw.length > EMPLOYER_INDEX_BATCH;
    for (const profile of profiles) await indexEmployers(ctx, profile);
    if (scheduleNext ?? true) {
      const row = await ctx.db.query("linkedinNetworkColleagueIndexes").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).unique();
      if (hasMore) {
        if (row) await ctx.db.patch(row._id, { employersIndexingAt: Date.now() });
        await ctx.scheduler.runAfter(0, internal.linkedinNetwork.indexEmployerBatch, { orgId, scheduleNext: true });
      } else if (row?.employersIndexingAt !== undefined) {
        await ctx.db.patch(row._id, { employersIndexingAt: undefined });
      }
    }
    return { indexed: profiles.length, hasMore };
  },
});

export const saveProfile = internalMutation({
  args: { orgId: v.id("organizations"), profile: v.object(networkProfile) },
  handler: async (ctx, { orgId, profile }) => {
    if (profile.jobs.length > 200) throw new ConvexError("Too many jobs");
    const id = publicIdentifier(profile.publicIdentifier);
    if (!id) throw new ConvexError("Invalid LinkedIn identifier");
    const old = await ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", q => q.eq("orgId", orgId).eq("publicIdentifier", id)).unique();
    // An empty result never erases a stored history; it only marks the profile as checked.
    const kept = !profile.jobs.length && old?.jobs.length ? { jobs: old.jobs, source: old.source } : {};
    const row = { ...(old?.name ? { name: old.name } : {}), ...(old?.headline ? { headline: old.headline } : {}), ...profile, ...kept, publicIdentifier: id, orgId, fetchedAt: Date.now() };
    const idOfProfile = old?._id ?? await ctx.db.insert("linkedinNetworkProfiles", row);
    if (old) await ctx.db.replace("linkedinNetworkProfiles", old._id, row);
    await indexEmployers(ctx, { ...row, _id: idOfProfile });
  },
});
export const importBatch = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), memberIdentifier: v.string(), profiles: v.array(importProfile), edges: v.array(v.string()), reportedAt: v.number() },
  handler: async (ctx, args) => {
    const user = await ctx.db.get("users", args.userId);
    if (!user || !await userBelongsToOrg(ctx, user, args.orgId)) throw new ConvexError("Member is outside this workspace");
    const memberIdentifier = publicIdentifier(args.memberIdentifier);
    if (!memberIdentifier || args.profiles.length > 100 || args.edges.length > 200) throw new ConvexError("Invalid import batch");
    for (const p of args.profiles) {
      const id = publicIdentifier(p.publicIdentifier);
      if (!id || p.exp.length > 200) throw new ConvexError("Invalid profile");
      const month = (d: { year: number; month?: number } | null) => d && Number.isInteger(d.year) && d.year >= 1900 && d.year <= 2200 && (d.month === undefined || Number.isInteger(d.month) && d.month >= 1 && d.month <= 12) ? d.year * 12 + (d.month ?? 1) - 1 : null;
      const row = { orgId: args.orgId, publicIdentifier: id, ...(p.name ? { name: p.name } : {}), ...(p.headline ? { headline: p.headline } : {}), source: p.source, fetchedAt: Date.now(),
        jobs: p.exp.map(j => ({ cid: j.cid ?? "", co: j.co ?? "", t: j.t ?? "", ...(j.url ? { url: j.url } : {}), start: month(j.s), end: month(j.e) })) };
      const old = await ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", q => q.eq("orgId", args.orgId).eq("publicIdentifier", id)).unique();
      if (old) await ctx.db.replace("linkedinNetworkProfiles", old._id, row); else await ctx.db.insert("linkedinNetworkProfiles", row);
    }
    for (const value of new Set(args.edges)) {
      const id = publicIdentifier(value);
      if (!id || id === memberIdentifier) continue;
      const old = await ctx.db.query("linkedinNetworkEdges").withIndex("by_orgId_userId_publicIdentifier", q => q.eq("orgId", args.orgId).eq("userId", args.userId).eq("publicIdentifier", id)).unique();
      const row = { orgId: args.orgId, userId: args.userId, memberIdentifier, publicIdentifier: id, reportedAt: args.reportedAt };
      if (old) await ctx.db.replace("linkedinNetworkEdges", old._id, row); else await ctx.db.insert("linkedinNetworkEdges", row);
    }
    if (args.profiles.length) await queueEmployerIndex(ctx, args.orgId);
    await queueColleagueRefresh(ctx, args.orgId);
    return { profiles: args.profiles.length, edges: args.edges.length };
  },
});
const warmScope = { orgId: v.id("organizations") };
const profileFor = (ctx: QueryCtx, { orgId, publicIdentifier }: { orgId: Doc<"organizations">["_id"]; publicIdentifier: string }) =>
  ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", (q) => q.eq("orgId", orgId).eq("publicIdentifier", publicIdentifier)).unique();

export const profile = internalQuery({
  args: { ...warmScope, publicIdentifier: v.string() },
  handler: profileFor,
});

export const warmEmployers = internalQuery({
  args: { ...warmScope, companyIds: v.array(v.string()), candidates: v.boolean() },
  handler: (ctx, { orgId, companyIds, candidates }) => Promise.all(companyIds.slice(0, 4).map(async (companyId) => {
    const company = await ctx.db.query("linkedinNetworkCompanies").withIndex("by_orgId_companyId", (q) =>
      q.eq("orgId", orgId).eq("companyId", companyId)).unique();
    const headcount = company?.headcount ?? null;
    const people = candidates || headcount === null ? await ctx.db.query("linkedinNetworkEmployers")
      .withIndex("by_orgId_companyId_publicIdentifier", (q) => q.eq("orgId", orgId).eq("companyId", companyId)).take(501) : [];
    return { companyId, headcount, storedPeople: people.length, identifiers: candidates ? people.slice(0, 500).map((p) => p.publicIdentifier) : [] };
  })),
});

export const warmEdges = internalQuery({
  args: { ...warmScope, identifiers: v.array(v.string()) },
  handler: async (ctx, { orgId, identifiers }) => (await Promise.all(identifiers.slice(0, 8).map((identifier) =>
    ctx.db.query("linkedinNetworkEdges").withIndex("by_orgId_publicIdentifier", (q) =>
      q.eq("orgId", orgId).eq("publicIdentifier", identifier)).take(50)))).flat(),
});

export const warmProfiles = internalQuery({
  args: { ...warmScope, identifiers: v.array(v.string()) },
  handler: (ctx, { orgId, identifiers }) => Promise.all(identifiers.slice(0, 6).map(async (publicIdentifier) => {
    const profile = await profileFor(ctx, { orgId, publicIdentifier });
    return profile && {
      publicIdentifier,
      ...(profile.name ? { name: profile.name.slice(0, 300) } : {}),
      jobs: profile.jobs.map(({ cid, co, t, start, end }) => ({ cid, co: co.slice(0, 160), t: t.slice(0, 160), start, end })),
    };
  })),
});

export const warmMembers = internalQuery({
  args: { ...warmScope, userIds: v.array(v.id("users")) },
  handler: async (ctx, { orgId, userIds }) => (await Promise.all(userIds.slice(0, 100).map(async (id) => {
    const user = await ctx.db.get(id);
    return user && !user.isHidden && await userBelongsToOrg(ctx, user, orgId) ? { id, name: user.name } : null;
  }))).filter((member) => member !== null),
});
