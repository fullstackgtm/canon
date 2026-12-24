import { mergeState, saveMergeState, type MergeState } from "./lib/automaticMergeState";
import { ConvexError, v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { can } from "./lib/capabilities";
import { workspaceMembers, unrestrictedUser } from "./permissions";
import { notifyMembers } from "./lib/notifications";
import { inspectGroup } from "./lib/automaticMergeFacts";
import { checkPersonReferences } from "./lib/modules/scope";
import { checkJobReferences } from "./lib/modules/jobs";
import { personReferences } from "./lib/objects/automaticMerge";
import { settleAfterCommit } from "./associations";
import { MergeError } from "./lib/objects/associations";
import { clientFor } from "./records";
import { writeMerge } from "./recordMerges";

type Org = Doc<"organizations">;
type Run = NonNullable<MergeState["run"]>;
const day = 86_400_000;
const runArgs = { orgId: v.id("organizations"), startedAt: v.number() };
const plan = v.object({ labels: v.array(v.string()), name: v.string(), survivorId: v.string(), loserIds: v.array(v.string()) });
type Plan = typeof plan.type;
const key = (p: Pick<Plan, "survivorId" | "loserIds">) => JSON.stringify([p.survivorId, ...p.loserIds]);
const timeout = 10 * 60_000;
const later = "Waits for a later night";
/** The most people merged by themselves in seven days. */
const weekly = (people: number) => Math.min(50, Math.max(5, Math.floor(people / 50)));
const done = (run: Run, reason?: string): Run => ({ ...run, phase: "done", remaining: undefined, reason });

async function admin(ctx: QueryCtx) {
  const user = await unrestrictedUser(ctx);
  return user && can(user, "cleanup.run") && can(user, "automations.manage") ? user : null;
}

export const status = query({
  args: {},
  handler: async ctx => {
    const user = await admin(ctx);
    const org = user && await ctx.db.get(user.orgId);
    if (!org) return null;
    const { enabled, notice, run } = await mergeState(ctx, org._id);
    return { enabled, notice, run: run && { ...run, remaining: undefined } };
  },
});

export const history = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    const user = await admin(ctx);
    if (!user) throw new ConvexError("Only admins can see automatic merges.");
    const page = await ctx.db.query("recordMerges").withIndex("by_orgId_automaticAt", q =>
      q.eq("orgId", user.orgId).gt("automaticAt", undefined)).order("desc").paginate({ ...paginationOpts, numItems: Math.min(paginationOpts.numItems, 20) });
    return { ...page, page: page.page.map(m => ({ _id: m._id, mergeId: m.mergeId, survivorId: m.survivorId, rule: m.automatic?.rule, labels: m.automatic?.labels,
      losers: m.losers.map(l => ({ id: l.recordId, title: l.title })), at: m.mergedAt, undone: m.undoneAt !== undefined })) };
  },
});

export const setEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, { enabled }) => {
    const user = await admin(ctx);
    if (!user) throw new ConvexError("Only admins can change automatic merges.");
    const org = await ctx.db.get(user.orgId);
    if (!org) throw new ConvexError("Workspace unavailable.");
    const state = await mergeState(ctx, org._id);
    if (state.enabled === enabled) return;
    if (state.run && state.run.phase !== "done") state.run = done(state.run, "Switched off by an admin.");
    // The list ends here. Switched on again later, its groups would merge that night without three more days on the page.
    // The scan starts over, or it would reach them only after every other group.
    await saveMergeState(ctx, org._id, { ...state, enabled, notice: undefined, offset: undefined, resetAt: enabled ? Date.now() : state.resetAt });
  },
});

export const sweep = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db.query("organizations").withIndex("by_creation_time").paginate({ cursor: cursor ?? null, numItems: 50 });
    for (const org of page.page) if (!org.clerkDeletedAt && (await mergeState(ctx, org._id)).enabled) {
      await ctx.scheduler.runAfter(Math.floor(Math.random() * day / 4), internal.nightlyMerges.start, { orgId: org._id });
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.nightlyMerges.sweep, { cursor: page.continueCursor });
  },
});

