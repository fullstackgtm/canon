import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx, type ActionCtx } from "./_generated/server";
import { backgroundCredits, notifyCreditAdmins } from "./credits";
import { checkOf, eligible, moveKey, register, sameTarget, snapshot, type Check } from "./employmentChecks";
import { employmentResult, needsPast, readEmployment } from "./lib/employment";
import { splitFullName } from "./lib/emailFinder";
import { isBuyer } from "./lib/icpGates";
import { DAY_MS } from "./lib/spendLimits";
import { paidCallsAllowed } from "./lib/treg";
import { tregKey } from "./lib/providers/treg";
import { employmentPage } from "./lib/providers/enrich";
import { dealOfStream } from "./dealCommittee";
import { buyers, nightlyCaller } from "./nightlyEmails";
import { callerClient, type ActionCaller } from "./records";

const run = { orgId: v.id("organizations"), startedAt: v.number() };
const position = v.object({ ...run, group: v.number(), cursor: v.union(v.string(), v.null()) });
type Position = Infer<typeof position>;
const ready = () => paidCallsAllowed() && !!tregKey("people.search");
const due = (check: Check | null) => !check || Date.now() - check.at >= 30 * DAY_MS;
const night = (t: number) => Math.floor(t / DAY_MS);

export const sweep = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, { cursor }) => {
    if (!ready()) return;
    const page = await ctx.db.query("organizations").withIndex("by_nightlyPeopleOwner", q => q.gt("nightlyPeopleOwner", undefined))
      .paginate({ cursor: cursor ?? null, numItems: 50 });
    for (const org of page.page) await ctx.scheduler.runAfter(Math.floor(Math.random() * 6 * 3600_000), internal.nightlyPeople.start, { orgId: org._id });
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.nightlyPeople.sweep, { cursor: page.continueCursor });
  },
});

async function owner(ctx: MutationCtx, org: Doc<"organizations">) {
  if (!ready() || !org.nightlyPeopleOwner || org.clerkDeletedAt) return null;
  const caller = await nightlyCaller(ctx, org, org.nightlyPeopleOwner);
  if (!caller) {
    await ctx.db.patch(org._id, { nightlyPeopleOwner: undefined });
    await notifyCreditAdmins(ctx, org._id, "Nightly people checks turned off", "The member who enabled checks lost billing or contact access.");
    return null;
  }
  if (Date.now() - (org.memberVisitAt ?? 0) > 14 * DAY_MS) return null;
  const transfer = await ctx.db.query("workspaceImports").withIndex("by_orgId", q => q.eq("orgId", org._id)).order("desc").first();
  return transfer?.status === "running" ? null : caller;
}

export const start = internalMutation({
  args: { orgId: run.orgId },
  handler: async (ctx, { orgId }) => {
    const org = await ctx.db.get(orgId);
    const startedAt = Date.now();
    if (!org || (org.nightlyPeopleRun && night(org.nightlyPeopleRun.startedAt) === night(startedAt)) || !await owner(ctx, org)) return;
    await ctx.db.patch(orgId, { nightlyPeopleRun: { startedAt, attempts: 0 } });
    await ctx.scheduler.runAfter(0, internal.nightlyPeople.scan, { orgId, startedAt, group: 0, cursor: null });
  },
});

function current(org: Doc<"organizations"> | null, at: number) {
  const state = org?.nightlyPeopleRun;
  return state?.startedAt === at && !state.stopped && night(at) === night(Date.now()) && Date.now() - at < 3600_000 ? state : null;
}

const advance = v.union(
  v.object({ step: v.literal("current") }),
  v.object({ step: v.literal("past"), at: v.number() }),
  v.object({ step: v.literal("done"), at: v.number(), rows: v.boolean(), result: employmentResult }),
);

