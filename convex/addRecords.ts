/**
 * Add records: a manager fills the CRM from the free population sources on
 * demand, without a signup research session. Two ways in, each one tray job
 * on the population pipeline (populateActions.ts):
 *
 *   target accounts  companies the user names: written as accounts, then
 *                    the people at them who match the persona.
 *   market search    a market the user describes: every company and buyer
 *                    the sources find in it, previewed first.
 *
 * Every call is free ($0 ceiling), as in signup population. Adding a single
 * record by hand goes through records.upsert instead.
 */
import { integrationEnabled } from "./lib/integrationsAvailable.ts";

import { can, refusal } from "./lib/capabilities";
import { ConvexError, v } from "convex/values";
import { action, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { getCurrentUser, memberInOrg } from "./lib";
import { startPopulation, type PopulateTask } from "./populateActions";
import type { Icp } from "../engine/src/icp";
import { peoplePage, tregKey } from "./lib/providers/treg";
import { icpGeosToCountries } from "./lib/researchPipeline";
import { normDomain } from "./lib/peopleSources";
import { TregRefusal } from "./lib/treg";
import {
  accountQueries, MAX_TARGET_ACCOUNTS, marketIsNarrow, marketQueries, parseAccountList, type Persona,
} from "./lib/addRecords";
import { icpExcludeValidator, type IcpSpec, type IcpExclude } from "../modules/kernel/icpSpec";
import { emptySpec, specFromIcp } from "./lib/icps";
import { readIcps, readIcpNodes } from "./lib/icpsInterface";
import { isFillJob } from "./lib/runs";
import type { ImportPeopleArgs } from "../modules/kernel/automation";
import { listOf, parseQuery } from "../modules/kernel/icpQuery";

/** Fills one workspace may have running at once. */
const MAX_RUNNING = 3;

const personaValidator = v.object({ levels: v.array(v.string()), departments: v.array(v.string()), titles: v.array(v.string()), countries: v.optional(v.array(v.string())) });
const marketValidator = v.object({ industries: v.array(v.string()), employeeBands: v.array(v.string()), countries: v.array(v.string()) });

/** Whether a member (with the capabilities of a workspace role, lib.ts withRole) holds imports.run. */
const isManager = (who: { role: string; capabilities?: readonly string[] }) => can(who, "imports.run");

/**
 * Who may run a fill, the workspace's saved ICPs to start the form from, and
 * its starting values: the default ICP, else the claimed session's ICP.
 */
export const context = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const icps = (await readIcps(ctx, user.orgId)).map((i) => ({ key: i.key, name: i.name, isDefault: i.isDefault, spec: i.spec }));
    let start: { icpId: string | null; spec: IcpSpec } = icps[0] ? { icpId: icps[0].key, spec: icps[0].spec } : { icpId: null, spec: emptySpec() };
    if (!icps.length) {
      const session = await ctx.db
        .query("researchSessions")
        .withIndex("by_claimedByOrgId", (q) => q.eq("claimedByOrgId", user.orgId))
        .order("desc")
        .first();
      start = { icpId: null, spec: specFromIcp(session?.icp as Icp | undefined) };
    }
    return { canRun: isManager(user), configured: integrationEnabled("treg"), icps, start };
  },
});

async function runningFills(ctx: QueryCtx, orgId: Id<"organizations">): Promise<number> {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const jobs = await ctx.db.query("backgroundJobs")
    .withIndex("by_orgId_and_kind_and_status_and_startedAt", (q) =>
      q.eq("orgId", orgId).eq("kind", "contact_sweep").eq("status", "processing").gte("startedAt", since))
    .take(MAX_RUNNING);
  return jobs.length;
}

/** Whether the workspace already runs as many fills as it may: an auto-import waits for a free one instead of failing. */
export async function fillsFull(ctx: QueryCtx, orgId: Id<"organizations">): Promise<boolean> {
  return (await runningFills(ctx, orgId)) >= MAX_RUNNING;
}

