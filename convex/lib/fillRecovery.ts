import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import type { PopulateTask } from "../populateActions";
import { workspaceMembers } from "../permissions";
import { notifyMembers } from "./notifications";
import { artifactSha256, canonicalJson } from "./artifactVersioning";
import { TregRefusal, TregTransportError } from "./treg";
import { MICRO } from "./creditPacks";

type Job = Doc<"backgroundJobs">;
type Plan = NonNullable<Job["fillPlan"]>;
type Failure = NonNullable<Job["fillErrors"]>[string];
const HOUR = 3_600_000;
const delays = [HOUR / 2, 6 * HOUR, 24 * HOUR];

export const MAX_JOB_MS = 24 * HOUR;
// Allow the longest queue wait (two minutes plus jitter) and a full ten-minute action.
export const FILL_GRACE_MS = (3 + 10) * 60_000;
export const MAX_RUNNING = 3;

export function canProgress(job: Job, now: number) {
  return job.status === "processing" ? job.startedAt + MAX_JOB_MS + FILL_GRACE_MS > now
    : job.status === "failed" && job.fillPlan?.retryAt !== undefined && job.fillPlan.retryAt + FILL_GRACE_MS > now;
}

export function staleForNotice(job: Job, now: number) {
  return now - job.startedAt > 3 * 24 * HOUR;
}

export async function runningFills(ctx: QueryCtx, orgId: Id<"organizations">, forPerson = false) {
  const since = Date.now() - MAX_JOB_MS;
  const jobs = ctx.db.query("backgroundJobs");
  const running = forPerson
    ? jobs.withIndex("by_org_kind_status_rule_startedAt", q => q.eq("orgId", orgId).eq("kind", "contact_sweep").eq("status", "processing").eq("fillPlan.ruleId", undefined).gte("startedAt", since))
    : jobs.withIndex("by_orgId_and_kind_and_status_and_startedAt", q => q.eq("orgId", orgId).eq("kind", "contact_sweep").eq("status", "processing").gte("startedAt", since));
  return (await running.take(MAX_RUNNING)).length;
}

export function fillStatus(job: Job) {
  return { status: job.status, detail: job.detail ?? null, retryAt: job.fillPlan?.retryAt, origin: job.fillOrigin };
}

export function searchFailure(error: unknown): string {
  if (error instanceof TregRefusal) {
    if (error.code === "not_free") return "not_free";
    if (error.temporary) return error.brief ? "rate_limited" : "capacity";
    return "refused_" + error.status;
  }
  if (error instanceof ConvexError) return "refused_401";
  if (error instanceof TregTransportError) return "transport";
  const status = /failed: HTTP ([45]\d\d)\b/.exec(String(error));
  return status ? "http_" + status[1] : "source";
}

// Higher priority wins when different pages fail on the same attempt.
const endings = {
  not_free: [6, "The source charged for a free search. Free searches are paused."],
  paused: [3, "The people source is paused."],
  disabled: [5, "The data source is disabled."],
  provider_limit: [5, "The source reached its search limit. Review the matches found so far."],
  price_changed: [5, "The provider price changed. Review the new price before starting again."],
  unknown_source: [5, "This paid source is no longer available."],
  refused: [5, "The data source refused the search."],
  allowance: [5, "The free search allowance ran out."],
  credits: [5, "The credit limit was reached."],
  plan_limit: [5, "The ChatGPT plan reached its limit, so the search stopped. Search again when the plan resets."],
  plan_signed_out: [5, "ChatGPT signed out, so the search stopped. Connect it again in Integrations, then search again."],
  web_slow: [2, "Some websites took too long to read."],
  web_search: [2, "Part of the web search failed. Search again to try the rest."],
  processing: [4, "We could not save the records."],
  invalid: [4, "The source rejected the search. Check the filters."],
  timeout: [3, "The source kept the search waiting for 24 hours."],
  rule_timeout: [4, "The import reached its 24-hour limit. The search is incomplete."],
  transport: [2, "We could not reach the data source."],
  source: [1, "The data source could not complete the search."],
} as const;