export const start = internalMutation({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }) => {
    const org = await ctx.db.get(orgId);
    if (!org || org.clerkDeletedAt) return;
    const state = await mergeState(ctx, org._id);
    const startedAt = Date.now();
    if (!state.enabled || (state.notice && startedAt < state.notice.after) ||
        (state.run && Math.floor(state.run.startedAt / day) >= Math.floor(startedAt / day))) return;
    state.run = { startedAt, phase: "scan", merged: 0, failed: 0, skipped: 0, partial: false };
    await saveMergeState(ctx, orgId, state);
    await ctx.scheduler.runAfter(0, internal.nightlyMerges.scan, {
      orgId, startedAt, offset: state.offset, listed: state.notice?.plans.map(p => p.survivorId),
    });
    await ctx.scheduler.runAfter(timeout, internal.nightlyMerges.finish, { orgId, startedAt, reason: "The run timed out." });
  },
});

async function current(ctx: MutationCtx, orgId: Org["_id"], startedAt: number) {
  const org = await ctx.db.get(orgId);
  if (Date.now() - startedAt >= timeout) return;
  const state = await mergeState(ctx, orgId);
  const run = state?.run;
  if (!org || org.clerkDeletedAt || !state?.enabled || (state.notice && Date.now() < state.notice.after) || !run || run.startedAt !== startedAt || run.phase === "done") return;
  const transfer = await ctx.db.query("workspaceImports").withIndex("by_orgId", q => q.eq("orgId", orgId)).order("desc").first();
  if (transfer?.status === "running") {
    state.run = done(run, "Workspace import in progress.");
    await saveMergeState(ctx, orgId, state);
    return;
  }
  return { state, run };
}

async function notify(ctx: MutationCtx, orgId: Org["_id"], subject: string, message: string) {
  const admins = (await workspaceMembers(ctx, orgId)).filter(u => can(u, "automations.manage")).map(u => u.id);
  return notifyMembers(ctx, orgId, admins, { source: { kind: "module", moduleId: "core:automatic-merges" }, subject, message,
    link: "/dashboard/duplicates?object=contact" });
}

async function inspect(ctx: QueryCtx, orgId: Org["_id"], json: string) {
  try {
    return await inspectGroup(ctx, orgId, json);
  } catch (e) {
    if (e instanceof MergeError || e instanceof ConvexError) return { reason: e.message };
    throw e;
  }
}

export const candidate = internalQuery({
  args: { orgId: v.id("organizations"), json: v.string() },
  handler: async (ctx, { orgId, json }): Promise<Plan | { reason: string }> => {
    const result = await inspect(ctx, orgId, json);
    if ("reason" in result) return result;
    return { survivorId: result.survivorId, loserIds: result.loserIds, labels: result.labels, name: result.name.slice(0, 150) };
  },
});

const counts = { failed: v.number(), skipped: v.number(), lastSkip: v.optional(v.string()) };
export const admit = internalMutation({
  args: { ...runArgs, ...counts, plans: v.array(plan), people: v.number(), partial: v.boolean(), nextOffset: v.optional(v.number()) },
  handler: async (ctx, a): Promise<Plan[] | null> => {
    const active = await current(ctx, a.orgId, a.startedAt);
    if (!active || active.run.phase !== "scan") return null;
    const { state, run } = active;
    Object.assign(run, { skipped: a.skipped, failed: a.failed, partial: a.partial, lastSkip: a.lastSkip });
    const since = Math.max(Date.now() - 7 * day, state.resetAt ?? 0);
    const recent = await ctx.db.query("recordMerges").withIndex("by_orgId_undoneAt_automaticAt", q =>
      q.eq("orgId", a.orgId).eq("undoneAt", undefined).gte("automaticAt", since)).take(51);
    const limit = weekly(a.people);
    const listed = state.notice && new Set(state.notice.plans.map(key));
    const waiting = listed ? a.plans.filter(p => listed.has(key(p))) : a.plans;
    let room = limit - recent.reduce((sum, r) => sum + r.losers.length, 0);
    const plans = waiting.filter(p => {
      const fits = p.loserIds.length <= room;
      if (fits) room -= p.loserIds.length;
      return fits;
    });
    run.skipped += a.plans.length - plans.length;
    if (a.plans.length > plans.length) run.lastSkip = later;
    let reason: string | undefined;
    if (waiting.length && !plans.length) reason = `Canon merges at most ${limit} people in seven days. The next groups wait.`;
    // Nothing merges before it was on the list for three days. Admins hear of a new list at most once in seven.
    else if (!state.notice && plans.length) {
      const now = Date.now();
      const message = "Canon plans to merge exact duplicate people, three days from now at the earliest. Review the list or switch this off on Duplicates.";
      const quiet = state.noticedAt !== undefined && now - state.noticedAt < 7 * day;
      if (quiet || await notify(ctx, a.orgId, "Review automatic merges", message)) {
        state.notice = { after: now + 3 * day, plans };
        if (!quiet) state.noticedAt = now;
        reason = "Waiting for the three-day review.";
      } else reason = "No admin could receive the notice.";
    }
    if (!listed && (state.notice?.plans.length ?? 0) === waiting.length) state.offset = a.nextOffset;
    state.run = reason || !state.notice ? done(run, reason) : { ...run, phase: "merge", remaining: waiting.map(key) };
    await saveMergeState(ctx, a.orgId, state);
    return reason ? [] : plans;
  },
});

