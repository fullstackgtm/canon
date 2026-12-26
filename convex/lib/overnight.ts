/**
 * What the daily ICP imports and the signup market map left for a person to see (docs/icp-auto-import.md, "The morning
 * after"): matches to review, nothing new, a search that failed, or one an open review held up. Every dashboard page
 * reads it (convex/shell.ts), so it imports only light helpers. The daily email sends the same items.
 */
import { PLAN_DROPPED } from "./tam/investigation";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { RULES_MAX } from "../../modules/kernel/automation";
import { memberInOrg } from "../lib";
import { accessAs } from "../permissions";
import { narrowsReads } from "./access";
import { can } from "./capabilities";
import { awaitsLogin } from "./clerkRoles";

const HOUR = 3_600_000;
/** How long a morning with nothing to do stays in view, and a map that found nothing. */
const RECENT_MS = 36 * HOUR;
const MAP_RECENT_MS = 7 * 24 * HOUR;
/** The newest runs of one rule that are read. */
const RUNS_MAX = 50;

export type OvernightKind = "review" | "blocked" | "paused" | "failed" | "skipped" | "searching" | "map" | "added" | "nothing" | "first" | "scheduled";
/** The order they are shown in: what waits for a person first. */
const ORDER: readonly OvernightKind[] = ["review", "blocked", "paused", "failed", "skipped", "searching", "map", "added", "nothing", "first", "scheduled"];
const NEEDS_PERSON: ReadonlySet<OvernightKind> = new Set(["review", "blocked", "paused"]);
export const needsPerson = (item: Pick<OvernightItem, "kind">) => NEEDS_PERSON.has(item.kind);

export type OvernightItem = {
  /** Changes with the outcome, so hiding one message never hides the next. */
  id: string;
  kind: OvernightKind;
  message: string;
  /** The same without counts, for an email: an outbox row outlives its reader's access to the records they count. */
  notice?: string;
  href: string;
  action: string;
  /** When the search runs next. */
  nextAt?: number;
};

/** Why staging.heldImportBlock skips a search when a person has a review to finish. */
export const REVIEW_WAITS = "An import for this ICP is waiting for review.";

type Review = { run: Doc<"stagedRuns">; open: boolean };

