import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx, type ActionCtx } from "./_generated/server";
import { activePeopleRun, backgroundCredits, backgroundRoom, notifyCreditAdmins } from "./credits";
import { checkOf, eligible, moveKey, register, sameTarget, snapshot, type Check } from "./employmentChecks";
import { employmentResult, listedTogether, needsPast, readEmployment, ROW_LIMIT, type EmploymentPage } from "./lib/employment";
import { isBuyer } from "./lib/icpGates";
import { DAY_MS } from "./lib/spendLimits";
import { paidCallsAllowed, TregRefusal } from "./lib/treg";
import { employmentCount, employmentPage } from "./lib/providers/enrich";
import { dealOfStream } from "./dealCommittee";
import { buyers, nightlyCaller } from "./nightlyEmails";
import { callerClient, type ActionCaller } from "./records";
import { tregSet } from "./lib/providers/key";

const run = { orgId: v.id("organizations"), startedAt: v.number() };
const position = v.object({
  ...run, group: v.number(), cursor: v.union(v.string(), v.null()), shared: v.optional(v.boolean()), failed: v.optional(v.boolean()),
});
type Position = Infer<typeof position>;
type Run = NonNullable<Doc<"organizations">["nightlyPeopleRun"]>;
const due = (check: Check | null) => !check || Date.now() - check.at >= (check.phase === "done" ? 30 : 7) * DAY_MS;
// One shared current page + 10 people × 2 individual pages at $0.019 each = $0.399 per workspace per night.
const LIMIT = 10;
const night = (t: number) => Math.floor(t / DAY_MS);

export const sweep = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db.query("organizations").withIndex("by_nightlyPeopleOwner", q => q.gt("nightlyPeopleOwner", undefined))
      .paginate({ cursor: cursor ?? null, numItems: 50 });
    for (const org of page.page) await ctx.scheduler.runAfter(Math.floor(Math.random() * 6 * 3600_000), internal.nightlyPeople.start, { orgId: org._id });
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.nightlyPeople.sweep, { cursor: page.continueCursor });
  },
});

async function stop(ctx: MutationCtx, orgId: Position["orgId"], state: Run, reason: string) {
  if (!state.stopped && !state.reason) await ctx.db.patch(orgId, { nightlyPeopleRun: { ...state, stopped: true, reason } });
  return null;
}

async function owner(ctx: MutationCtx, org: Doc<"organizations">, state: Run) {
  if (!activePeopleRun(state, Date.now())) return stop(ctx, org._id, state, "The run timed out.");
  if (!org.nightlyPeopleOwner || org.clerkDeletedAt) return stop(ctx, org._id, state, "Job checks are off.");
  if (!paidCallsAllowed()) return stop(ctx, org._id, state, "Paid searches are turned off.");
  if (!(await tregSet(ctx, org._id))) return stop(ctx, org._id, state, "The search provider is not connected.");
  const caller = await nightlyCaller(ctx, org, org.nightlyPeopleOwner);
  if (!caller) {
    const reason = "The member who turned this on lost billing or contact access.";
    await ctx.db.patch(org._id, { nightlyPeopleOwner: undefined });
    await notifyCreditAdmins(ctx, org._id, "Nightly people checks turned off", reason);
    return stop(ctx, org._id, state, reason);
  }
  if (Date.now() - (org.memberVisitAt ?? 0) > 14 * DAY_MS) return stop(ctx, org._id, state, "No workspace visits in the last 14 days.");
  const transfer = await ctx.db.query("workspaceImports").withIndex("by_orgId", q => q.eq("orgId", org._id)).order("desc").first();
  return transfer?.status === "running" ? stop(ctx, org._id, state, "Workspace import in progress.") : caller;
}

export const start = internalMutation({
  args: { orgId: run.orgId },
  handler: async (ctx, { orgId }) => {
    const org = await ctx.db.get(orgId);
    const startedAt = Date.now();
    if (!org?.nightlyPeopleOwner || org.clerkDeletedAt || (org.nightlyPeopleRun && night(org.nightlyPeopleRun.startedAt) === night(startedAt))) return;
    const state = { startedAt, attempts: 0, completed: 0 };
    if (!await owner(ctx, org, state)) return;
    await ctx.db.patch(orgId, { nightlyPeopleRun: state });
    await ctx.scheduler.runAfter(3600_000, internal.nightlyPeople.finish, { orgId, startedAt, reason: "The run timed out." });
    await ctx.scheduler.runAfter(0, internal.nightlyPeople.scan, { orgId, startedAt, group: 0, cursor: null });
  },
});

export const finish = internalMutation({
  args: { ...run, reason: v.string() },
  handler: async (ctx, { orgId, startedAt, reason }) => {
    const state = (await ctx.db.get(orgId))?.nightlyPeopleRun;
    if (state?.startedAt === startedAt) await stop(ctx, orgId, state, reason);
  },
});