export const apply = internalMutation({
  args: { ...runArgs, json: v.string(), expected: v.string() },
  handler: async (ctx, a): Promise<string | null> => {
    const active = await current(ctx, a.orgId, a.startedAt);
    if (!active?.run.remaining?.includes(a.expected)) return "Run stopped";
    const p = await inspect(ctx, a.orgId, a.json);
    if ("reason" in p) return p.reason ?? "Incomplete group";
    if (key(p) !== a.expected) return "Survivor or group changed";
    await writeMerge(ctx, { orgId: a.orgId, object: "contact", mergeId: crypto.randomUUID(), automatic: { rule: p.rule, labels: p.labels },
      survivor: p.survivor, losers: p.losers, picks: {}, seeds: [], activityIds: [] });
    active.run.remaining = active.run.remaining.filter(k => k !== a.expected);
    active.run.merged++;
    await saveMergeState(ctx, a.orgId, active.state);
    return null;
  },
});

export const finish = internalMutation({
  args: { ...runArgs, reason: v.optional(v.string()), summary: v.optional(v.object(counts)) },
  handler: async (ctx, a) => {
    const state = await mergeState(ctx, a.orgId);
    if (!state?.run || state.run.startedAt !== a.startedAt || state.run.phase === "done") return;
    const transfer = await ctx.db.query("workspaceImports").withIndex("by_orgId", q => q.eq("orgId", a.orgId)).order("desc").first();
    const reason = a.reason ?? (Date.now() - a.startedAt >= timeout ? "The run timed out." :
      transfer?.status === "running" ? "Workspace import in progress." : undefined);
    // A list ends when one of its groups merged, or when none can merge any more: an admin merged, archived or dismissed them.
    // Errors may hide a group, but keep a list open for a week at most. Whatever is left comes up again in the next round.
    if (state.notice && state.run.phase === "merge" && !reason && (state.run.merged > 0 ||
        (!state.run.remaining?.length && !a.summary?.failed) || Date.now() > state.notice.after + 7 * day)) state.notice = undefined;
    state.run = done({ ...state.run, ...a.summary }, reason);
    await saveMergeState(ctx, a.orgId, state);
  },
});

export const referencesPage = internalQuery({
  args: { orgId: v.id("organizations"), ids: v.array(v.string()), cursor: v.union(v.string(), v.null()),
    source: v.union(v.literal("docs"), v.literal("held"), v.literal("jobs")) },
  handler: async (ctx, { orgId, ids, cursor, source }) => {
    const options = { cursor, numItems: 2000, maximumBytesRead: 4 * 1024 * 1024 };
    if (source === "docs") return checkPersonReferences(ctx, orgId, options, ids);
    if (source === "jobs") return checkJobReferences(ctx, orgId, options, ids);
    const { check, linked } = personReferences(ids);
    const { page, continueCursor, isDone } = await ctx.db.query("moduleHeldRows")
      .withIndex("by_orgId_and_moduleId", q => q.eq("orgId", orgId)).paginate(options);
    for (const held of page) check(held);
    return { linked: [...linked], continueCursor, isDone };
  },
});

async function linkedPeople(ctx: ActionCtx, orgId: Org["_id"], ids: string[], startedAt: number) {
  const found = new Set<string>();
  if (!ids.length) return found;
  for (const source of ["docs", "held", "jobs"] as const) {
    let cursor: string | null = null;
    for (;;) {
      if (Date.now() - startedAt >= timeout - 2 * 60_000) throw new ConvexError("Canon ran out of time checking module records. Nothing merged.");
      const result: { linked: string[]; isDone: boolean; continueCursor: string } =
        await ctx.runQuery(internal.nightlyMerges.referencesPage, { orgId, ids, cursor, source });
      for (const id of result.linked) found.add(id);
      if (result.isDone) break;
      cursor = result.continueCursor;
    }
  }
  return found;
}