function reason(code: string): keyof typeof endings {
  if (/^refused_[1-5]\d\d$/.test(code)) return "refused";
  if (/^http_4\d\d$/.test(code)) return "invalid";
  if (/^http_5\d\d$/.test(code)) return "source";
  return Object.hasOwn(endings, code) ? code as keyof typeof endings : "processing";
}

export function safeFailure(code: string, prior?: Failure): Failure {
  const key = reason(code);
  if (prior && endings[reason(prior.code)][0] > endings[key][0]) return prior;
  return { code: key === "processing" ? key : code, message: endings[key][1] };
}

export function isSourceFailure(code: string) {
  return ["source", "timeout", "transport", "not_free", "refused", "invalid"].includes(reason(code));
}

export function freeRoots(roots: PopulateTask[]): roots is Extract<PopulateTask, { source: "quickenrich" | "leadsforge" }>[] {
  return roots.length > 0 && roots.every(root => root.kind === "people" && (root.source === "quickenrich" || root.source === "leadsforge"));
}

export async function cancelRetry(ctx: MutationCtx, job: Job) {
  if (job.status === "failed" && job.fillPlan?.staged && job.fillPlan.icpKey) {
    const run = await ctx.db.query("stagedRuns").withIndex("by_jobId", q => q.eq("jobId", job._id)).first();
    if (run?.state === "ready") {
      await ctx.db.patch(run._id, { state: "discarding" });
      await ctx.scheduler.runAfter(0, internal.staging.purge, { jobId: job._id });
    }
  }
  await ctx.db.patch(job._id, { fillPlan: undefined, fillKey: undefined, updatedAt: Date.now() });
}

export async function deferRetry(ctx: MutationCtx, job: Doc<"backgroundJobs">, giveUpAt = Date.now() + 24 * HOUR) {
  const plan = job.fillPlan;
  if (!plan) return;
  if (Date.now() >= giveUpAt) {
    await notifyFailure(ctx, job);
    return cancelRetry(ctx, job);
  }
  const retryAt = Math.min(giveUpAt, Date.now() + 5 * 60_000);
  await ctx.db.patch(job._id, { fillPlan: { ...plan, retryAt } });
  await ctx.scheduler.runAt(retryAt, internal.populateActions.retryFill, { jobId: job._id, retryAt, giveUpAt });
}

function latest(ctx: MutationCtx, orgId: Id<"organizations">, fillKey: string) {
  return ctx.db.query("backgroundJobs").withIndex("by_orgId_and_fillKey", q => q.eq("orgId", orgId).eq("fillKey", fillKey)).order("desc").first();
}

// Review mode changes the destination, but both modes exercise the same source search.
export async function fillKeyFor(roots: PopulateTask[], staged: boolean) {
  return (staged ? "review:" : "direct:") + await artifactSha256(roots.map(canonicalJson).sort());
}

export async function registerFill(ctx: MutationCtx, jobId: Id<"backgroundJobs">, orgId: Id<"organizations">, plan: Plan) {
  const fillKey = await fillKeyFor(plan.roots, plan.staged);
  const prior = await latest(ctx, orgId, fillKey);
  const replaces = prior?.status === "failed" && prior.fillPlan?.retryAt;
  const sameOwner = plan.ruleId ? plan.ruleId === prior?.fillPlan?.ruleId
    : !!plan.starter && !prior?.fillPlan?.ruleId && plan.starter === prior?.fillStarter;
  if (replaces) await cancelRetry(ctx, prior);
  await ctx.db.patch(jobId, {
    fillKey, fillPlan: plan,
    ...(replaces && sameOwner ? { fillFailedSince: prior.fillFailedSince, fillNotified: prior.fillNotified } : {}),
  });
}

export async function notifyFailure(ctx: MutationCtx, job: Job) {
  if (job.fillNotified || staleForNotice(job, Date.now())) return;
  const starter = job.fillStarter ?? job.fillPlan?.starter;
  const members = await workspaceMembers(ctx, job.orgId);
  const recipients = starter && members.some(m => m.id === starter) ? [starter] : members.filter(m => m.role === "admin").map(m => m.id);
  await notifyMembers(ctx, job.orgId, recipients, {
    source: { kind: "fill", jobId: job._id },
    subject: "Import failed", message: "We could not finish your import. Open it for details.",
    link: "/dashboard/imports/" + job._id,
  });
  await ctx.db.patch(job._id, { fillNotified: true });
}