function checkFillAvailability(running: number) {
  if (!tregKey("people.search")) throw new ConvexError("Data sources are not configured on this deployment (TREG_TOKEN is missing).");
  if (running >= MAX_RUNNING) throw new ConvexError(`${running} fills are already running. Wait for one to finish, then try again.`);
}

function marketRoot(market: IcpSpec["market"], persona: Persona, exclude?: IcpExclude): PopulateTask {
  return { kind: "people", source: "quickenrich", query: marketQueries(market, persona, exclude).quickenrich };
}

/** Resolve the approved member and current ICP in the transaction that starts the fill. */
export async function importIcpPeople(
  ctx: MutationCtx, orgId: Id<"organizations">, actsAs: Id<"users">, icpKey: string, args: ImportPeopleArgs,
): Promise<Id<"backgroundJobs">> {
  const member = await memberInOrg(ctx, actsAs, orgId);
  if (!member || !isManager(member)) throw new ConvexError("The member this rule acts as may no longer import records.");
  const icp = (await readIcps(ctx, orgId)).find((row) => row.key === icpKey && row.active);
  if (!icp) throw new ConvexError("The ICP is no longer active.");
  const { market, persona, exclude } = icp.spec;
  if (!marketIsNarrow(market)) throw new ConvexError("Pick at least one industry, company size or country on the ICP.");
  checkFillAvailability(await runningFills(ctx, orgId));

  const roots = args.includeBuyer ? [marketRoot(market, persona, exclude)] : [];
  const nodes = args.personas.length ? await readIcpNodes(ctx, orgId) : [];
  for (const key of args.personas) {
    const node = nodes.find((row) => row.key === key && row.kind === "persona");
    // A persona deleted since the rule was saved, or one under another ICP, is skipped; the rest still import.
    if (!node || node.icp !== icp.key) continue;
    const { query, errors } = parseQuery(node.query, "persona");
    if (errors.length) throw new ConvexError(`Fix the query for persona "${node.name}" before importing people.`);
    const clauses = query.clauses;
    roots.push(marketRoot(market, {
      levels: listOf(clauses, "level"), departments: listOf(clauses, "dept"), titles: listOf(clauses, "title"), countries: listOf(clauses, "location"),
    }, { ...exclude, titles: [...exclude.titles, ...listOf(clauses, "title", true)] }));
  }
  if (!roots.length) throw new ConvexError("None of this step's personas is under this ICP any more. Choose the buyer or a persona in the rule.");
  return startPopulation(ctx, undefined, orgId, roots, {
    title: `Auto-import: ${icp.name}`, detail: `Searching the market for ${icp.name}…`,
  }, { stage: args.review === "hold" });
}

export const scope = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new ConvexError("Not authenticated");
    if (!isManager(user)) throw new ConvexError("Only admins and managers can add records from data sources.");
    return { orgId: user.orgId, running: await runningFills(ctx, user.orgId) };
  },
});

async function requireFill(ctx: ActionCtx): Promise<{ orgId: Id<"organizations"> }> {
  const { orgId, running } = await ctx.runQuery(internal.addRecords.scope, {});
  checkFillAvailability(running);
  return { orgId };
}

/** About how many people one source finds for the market, with a few of them. Free; nothing is written. */
export const previewMarket = action({
  args: { market: marketValidator, persona: personaValidator, exclude: v.optional(icpExcludeValidator) },
  handler: async (ctx, args): Promise<{ total: number | null; sample: Array<{ name: string; title: string | null; company: string }> }> => {
    const { orgId } = await requireFill(ctx);
    if (!marketIsNarrow(args.market)) throw new ConvexError("Pick at least one industry, company size or country.");
    const { quickenrich } = marketQueries(args.market, args.persona, args.exclude);
    try {
      const countryName = (iso: string) => icpGeosToCountries([iso.toLowerCase()])[0];
      const page = await peoplePage({ query: quickenrich, meta: { customer: orgId, feature: "add_records_preview" }, countryName, baseUrl: process.env.TREG_BASE_URL });
      return {
        total: page.total,
        sample: page.people.slice(0, 5).map((p) => ({ name: p.fullName, title: p.title ?? null, company: p.company.name ?? p.company.domain })),
      };
    } catch (error) {
      if (error instanceof TregRefusal && error.temporary) throw new ConvexError("The free search is busy right now. Try the preview again in a few minutes.");
      throw error;
    }
  },
});