export const scan = internalAction({
  args: { ...runArgs, offset: v.optional(v.number()), listed: v.optional(v.array(v.string())) },
  handler: async (ctx, { offset = 0, listed, ...a }): Promise<void> => {
    const api = internal.nightlyMerges;
    const client = clientFor(ctx);
    const read = client.automaticDuplicates;
    const summary = { failed: 0, skipped: 0, lastSkip: undefined as string | undefined };
    const skip = (why: string) => { summary.skipped++; summary.lastSkip = why.slice(0, 180); };
    const failure = (e: unknown) => {
      if (e instanceof ConvexError && typeof e.data === "string") skip(e.data);
      else summary.failed++;
    };
    try {
      if (!read) throw new Error("Register unavailable");
      const batch = await read(a.orgId, { mode: "scan", offset, listed });
      if (!batch || batch.unchecked) {
        await ctx.runMutation(api.finish, { ...a, reason: batch?.unchecked });
        return;
      }
      if (!Number.isSafeInteger(batch.people) || batch.people < 0 || !Number.isSafeInteger(batch.total) || batch.total < batch.groups.length) throw new Error("Register unavailable");
      type Group = typeof batch.groups[number];
      const keys = (group: Group) => group.rows.flatMap(row => row.stream ? [row.id, row.stream] : [row.id]);
      const eligible: { group: Group; plan: Plan }[] = [];
      const ids: string[] = [];
      let next = offset;
      for (const group of batch.groups) {
        try {
          // Each module page searches for all these IDs. Leave the next whole group for tomorrow.
          // An open list has at most 50 groups. All are checked, or an unchanged one could drop off it.
          const groupIds = keys(group);
          if (!listed && ids.length + groupIds.length > 400) break;
          const result = await ctx.runQuery(api.candidate, { orgId: a.orgId, json: JSON.stringify(group) });
          if ("reason" in result) skip(result.reason);
          else {
            ids.push(...groupIds);
            eligible.push({ group, plan: result });
          }
        } catch (e) { failure(e); }
        next++;
      }
      const linked = await linkedPeople(ctx, a.orgId, ids, a.startedAt).catch(e => {
        if (e instanceof ConvexError) throw e;
        throw new ConvexError("Could not check every module record. Nothing merged.");
      });
      const evidence = (group: Group) => JSON.stringify({
        ...group, linked: [...group.linked, ...keys(group).filter(id => linked.has(id))],
      });
      const plans: Plan[] = [];
      const add = (p: Plan) => {
        if (p.loserIds.length > weekly(batch.people)) skip("More copies than Canon merges in seven days");
        else plans.push(p);
      };
      for (const { group, plan } of eligible) {
        if (!keys(group).some(id => linked.has(id))) {
          add(plan);
          continue;
        }
        try {
          const result = await ctx.runQuery(api.candidate, { orgId: a.orgId, json: evidence(group) });
          if ("reason" in result) skip(result.reason);
          else add(result);
        } catch (e) { failure(e); }
      }
      const partial = !listed && next < batch.total;
      const approved: Plan[] | null = await ctx.runMutation(api.admit, {
        ...a, ...summary, plans, people: batch.people, partial, nextOffset: partial ? next : undefined,
      });
      if (!approved) return;
      for (let i = approved.length; i < plans.length; i++) skip(later);
      for (const p of approved) {
        try {
          const fresh = await read(a.orgId, { mode: "scan", ids: [p.survivorId, ...p.loserIds] });
          if (fresh?.unchecked) {
            await ctx.runMutation(api.finish, { ...a, summary, reason: fresh.unchecked });
            return;
          }
          if (!fresh || fresh.groups.length !== 1) { skip("Group changed"); continue; }
          const why = await ctx.runMutation(api.apply, { ...a, json: evidence(fresh.groups[0]), expected: key(p) });
          if (why === "Run stopped") return;
          if (why) skip(why);
          else await settleAfterCommit(ctx, client, a.orgId);
        } catch (e) { failure(e); }
      }
      await ctx.runMutation(api.finish, { ...a, summary });
    } catch (e) {
      await ctx.runMutation(api.finish, { ...a, reason: e instanceof ConvexError ? String(e.data) : "Could not read the complete register." });
    }
  },
});