export const admit = internalMutation({
  args: { ...run, row: register, next: advance },
  handler: async (ctx, { orgId, startedAt, row, next }): Promise<Check | "skip" | null> => {
    const org = await ctx.db.get(orgId), state = current(org, startedAt);
    if (!org || !state || (next.step === "current" && state.attempts >= 10)) return null;
    const caller = await owner(ctx, org);
    if (!caller) return null;
    const prior = await checkOf(ctx, orgId, row.contactId);
    const target = await eligible(ctx, orgId, row, caller.access, next.step === "done" ? next.result : undefined);
    if (!target) return "skip";
    if (next.step === "current") {
      if (!due(prior)) return "skip";
      if (await backgroundCredits(ctx, orgId, "people", 1)) return null;
      const data = { orgId, ...target, at: Date.now(), phase: next.step, dismissed: prior?.dismissed ?? [] };
      if (prior) await ctx.db.replace(prior._id, data);
      const id = prior?._id ?? await ctx.db.insert("employmentChecks", data);
      await ctx.db.patch(orgId, { nightlyPeopleRun: { ...state, attempts: state.attempts + 1 } });
      return ctx.db.get(id);
    }
    if (!prior || prior.at !== next.at || prior.at < startedAt || prior.phase === "done" || !sameTarget(prior, target)) return "skip";
    if (next.step === "past" && prior.phase !== "current") return "skip";
    const charge = next.step === "done" && next.rows ? { ref: `employment:${prior._id}:${prior.at}`, note: "Nightly job check" } : undefined;
    if (await backgroundCredits(ctx, orgId, "people", 1, charge)) return null;
    if (next.step === "past") await ctx.db.patch(prior._id, { phase: "past" });
    else {
      const result = target.result!;
      const dismissed = result.kind === "moved" && prior.dismissed.includes(moveKey(prior, result));
      await ctx.db.patch(prior._id, { phase: "done", result, decision: dismissed ? "dismissed" : undefined });
    }
    return prior;
  },
});

export const inputs = internalMutation({
  args: position,
  handler: async (ctx, { orgId, startedAt, group }) => {
    const org = await ctx.db.get(orgId), state = current(org, startedAt);
    if (!org || !state || state.attempts >= 10) return null;
    const caller = await owner(ctx, org);
    if (!caller || await backgroundCredits(ctx, orgId, "people", 1)) return null;
    return { caller, rules: group === 4 ? await buyers(ctx, orgId) : null };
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
      if (due(prior) && (!prior || prior.at < since)) ids.push(id);
    }
    return { ids, cursor: page.isDone ? null : page.continueCursor };
  },
});

async function check(ctx: ActionCtx, caller: ActionCaller, { orgId, startedAt }: Position, id: string) {
  const step = async (next: Infer<typeof advance>) => {
    const row = await snapshot(ctx, caller, id);
    return row ? ctx.runMutation(internal.nightlyPeople.admit, { orgId, startedAt, row, next }) : "skip" as const;
  };
  const target = await step({ step: "current" });
  if (!target || target === "skip") return target;
  const name = splitFullName(target.fullName)!;
  const key = `employment:${target._id}:${target.at}`;
  const first = await employmentPage(ctx, orgId, name, target.domain, false, key + ":current");
  let second;
  if (needsPast(target, first)) {
    const allowed = await step({ step: "past", at: target.at });
    if (!allowed || allowed === "skip") return allowed;
    second = await employmentPage(ctx, orgId, name, target.domain, true, key + ":past");
  }
  return step({ step: "done", at: target.at, rows: !!(first.leads.length || second?.leads.length), result: readEmployment(target, first, second) });
}

export const scan = internalAction({
  args: position,
  handler: async (ctx, args): Promise<void> => {
    const inputs = await ctx.runMutation(internal.nightlyPeople.inputs, args);
    if (!inputs) return;
    const { caller, rules } = inputs;
    let page: Page;
    if (args.group === 4) {
      if (!rules?.length) return;
      const contacts = await callerClient(ctx, caller).listRegister(args.orgId, "contact", {
        filter: [{ field: "accountIcpIds", op: "hasAny", value: rules.map(r => r.key) }],
        sort: { field: "accountFit", dir: "desc" }, cursor: args.cursor ?? undefined, limit: 50, skipCount: true,
      });
      const ids = contacts.rows.filter(r => {
        const keys = r.values.accountIcpIds;
        return r.values.linkedinUrl && Array.isArray(keys) && rules.some(rule => keys.includes(rule.key) && isBuyer(String(r.values.title ?? ""), rule.buyer));
      }).map(r => r.id);
      page = { ids, cursor: contacts.nextCursor };
    } else page = await ctx.runQuery(internal.nightlyPeople.candidates, args);
    for (const id of page.ids) {
      try {
        if (await check(ctx, caller, args, id) === null) return;
      } catch {
        // A failed call leaves the attempt in place, with no answer or debit.
        console.warn("Nightly job check skipped", { orgId: args.orgId, id });
      }
    }
    if (page.cursor || args.group < 4) await ctx.scheduler.runAfter(0, internal.nightlyPeople.scan,
      { ...args, group: page.cursor ? args.group : args.group + 1, cursor: page.cursor });
  },
});