/** Fill the workspace from a described market: every company and buyer the free source (QuickEnrich) finds. */
export const startMarket = action({
  args: { market: marketValidator, persona: personaValidator, exclude: v.optional(icpExcludeValidator) },
  handler: async (ctx, args): Promise<{ jobId: Id<"backgroundJobs"> }> => {
    const { orgId } = await requireFill(ctx);
    if (!marketIsNarrow(args.market)) throw new ConvexError("Pick at least one industry, company size or country.");
    const what = [args.market.industries.slice(0, 2).join(", "), args.market.countries.map((c) => c.toUpperCase()).join(", ")].filter(Boolean).join(" · ");
    const jobId = await startPopulation(ctx, undefined, orgId, [
      marketRoot(args.market, args.persona, args.exclude),
    ], { title: "Add a market", detail: `Searching ${what || "your market"}…` }, { stage: true });
    return { jobId };
  },
});

/** Add the named companies as accounts, then find the people at them who match the persona. */
export const startAccounts = action({
  args: { text: v.string(), persona: personaValidator, exclude: v.optional(icpExcludeValidator) },
  handler: async (ctx, args): Promise<{ jobId: Id<"backgroundJobs">; accounts: number; invalid: string[] }> => {
    const { orgId } = await requireFill(ctx);
    const { accounts, invalid } = parseAccountList(args.text);
    if (!accounts.length) throw new ConvexError(invalid.length ? `No company domains found (for example "${invalid[0]}" is not a domain).` : "Paste at least one company domain.");
    if (accounts.length > MAX_TARGET_ACCOUNTS) throw new ConvexError(`Add at most ${MAX_TARGET_ACCOUNTS.toLocaleString("en-US")} companies at a time (this list has ${accounts.length.toLocaleString("en-US")}).`);
    const domains = accounts.map((a) => normDomain(a.domain));
    const roots: PopulateTask[] = [{ kind: "accounts", accounts }];
    for (const q of accountQueries(domains, args.persona, args.exclude)) {
      roots.push({ kind: "people", source: "quickenrich", query: q.quickenrich });
    }
    const jobId = await startPopulation(ctx, undefined, orgId, roots, {
      title: `Add ${accounts.length.toLocaleString("en-US")} ${accounts.length === 1 ? "account" : "accounts"}`,
      detail: "Finding your accounts' buyers…",
    }, { stage: true });
    return { jobId, accounts: accounts.length, invalid: invalid.slice(0, 20) };
  },
});

/** Progress for a direct fill linked from an automation run. */
export const directFill = query({
  args: { jobId: v.id("backgroundJobs") },
  handler: async (ctx, { jobId }) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const job = await ctx.db.get(jobId);
    if (!job || job.orgId !== user.orgId || !isFillJob(job) || job.href !== "/dashboard/contacts") return null;
    return { title: job.title, status: job.status, phases: job.phases, detail: job.detail ?? null };
  },
});

/**
 * The workspace's latest fill, coarsely: the Accounts and Contacts pages reload
 * when it changes. The count moves in steps so a busy fill doesn't reload them
 * on every page of results.
 */
export const fillTick = query({
  args: {},
  handler: async (ctx): Promise<string | null> => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    // Reading an inbox is a job too, but fills nothing.
    const job = (await ctx.db.query("backgroundJobs").withIndex("by_orgId_and_startedAt", (q) => q.eq("orgId", user.orgId)).order("desc").take(20)).find(isFillJob);
    if (!job) return null;
    // A fill held for review writes nothing to the lists until it is approved (its approval is a job of its own).
    const staged = await ctx.db.query("stagedRuns").withIndex("by_jobId", (q) => q.eq("jobId", job._id)).unique();
    if (staged) return `${job._id}:staged`;
    return `${job._id}:${job.status}:${Math.floor((job.phases[0]?.count ?? 0) / 250)}`;
  },
});