const advance = v.union(
  v.object({ step: v.literal("current") }),
  v.object({ step: v.literal("verify"), at: v.number() }),
  v.object({ step: v.literal("past"), at: v.number() }),
  v.object({ step: v.literal("done"), at: v.number(), rows: v.boolean(), result: employmentResult }),
);

export const admit = internalMutation({
  args: { ...run, row: register, next: advance },
  handler: async (ctx, { orgId, startedAt, row, next }): Promise<Check | "skip" | null> => {
    const org = await ctx.db.get(orgId), state = org?.nightlyPeopleRun;
    if (!org || state?.startedAt !== startedAt) return null;
    if (next.step === "current" && state.attempts >= LIMIT) return stop(ctx, orgId, state, "Reached the nightly limit.");
    const caller = await owner(ctx, org, state);
    if (!caller) return null;
    const prior = await checkOf(ctx, orgId, row.contactId);
    const target = await eligible(ctx, orgId, row, caller.access, next.step === "done" ? next.result : undefined);
    if (!target) return "skip";
    if (next.step === "current") {
      if (!due(prior)) return "skip";
      const reason = await backgroundCredits(ctx, orgId, "people", 1);
      if (reason) return stop(ctx, orgId, state, reason);
      const data = { orgId, ...target, at: Date.now(), phase: next.step, dismissed: prior?.dismissed ?? [] };
      if (prior) await ctx.db.replace(prior._id, data);
      const id = prior?._id ?? await ctx.db.insert("employmentChecks", data);
      await ctx.db.patch(orgId, { nightlyPeopleRun: { ...state, attempts: state.attempts + 1 } });
      return ctx.db.get(id);
    }
    if (!prior || prior.at !== next.at || prior.at < startedAt || prior.phase === "done" || !sameTarget(prior, target)) return "skip";
    if (next.step === "past" && prior.phase !== "current") return "skip";
    const charge = next.step === "done" && next.rows ? { ref: `employment:${prior._id}:${prior.at}`, note: "Nightly job check" } : undefined;
    const reason = await backgroundCredits(ctx, orgId, "people", 1, charge);
    if (reason) return stop(ctx, orgId, state, reason);
    if (next.step === "verify") return prior;
    if (next.step === "past") await ctx.db.patch(prior._id, { phase: "past" });
    else {
      await ctx.db.patch(orgId, { nightlyPeopleRun: { ...state, completed: (state.completed ?? 0) + 1 } });
      const result = target.result!;
      const dismissed = result.kind === "moved" && prior.dismissed.includes(moveKey(prior, result));
      await ctx.db.patch(prior._id, { phase: "done", result, decision: dismissed ? "dismissed" : undefined });
    }
    return prior;
  },
});

export const inputs = internalMutation({
  args: position,
  handler: async (ctx, { orgId, startedAt, group, failed }) => {
    const org = await ctx.db.get(orgId), state = org?.nightlyPeopleRun;
    if (!org || state?.startedAt !== startedAt) return null;
    const caller = await owner(ctx, org, state);
    if (!caller) return null;
    const room = await backgroundRoom(ctx, org, "people");
    if (room.remaining < 1) return stop(ctx, orgId, state, room.reason);
    if (state.attempts >= LIMIT) return stop(ctx, orgId, state, failed ? "Reached the nightly limit. Some checks could not finish." : "Reached the nightly limit.");
    return { caller, remaining: Math.min(room.remaining, LIMIT - state.attempts), rules: group === 4 ? await buyers(ctx, orgId) : null };
  },
});

type Page = { ids: string[]; cursor: string | null };
export const candidates = internalQuery({
  args: position,
  handler: async (ctx, { orgId, group, cursor }): Promise<Page> => {
    const opts = { cursor, numItems: 50 };
    const people = new Map<string, number>();
    let page;
    if (group === 0) {
      const bounces = await ctx.db.query("observations").withIndex("by_orgId_hardBounce_observedAt", q =>
        q.eq("orgId", orgId).eq("body.event.hardBounce", true)).order("desc").paginate(opts);
      for (const b of bounces.page) {
        if (b.subject.object === "contact" && b.body.type === "email" && b.body.event.kind === "received" && b.body.event.reply === "bounce") {
          const id = b.subject.contactId;
          people.set(id, Math.max(people.get(id) ?? 0, b.occurredAt ?? b.observedAt));
        }
      }
      page = bounces;
    } else if (group === 1) {
      const links = await ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", q =>
        q.eq("orgId", orgId).eq("association", "deal_contact")).paginate(opts);
      for (const e of links.page) {
        const deal = e.active && await dealOfStream(ctx, orgId, e.fromId);
        if (deal && !deal.isClosed && deal.archivedAt === undefined) people.set(e.toId, Infinity);
      }
      page = links;
    } else if (group === 2) {
      const active = await ctx.db.query("sequenceEnrollments").withIndex("by_orgId_and_contactId_and_state", q => q.eq("orgId", orgId)).paginate(opts);
      for (const e of active.page) if (e.state === "active") people.set(e.contactId, Infinity);
      page = active;
    } else {
      const active = await ctx.db.query("linkedinEnrollments").withIndex("by_orgId_and_contactId", q => q.eq("orgId", orgId)).paginate(opts);
      for (const e of active.page) if (["queued", "invited", "connected"].includes(e.state)) people.set(e.contactId, Infinity);
      page = active;
    }
    const ids = [];
    for (const [id, since] of people) {
      const prior = await checkOf(ctx, orgId, id);
      if (due(prior) && (prior?.phase !== "done" || prior.at < since)) ids.push(id);
    }
    return { ids, cursor: page.isDone ? null : page.continueCursor };
  },
});