async function reviewOf(ctx: QueryCtx, jobId: Id<"backgroundJobs">, now: number): Promise<Review | null> {
  const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", jobId)).unique();
  return run && { run, open: run.state === "ready" && run.expiresAt > now };
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const companies = (n: number) => count(n, "company", "companies");
const found = (rows: { accounts: number; contacts: number }) =>
  [rows.accounts && companies(rows.accounts), rows.contacts && count(rows.contacts, "person", "people")].filter(Boolean).join(" and ");
const importHref = (jobId: Id<"backgroundJobs">) => `/dashboard/imports/${jobId}`;

/** What the review that held a search up is, in words that end "...first." */
async function blockedBy(ctx: QueryCtx, { run }: Review) {
  const map = await ctx.db.query("tamInvestigations").withIndex("by_jobId", (q) => q.eq("jobId", run.jobId)).unique();
  if (map) return { full: `Review the ${companies(map.counts.kept)} from your market map first.`, plain: "Review the companies from your market map first." };
  const plain = "Review the matches from the earlier import first.";
  return { full: run.newRows ? `Review the ${found(run.newRows)} from the earlier import first.` : plain, plain };
}

const icpHref = (run: Doc<"automationRuns">) => ({ href: `/dashboard/icps?sel=${encodeURIComponent(run.icpKey ?? "")}`, action: "Open the ICP" });
const ruleLink = (rule: Doc<"automationRules">) => ({ href: `/dashboard/automations?rule=${rule._id}`, action: "Open the automation" });

async function outcome(ctx: QueryCtx, rule: Doc<"automationRules">, run: Doc<"automationRuns">, now: number): Promise<Omit<OvernightItem, "id" | "nextAt"> | null> {
  const icp = run.title, recent = now - run.createdAt < RECENT_MS, icpLink = icpHref(run);
  const jobId = run.steps.find((s) => s.importJobId)?.importJobId;
  const job = jobId ? await ctx.db.get(jobId) : null;
  const review = job ? await reviewOf(ctx, job._id, now) : null;
  const retrying = job?.fillPlan?.retryAt !== undefined;
  const rows = review?.run.newRows;
  // Matches wait whatever happened after the search: a later step of the rule can still fail.
  if (run.status !== "skipped" && job && review?.open && !retrying && rows && (rows.accounts || rows.contacts)) {
    // finishIcpReview starts the summary of an incomplete search this way.
    const partial = review.run.summary?.startsWith("Search incomplete.") ? " The search was incomplete." : "";
    const rest = `${partial} Review them before they join your CRM. New searches for this ICP wait until you do.`;
    return { kind: "review", message: `Canon found ${found(rows)} new for ${icp}.${rest}`, notice: `Canon found new matches for ${icp}.${rest}`, href: importHref(job._id), action: "Review matches" };
  }
  if (run.status === "skipped") {
    if (job && review?.open && !retrying) {
      const by = await blockedBy(ctx, review);
      const held = `Canon didn't search for ${icp} because an earlier review is still open.`;
      return { kind: "blocked", message: `${held} ${by.full}`, notice: `${held} ${by.plain}`, href: importHref(job._id), action: "Finish the review" };
    }
    // A review finished since then leaves nothing to say. An import that was running, retrying or being added does.
    if (!recent || run.reason === REVIEW_WAITS) return null;
    return { kind: retrying || job?.status === "processing" ? "searching" : "skipped", message: `Canon skipped its search for ${icp} because an earlier import wasn't finished.`, ...(job && review ? { href: importHref(job._id), action: "Open that import" } : icpLink) };
  }
  if (run.status === "failed") {
    const why = run.steps.find((s) => s.status === "failed")?.detail;
    // The search paused its own rule, so it stays off until someone turns it back on.
    const paused = rule.status === "paused" && rule.pausedReason === why;
    if (!recent && !paused) return null;
    const message = `${job ? `Canon searched for ${icp}, but a later step failed.` : `Canon couldn't search for ${icp}.`}${why ? ` ${why.replace(/[.\s]*$/, "")}.` : ""}`;
    return paused ? { kind: "paused", message, notice: message, ...ruleLink(rule) } : { kind: "failed", message, ...icpLink };
  }
  if (run.status !== "done") return recent ? { kind: "searching", message: `Canon is waiting to search for ${icp}.`, ...icpLink } : null;
  if (!job) return null;
  if (job.status === "pending" || job.status === "processing" || retrying) {
    return { kind: "searching", message: retrying ? `Canon couldn't finish its search for ${icp} and will try again by itself.` : `Canon is searching for new matches for ${icp}.`, href: importHref(job._id), action: "See progress" };
  }
  if (!recent) return null;
  if (job.status === "failed") return { kind: "failed", message: `Canon couldn't finish its search for ${icp}. ${job.error ?? ""}`.trim(), href: importHref(job._id), action: "See what happened" };
  if (!review) return { kind: "added", message: `Canon searched for ${icp}. ${job.detail ?? ""}`.trim(), href: "/dashboard/contacts", action: "Open People" };
  if (!rows || rows.accounts || rows.contacts) return null; // Reviewed.
  return { kind: "nothing", message: `Canon searched for ${icp} and found nothing new.${review.run.summary?.startsWith("Search incomplete.") ? " The search was incomplete." : ""}`, ...icpLink };
}

async function ruleItems(ctx: QueryCtx, rule: Doc<"automationRules">, now: number): Promise<OvernightItem[]> {
  const nextAt = rule.status === "active" ? rule.nextSlotAt : undefined;
  const items: OvernightItem[] = [];
  // An open review holds the next search up, so its message gives no time for one.
  const add = (id: string, item: Omit<OvernightItem, "id" | "nextAt">) =>
    items.push({ id: `${id}:${item.kind}`, ...item, ...(nextAt === undefined || needsPerson(item) ? {} : { nextAt }) });
  const slot = rule.slotRun;
  // The slot ended before it made any run: the member it acts as lost access, or the ICPs couldn't be read.
  if (slot?.note && !slot.count) {
    const paused = rule.status === "paused" && rule.pausedReason === slot.note;
    const message = `Canon couldn't start "${rule.name}". ${slot.note}`;
    if (paused || now - slot.slot < RECENT_MS) add(`${rule._id}:${slot.slot}`, { kind: paused ? "paused" : "failed", message, notice: message, ...ruleLink(rule) });
  }
  // Each ICP's newest run. Run now can start some ICPs and not others.
  const seen = new Set<string | undefined>();
  const runs = await ctx.db.query("automationRuns").withIndex("by_ruleId_and_createdAt", (q) => q.eq("ruleId", rule._id)).order("desc").take(RUNS_MAX);
  for (const run of runs) {
    if (seen.has(run.icpKey)) continue;
    seen.add(run.icpKey);
    const item = await outcome(ctx, rule, run, now);
    if (item) add(run._id, item);
  }
  if (items.length || nextAt === undefined) return items;
  if (runs.length) add(rule._id, { kind: "scheduled", message: `Nothing from "${rule.name}" waits for you.`, ...icpHref(runs[0]) });
  else if (!slot) add(rule._id, { kind: "first", message: "Canon's first search for companies and people that match your ICP hasn't run yet.", href: "/dashboard/icps", action: "Open your ICPs" });
  return items;
}

/** The map signup started: its progress, then its review until someone finishes it, then nothing. */
async function mapItem(ctx: QueryCtx, orgId: Id<"organizations">, now: number): Promise<OvernightItem | null> {
  const signup = (await ctx.db.get(orgId))?.signupInvestigation;
  const map = signup?.state === "started" ? await ctx.db.get(signup.investigationId) : null;
  if (!map || map.orgId !== orgId) return null;
  const id = `${map._id}:${map.status}`, page = { href: `/dashboard/icps/investigations/${map._id}`, action: "View market map" };
  const cost = map.freeOnly ? "Uses up to 500 of your free credits." : `${map.spentCredits} credits spent.`;
  if (map.status === "done" || map.status === "failed") {
    const kept = map.counts.kept;
    if (!kept) {
      if (now - map.updatedAt >= MAP_RECENT_MS) return null;
      const why = map.events.at(-1)?.message ?? "";
      if (why === PLAN_DROPPED) return null;
      return map.status === "failed" ? { id, kind: "map", message: `Your market map ended before it finished. ${why}`.trim(), ...page } : { id, kind: "map", message: `Your market map ended without new companies. ${why}`.trim(), ...page };
    }
    if (!(await reviewOf(ctx, map.jobId, now))?.open) return null;
    const rest = `${map.status === "failed" ? "The map stopped before it finished. " : ""}Review them before they join your CRM. New searches for this ICP wait until you do.`;
    return { id, kind: "review", message: `Canon found ${companies(kept)} while mapping your market. ${rest}`, notice: `Canon found companies while mapping your market. ${rest}`, href: importHref(map.jobId), action: "Review companies" };
  }
  const message = {
    planning: "Canon is finding sources to map your market.",
    awaiting_start: "Your market map is ready to start.",
    running: `Canon is mapping your market from ${count(map.plan.sources.length, "source", "sources")}.`,
    paused_at_cap: "Canon paused your market map at its credit limit.",
  }[map.status];
  return { id, kind: "map", message: `${message} ${cost}`, ...page };
}

/** The workspace's rules that bring people in, paused ones too. */
async function importRulesOf(ctx: QueryCtx, orgId: Id<"organizations">) {
  return (await ctx.db.query("automationRules").withIndex("by_orgId_and_status", (q) => q.eq("orgId", orgId)).take(RULES_MAX))
    .filter((r) => r.object === "icp" && r.actions.some((a) => a.kind === "call_method" && a.method === "importPeople"));
}

/** Whether imports run here on a schedule. The daily email and the switch that turns it off both need it, so nobody gets one without the other. */
export const importsDaily = async (ctx: QueryCtx, orgId: Id<"organizations">) =>
  (await importRulesOf(ctx, orgId)).some((r) => r.trigger.kind === "schedule");

/** For a reader who may import and sees every record (mayReview): its counts say what the CRM doesn't have yet. */
export async function overnightItems(ctx: QueryCtx, orgId: Id<"organizations">, now: number): Promise<OvernightItem[]> {
  const rules = await importRulesOf(ctx, orgId);
  const items = (await Promise.all(rules.map((rule) => ruleItems(ctx, rule, now)))).flat();
  const map = await mapItem(ctx, orgId, now);
  // A search held up by the map's own review already says so.
  if (map && !items.some((i) => i.kind === "blocked" && i.href === map.href)) items.push(map);
  return items.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

/** Whether a member may import and sees every record, so may be told what an import found. Someone added without a login can't open a review or turn the email off. */
export async function mayReview(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">) {
  const member = await memberInOrg(ctx, userId, orgId);
  return !!member && !awaitsLogin(member.clerkUserId) && can(member, "imports.run") && !narrowsReads(await accessAs(ctx, orgId, userId, member.role));
}
