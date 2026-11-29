import { ConvexError, v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { internalMutation, internalQuery } from "./_generated/server";
import { userBelongsToOrg } from "./lib";
import { importProfile, networkProfile } from "./lib/linkedin/networkValidators";
import { publicIdentifier } from "./lib/linkedin/warmPaths";
import { queueColleagueRefresh } from "./linkedinNetworkColleagues";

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
    if (old) await ctx.db.replace("linkedinNetworkProfiles", old._id, row);
    else await ctx.db.insert("linkedinNetworkProfiles", row);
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
    await queueColleagueRefresh(ctx, args.orgId);
    return { profiles: args.profiles.length, edges: args.edges.length };
  },
});
export const profilesPage = internalQuery({
  args: { orgId: v.id("organizations"), paginationOpts: paginationOptsValidator },
  handler: (ctx, a) => ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", q => q.eq("orgId", a.orgId)).paginate(a.paginationOpts),
});
export const edgesPage = internalQuery({
  args: { orgId: v.id("organizations"), paginationOpts: paginationOptsValidator },
  handler: (ctx, a) => ctx.db.query("linkedinNetworkEdges").withIndex("by_orgId_userId_publicIdentifier", q => q.eq("orgId", a.orgId)).paginate(a.paginationOpts),
});
export const member = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users") },
  handler: async (ctx, a) => {
    const user = await ctx.db.get("users", a.userId);
    return user && await userBelongsToOrg(ctx, user, a.orgId) ? user.name : null;
  },
});
export const profile = internalQuery({
  args: { orgId: v.id("organizations"), publicIdentifier: v.string() },
  handler: (ctx, a) => ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", q => q.eq("orgId", a.orgId).eq("publicIdentifier", a.publicIdentifier)).unique(),
});
