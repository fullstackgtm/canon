import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requireUser, userBelongsToOrg } from "./lib";
import { colleagueCompanyCounts, countColleagueCompanies, hasColleagueEvidence, strongestColleague } from "./lib/linkedin/networkColleagues";
import { monthNow } from "./lib/linkedin/warmPaths";
import { requireUnrestricted, workspaceMembers } from "./permissions";

const BUILD_PAGE = 8; // Each job-history document can be up to 1 MiB.
const RESULT_PAGE = 6; // Each result can recheck two histories, plus its edge and member.

const indexFor = (ctx: QueryCtx, orgId: Id<"organizations">) =>
  ctx.db.query("linkedinNetworkColleagueIndexes").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).unique();

const edgesFor = (ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">, after = "") =>
  ctx.db.query("linkedinNetworkEdges").withIndex("by_orgId_userId_publicIdentifier", (q) => q.eq("orgId", orgId).eq("userId", userId).gt("publicIdentifier", after));

const profileFor = (ctx: QueryCtx, orgId: Id<"organizations">, identifier: string) =>
  ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", (q) => q.eq("orgId", orgId).eq("publicIdentifier", identifier)).unique();

// A build whose steps stopped (a scheduled mutation that threw is never retried) is restarted after this.
const BUILD_STALL_MS = 5 * 60_000;
const stalled = (row: { building?: number; heartbeatAt?: number }) => row.building !== undefined && (row.heartbeatAt ?? 0) < Date.now() - BUILD_STALL_MS;

export async function queueColleagueRefresh(ctx: MutationCtx, orgId: Id<"organizations">) {
  const row = await indexFor(ctx, orgId);
  if (row?.building !== undefined && !stalled(row)) {
    if (!row.dirty) await ctx.db.patch(row._id, { dirty: true });
    return;
  }
  // A new generation number orphans any stalled chain; prune removes its rows once a newer generation publishes.
  const building = Math.max(row?.published ?? 0, row?.building ?? 0) + 1;
  const indexId = row
    ? row._id
    : await ctx.db.insert("linkedinNetworkColleagueIndexes", { orgId, published: 0, building, dirty: false });
  if (row) await ctx.db.patch(indexId, { building, dirty: false, heartbeatAt: Date.now() });
  else await ctx.db.patch(indexId, { heartbeatAt: Date.now() });
  await ctx.scheduler.runAfter(0, internal.linkedinNetworkColleagues.rebuild, { indexId, generation: building, month: monthNow(Date.now()) });
}

export const summary = query({
  args: {},
  handler: async (ctx) => {
    const { orgId } = await requireUser(ctx);
    const [index, members] = await Promise.all([indexFor(ctx, orgId), workspaceMembers(ctx, orgId)]);
    const mapped = await Promise.all(members.map(async ({ id, name }) => {
      const map = await ctx.db.query("linkedinNetworkMaps").withIndex("by_orgId_userId", (q) => q.eq("orgId", orgId).eq("userId", id)).unique();
      if (map?.mappedAt !== undefined || map?.phase === "done" || await edgesFor(ctx, orgId, id).first()) return { userId: id, name };
      return null;
    }));
    return { totalMembers: members.length, mappedMembers: mapped.filter((member) => member !== null), generation: index?.published ?? 0, indexing: index?.building !== undefined };
  },
});

export const ensureIndexed = mutation({
  args: {},
  handler: async (ctx) => {
    const { orgId } = await requireUser(ctx);
    const row = await indexFor(ctx, orgId);
    if (!row || stalled(row)) {
      await requireUnrestricted(ctx, "indexing colleagues across the workspace");
      await queueColleagueRefresh(ctx, orgId);
    }
  },
});

export const list = query({
  args: { generation: v.number(), memberId: v.optional(v.id("users")), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { generation, memberId, paginationOpts }) => {
    const { orgId } = await requireUser(ctx);
    const row = await indexFor(ctx, orgId);
    if (!row?.published || generation !== row.published) return { page: [], continueCursor: "", isDone: true };
    const table = ctx.db.query("linkedinNetworkColleagues");
    const ranked = memberId
      ? table.withIndex("by_orgId_generation_userId_score", (q) => q.eq("orgId", orgId).eq("generation", generation).eq("userId", memberId))
      : table.withIndex("by_orgId_generation_score", (q) => q.eq("orgId", orgId).eq("generation", generation));
    const requested = paginationOpts.numItems;
    const result = await ranked.order("desc").paginate({
      ...paginationOpts,
      numItems: Number.isSafeInteger(requested) ? Math.min(RESULT_PAGE, Math.max(1, requested)) : RESULT_PAGE,
      maximumRowsRead: RESULT_PAGE,
    });
    // Re-check authorization and shared-job evidence even while a newer generation is building.
    const members = new Map<Id<"users">, Promise<string | null>>();
    const profiles = new Map<string, ReturnType<typeof profileFor>>();
    const profile = (identifier: string) => {
      let found = profiles.get(identifier);
      if (!found) {
        found = profileFor(ctx, orgId, identifier);
        profiles.set(identifier, found);
      }
      return found;
    };
    const month = monthNow(Date.now());
    const page = await Promise.all(result.page.map(async (colleague) => {
      const { userId, publicIdentifier } = colleague;
      let member = members.get(userId);
      if (!member) {
        member = (async () => {
          const user = await ctx.db.get(userId);
          return user && !user.isHidden && await userBelongsToOrg(ctx, user, orgId) ? user.name : null;
        })();
        members.set(userId, member);
      }
      const memberName = await member;
      if (memberName === null) return null;
      const edge = await ctx.db.query("linkedinNetworkEdges").withIndex("by_orgId_userId_publicIdentifier", (q) =>
        q.eq("orgId", orgId).eq("userId", userId).eq("publicIdentifier", publicIdentifier)).unique();
      if (edge?.memberIdentifier !== colleague.memberIdentifier) return null;
      const [owner, person] = await Promise.all([profile(edge.memberIdentifier), profile(publicIdentifier)]);
      if (!owner || !person || !hasColleagueEvidence(owner, person, colleague, month)) return null;
      const { _id, name, companyId, company, months, score } = colleague;
      return { id: _id, publicIdentifier, name, memberId: userId, memberName, companyId, company, months, score };
    }));
    return { ...result, page: page.filter((colleague) => colleague !== null) };
  },
});

const companiesFor = (ctx: QueryCtx, orgId: Id<"organizations">, companyId: string) =>
  ctx.db.query("linkedinNetworkCompanies").withIndex("by_orgId_companyId", (q) => q.eq("orgId", orgId).eq("companyId", companyId)).unique();

const memberWork = {
  userId: v.id("users"), memberIdentifier: v.string(), after: v.string(),
  counts: v.array(v.object({ companyId: v.string(), people: v.number() })),
  headcounts: v.array(v.object({ companyId: v.string(), people: v.number() })),
};

export const rebuild = internalMutation({
  args: {
    indexId: v.id("linkedinNetworkColleagueIndexes"), generation: v.number(), month: v.number(),
    remaining: v.optional(v.array(v.id("users"))),
    work: v.optional(v.object({ ...memberWork, phase: v.union(v.literal("count"), v.literal("score")) })),
  },
  handler: async (ctx, args) => {
    const index = await ctx.db.get(args.indexId);
    if (!index || index.building !== args.generation) return;
    await ctx.db.patch(index._id, { heartbeatAt: Date.now() });
    const { orgId } = index;
    const remaining = args.remaining ?? (await workspaceMembers(ctx, orgId)).map((member) => member.id);
    const next = (work: typeof args.work, rest = remaining) =>
      ctx.scheduler.runAfter(0, internal.linkedinNetworkColleagues.rebuild, { ...args, remaining: rest, work });
    const work = args.work;
    if (!work) {
      const [userId, ...rest] = remaining;
      if (userId) {
        const anchor = await edgesFor(ctx, orgId, userId).first();
        const member = anchor && await profileFor(ctx, orgId, anchor.memberIdentifier);
        if (!member?.jobs.length) { await next(undefined, rest); return; }
        const companies = await Promise.all(colleagueCompanyCounts(member).map(async ({ companyId }) => ({
          companyId, people: (await companiesFor(ctx, orgId, companyId))?.headcount ?? 0,
        })));
        const counts = companies.filter((company) => company.people <= 0).map(({ companyId }) => ({ companyId, people: 0 }));
        const headcounts = companies.filter((company) => company.people > 0);
        await next({
          phase: counts.length ? "count" : "score", userId, memberIdentifier: member.publicIdentifier, after: "", counts, headcounts,
        }, rest);
        return;
      }
      if (index.dirty) {
        const generation = args.generation + 1;
        await ctx.db.patch(index._id, { building: generation, dirty: false });
        await ctx.scheduler.runAfter(0, internal.linkedinNetworkColleagues.rebuild, { indexId: index._id, generation, month: args.month });
        return;
      }
      await ctx.db.patch(index._id, { published: args.generation, building: undefined });
      await ctx.scheduler.runAfter(0, internal.linkedinNetworkColleagues.prune, { orgId, before: args.generation });
      return;
    }
    if (work.phase === "count") {
      const profiles = await ctx.db.query("linkedinNetworkProfiles").withIndex("by_orgId_publicIdentifier", (q) =>
        q.eq("orgId", orgId).gt("publicIdentifier", work.after)).take(BUILD_PAGE);
      const counts = countColleagueCompanies(work.counts, profiles);
      await next(profiles.length === BUILD_PAGE
        ? { ...work, after: profiles[BUILD_PAGE - 1].publicIdentifier, counts }
        : { ...work, phase: "score", after: "", counts });
      return;
    }
    const member = await profileFor(ctx, orgId, work.memberIdentifier);
    if (!member) { await next(undefined); return; }
    const sizes = new Map(work.counts.map(({ companyId, people }) => [companyId, Math.max(1, people)]));
    const headcounts = new Map(work.headcounts.map(({ companyId, people }) => [companyId, people]));
    const edges = await edgesFor(ctx, orgId, work.userId, work.after).take(BUILD_PAGE);
    for (const edge of edges) {
      if (edge.memberIdentifier !== work.memberIdentifier) continue;
      const person = await profileFor(ctx, orgId, edge.publicIdentifier);
      if (!person) continue;
      const evidence = strongestColleague(member, person, sizes, args.month, headcounts);
      if (evidence) {
        await ctx.db.insert("linkedinNetworkColleagues", {
          orgId, generation: args.generation, userId: work.userId,
          memberIdentifier: work.memberIdentifier, publicIdentifier: person.publicIdentifier,
          name: (person.name ?? person.publicIdentifier).slice(0, 300),
          ...evidence, company: evidence.company.slice(0, 300),
        });
      }
    }
    await next(edges.length === BUILD_PAGE ? { ...work, after: edges[BUILD_PAGE - 1].publicIdentifier } : undefined);
  },
});

export const prune = internalMutation({
  args: { orgId: v.id("organizations"), before: v.number() },
  handler: async (ctx, args) => {
    const rows = await ctx.db.query("linkedinNetworkColleagues").withIndex("by_orgId_generation_score", (q) =>
      q.eq("orgId", args.orgId).lt("generation", args.before)).take(100);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === 100) await ctx.scheduler.runAfter(0, internal.linkedinNetworkColleagues.prune, args);
  },
});