async function sourceHealth(ctx: MutationCtx, job: Job, provider: string, now: number, failure?: Failure) {
  const row = await ctx.db.query("providerPacing").withIndex("by_provider", q => q.eq("provider", provider)).unique();
  const last = row?.fillHealth;
  if (!failure && !last?.failures.length) return;
  const search = job.orgId + "/" + (job.fillKey?.split(":").pop() ?? job._id);
  const recent = (last?.failures ?? []).filter(f => typeof f !== "number" && f.at >= now - 24 * HOUR && f.search !== search);
  const failures = failure ? [...recent, { at: now, search }].slice(-3) : [];
  const acrossWorkspaces = !!failure && recent.some(f => typeof f !== "number" && f.at >= now - HOUR && !f.search.startsWith(job.orgId + "/"));
  const alert = (failures.length === 3 || acrossWorkspaces) && !last?.down && (!last?.alertedAt || now - last.alertedAt >= 6 * HOUR);
  const recovered = !failure && last?.down;
  const fillHealth = { failures, alertedAt: alert ? now : last?.alertedAt, down: alert || (!!failure && !!last?.down) };
  if (row) await ctx.db.patch(row._id, { fillHealth });
  else await ctx.db.insert("providerPacing", { provider, pausedUntil: 0, strikes: 0, updatedAt: now, fillHealth });
  if ((alert || recovered) && process.env.FSGTM_AGENT_SLACK_BOT_TOKEN) {
    await ctx.scheduler.runAfter(0, internal.waitlistSlack.fillAlert, { provider, code: failure?.code, ...(alert && acrossWorkspaces ? { acrossWorkspaces: true } : {}) });
  }
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

export async function settleFill(ctx: MutationCtx, job: Job, staged: { accounts: number; contacts: number; needsReview: boolean; run: Doc<"stagedRuns"> } | null, now: number): Promise<{ status: "failed" | "completed"; people: number; detail: string; fillPlan?: Plan }> {
  const c = job.counters ?? {};
  const newOnly = !!staged?.run.newRows, web = !!staged?.run.web;
  const people = newOnly ? c.people ?? 0 : staged?.contacts ?? c.people ?? 0;
  const accounts = staged?.accounts ?? c.accounts ?? 0;
  const found = Boolean(people || accounts || staged?.contacts);
  const limited = !!(c.skipped || c.abandoned || c.capped || c.waiting_credits);
  const failed = !!(c.failed || c.stopped || limited);
  const lostSignup = !staged && job.fillPlan?.sessionId && c.abandoned && !canProgress(job, now);
  const status: "completed" | "failed" = (lostSignup || (!found && failed)) && !c.stoppedByUser ? "failed" : "completed";
  const notes: string[] = [];
  if (c.stoppedByUser) notes.push("Stopped by a workspace member.");
  if (newOnly) {
    if (staged.needsReview) notes.push("Review the new matches before adding them to your CRM.");
    else if (status === "completed" && !c.stoppedByUser) notes.push("Nothing new today.");
  } else if (found) {
    // Accounts a person picked are in their CRM already.
    const picked = web && !!staged?.run.companies;
    const counts = [
      !picked && accounts && (accounts === 1 ? "1 company" : accounts.toLocaleString("en-US") + " companies"),
      people && (people === 1 ? "1 person" : people.toLocaleString("en-US") + " people"),
    ].filter(Boolean);
    // The same company can be accepted on more than one page. Staging deduplicates across pages.
    if (counts.length) notes.push((!staged && c.tasks > 1 ? "Found about " : "Found ") + counts.join(" and ") + ".");
    if (counts.length && staged?.needsReview) notes.push("Review any matches still waiting to be added.");
  } else if (!failed && !c.stoppedByUser) notes.push(web ? `${c.web_out ? "No new company in this market." : "No company Canon could check."} Pick a broader industry or another country, or name the companies yourself.` : "No matches. Widen your market and try again.");
  if (web) {
    if (accounts && !people && !staged.run.companies && !failed && !c.stoppedByUser) notes.push("No page named a buyer there with their role. Keep the companies that fit, then add a person to each.");
    const tried = [c.web_searches && `ran ${count(c.web_searches, "web search", "web searches")}`, c.web_pages && `read ${count(c.web_pages, "page", "pages")}`].filter(Boolean);
    if (tried.length) notes.push(`Canon ${tried.join(" and ")}.`);
    if (c.web_out) notes.push(`It left out ${count(c.web_out, "company", "companies")} already in your CRM, left out before, marked do not contact or outside your market.`);
    if (c.web_nosite) notes.push(`${count(c.web_nosite, "company", "companies")} had no website Canon could open.`);
    if (c.web_unread) notes.push(`${count(c.web_unread, "page", "pages")} didn't open, so something may be missing.`);
  }
  if (c.searchFailures) notes.push(`${c.searchFailures} of ${c.searches} ${c.searches === 1 ? "search" : "searches"} failed.`);
  const errors = Object.entries(job.fillErrors ?? {}).filter(([provider]) => provider !== "names" && c["failed_" + provider]).map(([, error]) => error);
  const saveFailure = found ? "Some records could not be saved." : endings.processing[1];
  notes.push(...new Set(errors.map(e => e.code === "processing" ? saveFailure : e.message)));
  if (!errors.length && c.failed > (c.failed_names ?? 0) && !limited) notes.push(saveFailure);
  if (!errors.length && limited) notes.push(endings[c.capped || c.waiting_credits ? "credits" : c.skipped ? "allowance" : "timeout"][1]);
  if (c.cap_micro !== undefined) notes.push(`Spent ${Math.round((c.spent_micro ?? 0) / MICRO).toLocaleString("en-US")} credits.`);
  const plan = job.fillPlan;
  if (plan?.attempt) notes.push(`Automatic retry ${plan.attempt} of ${delays.length}.`);
  const outcome = notes.join(" ");
  if (!staleForNotice(job, now) && !c.stoppedByUser && !plan?.roots.every(root => root.source === "quickenrich" && root.transport === "fake")) {
    for (const provider of ["quickenrich", "leadsforge", "icypeas", "prospeo", "crustdata"]) {
      const failure = c["failed_" + provider] ? job.fillErrors?.[provider] : undefined;
      if (failure && isSourceFailure(failure.code)) {
        if (!["invalid", "not_free"].includes(reason(failure.code))) await sourceHealth(ctx, job, provider, now, failure);
      } else if (!c["searchFailures_" + provider] && c["success_" + provider]) await sourceHealth(ctx, job, provider, now);
    }
  }
  if (status === "failed") {
    const delay = plan && delays[plan.attempt];
    const retryable = errors.filter(e => e.code !== "processing");
    if (canProgress(job, now) && plan && delay !== undefined && c.cap_micro === undefined && freeRoots(plan.roots)
        && retryable.length && retryable.every(e => ["timeout", "source", "transport", "paused"].includes(reason(e.code)))
        && !c.notFree && !c.capped && !c.skipped && !c.waiting_credits
        && job.fillKey && (await latest(ctx, job.orgId, job.fillKey))?._id === job._id) {
      const retryAt = now + delay;
      // A daily rule may replace every job before its last retry. Carry one notice across the streak.
      if (job.fillFailedSince === undefined) await ctx.db.patch(job._id, { fillFailedSince: now });
      else if (plan.attempt === 0 && now - job.fillFailedSince >= 20 * HOUR) await notifyFailure(ctx, job);
      await ctx.scheduler.runAt(retryAt, internal.populateActions.retryFill, { jobId: job._id, retryAt });
      return { status, people, detail: outcome, fillPlan: { ...plan, retryAt } };
    }
    await notifyFailure(ctx, job);
  }
  return { status, people, detail: outcome, fillPlan: undefined };
}