async function scanPage(ctx: ActionCtx, args: Position, caller: ActionCaller, rules: Awaited<ReturnType<typeof buyers>>): Promise<Page> {
  if (args.group === 4) {
    if (!rules?.length) return { ids: [], cursor: null };
    const contacts = await callerClient(ctx, caller).listRegister(args.orgId, "contact", {
      filter: [{ field: "accountIcpIds", op: "hasAny", value: rules.map(r => r.key) }],
      sort: { field: "accountFit", dir: "desc" }, cursor: args.cursor ?? undefined, limit: 50, skipCount: true,
    });
    const ids = contacts.rows.filter(r => {
      const keys = r.values.accountIcpIds;
      return r.values.linkedinUrl && Array.isArray(keys) && rules.some(rule => keys.includes(rule.key) && isBuyer(String(r.values.title ?? ""), rule.buyer));
    }).map(r => r.id);
    return { ids, cursor: contacts.nextCursor };
  }
  return ctx.runQuery(internal.nightlyPeople.candidates, args);
}

export const scan = internalAction({
  args: position,
  handler: async (ctx, args): Promise<void> => {
    const { orgId, startedAt } = args;
    const stopped = new Error("Job checks stopped");
    let failed = args.failed;
    try {
      const inputs = await ctx.runMutation(internal.nightlyPeople.inputs, args);
      if (!inputs) return;
      const { caller, rules, remaining } = inputs;
      const page = await scanPage(ctx, args, caller, rules);
      const step = async (id: string, next: Infer<typeof advance>) => {
        try {
          const row = await snapshot(ctx, caller, id);
          if (!row) return;
          const result = await ctx.runMutation(internal.nightlyPeople.admit, { orgId, startedAt, row, next });
          if (!result) throw stopped;
          if (result !== "skip") return result;
        } catch (error) {
          if (error === stopped) throw error;
          console.warn("Job check failed", { orgId, id });
          failed = true;
        }
      };
      const people: Check[] = [];
      for (const id of page.ids) {
        const target = await step(id, { step: "current" });
        if (target) people.push(target);
        if (people.length === remaining) break;
      }
      const search = async (group: Check[], past: boolean): Promise<EmploymentPage | undefined> => {
        try {
          const total = await employmentCount(ctx, orgId, group, past);
          if (!total || total > ROW_LIMIT) return { leads: [], total };
          for (const target of group) {
            if (!await step(target.contactId, { step: "verify", at: target.at })) return;
          }
          return await employmentPage(ctx, orgId, group, past);
        } catch (error) {
          if (error === stopped || error instanceof TregRefusal) throw error;
          console.warn("Job search failed", { orgId, error });
          if (group.length === 1) failed = true;
        }
      };
      const share = !args.shared && people.length > 1;
      const listings = share ? await search(people, false) : undefined;
      const individual: Check[] = [];
      for (const target of people) {
        if (listings && listedTogether(target, listings)) await step(target.contactId, { step: "done", at: target.at, rows: true, result: { kind: "listed" } });
        else individual.push(target);
      }
      for (const target of individual) {
        const { contactId, at } = target;
        if (people.length > 1 && !await step(contactId, { step: "verify", at })) continue;
        const first = await search([target], false);
        if (!first) continue;
        let second;
        if (needsPast(target, first)) {
          if (!await step(contactId, { step: "past", at })) continue;
          second = await search([target], true);
          if (!second) continue;
        }
        await step(contactId, { step: "done", at, rows: !!(first.leads.length || second?.leads.length), result: readEmployment(target, first, second) });
      }
      const repeat = people.length === remaining;
      if (repeat || page.cursor || args.group < 4) {
        await ctx.scheduler.runAfter(0, internal.nightlyPeople.scan, {
          ...args, shared: args.shared || share, failed, group: repeat || page.cursor ? args.group : args.group + 1, cursor: repeat ? args.cursor : page.cursor,
        });
        return;
      }
      await ctx.runMutation(internal.nightlyPeople.finish, { orgId, startedAt, reason: failed ? "Some checks could not finish." : "No more eligible people tonight." });
    } catch (error) {
      if (error === stopped) return;
      const refused = error instanceof TregRefusal;
      console.warn("Nightly job checks stopped", { orgId, error: refused ? error.code : error });
      await ctx.runMutation(internal.nightlyPeople.finish, { orgId, startedAt, reason: refused ? "The provider declined the search." : "The checks could not finish." });
    }
  },
});
