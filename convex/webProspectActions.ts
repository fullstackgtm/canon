"use node";
/**
 * Companies that fit and the buyers there, found on the public web on the ChatGPT plan of the person who pressed
 * (lib/research/webProspects.ts): what an install with no people source searches with. Each task looks into one company
 * and hands the rest to its child, so what is found is in the review as it is found and a stop, a limit or a crash loses at most one.
 */
import { v } from "convex/values";
import { internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { callGate, isUsageLimit } from "../engine/src/callGate.ts";
import { DEFAULT_MODELS, chatgptWebSearch, forcedToolCall, type LlmCallOptions } from "../engine/src/llm.ts";
import { MAX_PLAN_COMPANIES, nameStartsWithAny } from "./lib/addRecords";
import { withDeadline } from "./lib/deadline";
import { resolveLlm } from "./lib/llmResolver";
import { nameKey } from "./lib/objects/duplicates";
import { mayCall, withRetry } from "./lib/providers/treg";
import { findLeads, findPeople, openWebsite, outsideMarket, readFacts, webPageFromHtml, type FoundPerson, type Lead, type WebDeps, type WebPage } from "./lib/research/webProspects";
import { segmentFor } from "./lib/researchPipeline";
import { companyRootDomain } from "./lib/tam/siteExtract";
import { twinFetch } from "./lib/twins";
import { webRest, type PopulateTask } from "./populateActions";
import { clientFor } from "./records";
import { fetchPage } from "./researchAgentActions";
import { stagePage } from "./staging";

/** Searches that run side by side: each looks into one company at a time. */
const LANES = 3;
/** Finding the companies, and looking into one. Together with the wait for a slow page, well inside Convex's ten minutes. */
const DISCOVERY_MS = 5 * 60_000;
const COMPANY_MS = 4 * 60_000;

type WebTask = Extract<PopulateTask, { kind: "web" }>;
class SignedOut extends Error {}
export class Stopped extends Error {}
const signedOut = (error: unknown) => error instanceof SignedOut || /session expired or was revoked/.test(String(error));
/** Why a look on the plan broke off, in the word its page explains. */
export const planProblem = (cause: unknown) => (isUsageLimit(cause) ? "plan_limit" : signedOut(cause) ? "plan_signed_out" : /Timed out|aborted/i.test(String(cause)) ? "web_slow" : "web_search");

export const run = internalAction({
  args: { jobId: v.id("backgroundJobs"), task: v.any(), fillAttempt: v.number(), taskId: v.string() },
  handler: async (ctx, a): Promise<null> => {
    const task = a.task as WebTask;
    const job = await ctx.runQuery(internal.populateActions.getJob, { jobId: a.jobId });
    const web = { searches: 0, pages: 0, out: 0, nosite: 0, unread: 0 };
    const found = { accounts: 0, people: 0 };
    let children: PopulateTask[] = [];
    let error: string | undefined;
    const state = await mayCall(ctx, a);
    if (!job || state === "stale" || state === "gone") return null;
    // Enough for one press. The rest are left for the next one.
    if (state === "ok" && (task.named || (job.counters?.accounts ?? 0) < MAX_PLAN_COMPANIES)) {
      children = webRest(task);
      try {
        await withDeadline(task.leads ? COMPANY_MS : DISCOVERY_MS, async (signal) => {
          const deps = planDeps(ctx, job.fillStarter, async () => await mayCall(ctx, { jobId: a.jobId, fillAttempt: a.fillAttempt }) === "ok", signal, web);
          if (task.leads) await lookInto(ctx, { ...a, orgId: job.orgId }, task, task.leads[0], deps, web, found);
          else {
            const leads = await findLeads(task.ask, { ...deps, partly: () => (error = "web_search") });
            children = Array.from({ length: LANES }, (_, lane) => leads.filter((_, i) => i % LANES === lane)).filter((some) => some.length).map((some) => ({ ...task, leads: some }));
          }
        });
      } catch (cause) {
        if (!(cause instanceof Stopped)) {
          error = planProblem(cause);
          console.warn(`web prospects: ${error}: ${cause instanceof Error ? cause.message.slice(0, 200) : cause}`);
        }
      }
    }
    const { finished } = await withRetry(() => ctx.runMutation(internal.populateActions.recordTask, {
      ...a, ...found, web: { ...web }, children, error, fatal: error === "plan_limit" || error === "plan_signed_out",
    }));
    if (finished) await withRetry(() => ctx.runMutation(internal.populateActions.finishJob, { jobId: a.jobId }));
    return null;
  },
});

type Attempt = { jobId: Id<"backgroundJobs">; fillAttempt: number };

/** Searches, pages and model calls for one task: on the starter's plan, counted, and none once it may not go on (`mayGoOn`), as when someone stops the search. */
export function planDeps(ctx: ActionCtx, starter: Id<"users"> | undefined, mayGoOn: () => Promise<boolean>, signal: AbortSignal, web: { searches: number; pages: number; unread: number }): WebDeps {
  const connect = async () => {
    const llm = await resolveLlm(ctx, starter);
    if (llm?.provider !== "chatgpt") throw new SignedOut();
    return llm;
  };
  // A company may be done with before the plan is needed, so a sign-out is only heard by whoever asks for the session.
  const session = () => {
    const llm = connect();
    llm.catch(() => {});
    return llm;
  };
  let llm = session();
  // One at a time: the other lanes ask too, and the plan refuses a burst.
  const gate = callGate({ provider: "chatgpt" }, 1, { signal });
  const fetchImpl: typeof fetch = (input, init) => twinFetch(input, { ...init, signal });
  const onPlan = <T>(work: (options: LlmCallOptions, model: string) => Promise<T>) => gate(async () => {
    if (!await mayGoOn()) throw new Stopped();
    const mine = llm;
    const once = async (options: LlmCallOptions) => work({ ...options, fetchImpl }, options.model ?? DEFAULT_MODELS.chatgpt);
    try {
      return await once(await mine);
    } catch (error) {
      // A session refused before its time has been renewed by now, or marked as signed out.
      if (error instanceof SignedOut || !signedOut(error)) throw error;
      if (llm === mine) llm = session();
      return await once(await llm);
    }
  });
  const pages = new Map<string, Promise<WebPage | null>>();
  return {
    signal,
    call: (prompt, tool, schema) => onPlan((options, model) => forcedToolCall(prompt, tool, schema, model, options)),
    search: (query) => {
      web.searches++;
      return onPlan((options, model) => chatgptWebSearch(query, model, { ...options, signal }));
    },
    fetchPage: (url) => {
      const read = pages.get(url) ?? fetchPage(url, signal, webPageFromHtml).then((page) => {
        if (page) web.pages++;
        else web.unread++;
        return page;
      }, (error) => { web.unread++; throw error; });
      pages.set(url, read);
      return read;
    },
  };
}

/** Look into one company: is it new here, does its website open, is it in the market, and who buys there. */
async function lookInto(ctx: ActionCtx, a: Attempt & { orgId: Id<"organizations"> }, task: WebTask, lead: Lead, deps: WebDeps, web: { out: number; nosite: number }, found: { accounts: number; people: number }) {
  const screen = (domain: string, people: FoundPerson[]) => ctx.runQuery(internal.staging.webScreen, { jobId: a.jobId, domain, people: people.map(({ fullName, email }) => ({ fullName, email })) });
  let domain = lead.domain;
  if (!task.named) {
    if (await inCrm(ctx, a.orgId, lead)) return void web.out++;
    const site = await openWebsite(lead, deps);
    if (!site) return void web.nosite++;
    domain = site.domain;
    // The page that names a company may link to another of its domains than the one it lives at.
    if (await inCrm(ctx, a.orgId, { domain }) || await blocked(ctx, a.orgId, [`canon-asks-about-the-domain@${domain}`]).then(([out]) => out)) return void web.out++;
    const { company } = await screen(domain, []);
    if (company === "staged") return;
    if (company) return void web.out++;
  }
  if (!domain) return;
  const company = { name: lead.name, domain };
  const facts = task.named ? [] : await readFacts(company, lead, task.ask, deps);
  if (outsideMarket(facts, task.ask)) return void web.out++;
  const account = { ...company, ...Object.fromEntries(facts.map((fact) => [fact.attribute, fact.value])) };
  const staged = {
    ...account, segmentIds: [segmentFor(account).id], ...(lead.nameGuessed ? { nameGuessed: true } : {}),
    discoverySources: [...(lead.found ? [{ kind: "found", ...lead.found }] : []), ...facts.map(({ attribute, sourceUrl, quote }) => ({ kind: attribute, url: sourceUrl, quote }))],
  };
  const stage = async (people: FoundPerson[]) => {
    deps.signal.throwIfAborted();
    return stagePage(ctx, a.orgId, a.jobId, "web", [staged], people.map((person) => ({ ...person, accountDomain: domain })), a.fillAttempt, { byName: true });
  };
  // Before its people: a plan that runs out on them keeps the company.
  if (!(await stage([])).length) return;
  found.accounts = 1;
  const named = await findPeople(company, task.ask, deps);
  if (!named.length) return;
  const { people: leftOut } = await screen(domain, named);
  const erased = await Promise.all(named.map(({ fullName }) => ctx.runQuery(internal.companyPeople.suppressed, { domain: companyRootDomain(domain) ?? domain, name: fullName })));
  const refused = await listed(ctx, a.orgId, named.map(({ email, linkedinUrl }) => ({ email: email ?? `canon-asks-about-the-domain@${domain}`, ...(linkedinUrl ? { linkedinUrl } : {}) })));
  const offered = named.filter((_, i) => !leftOut[i] && !erased[i] && !refused[i]);
  if (!offered.length) return;
  await stage(offered);
  found.people = offered.length;
}

const blocked = (ctx: ActionCtx, orgId: Id<"organizations">, emails: string[]) => listed(ctx, orgId, emails.map((email) => ({ email })));
/** Which of these nobody here may write to, by address or by profile. */
const listed = async (ctx: ActionCtx, orgId: Id<"organizations">, identifiers: Array<{ email: string; linkedinUrl?: string }>) =>
  (await ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId, purpose: "manual_action", identifiers })).map((verdict) => verdict.email.blocked || verdict.linkedin.blocked);

/** Whether the CRM has this company: by its website, or by its name when the CRM's has no website to tell them apart. */
async function inCrm(ctx: ActionCtx, orgId: string, { name, domain }: { name?: string; domain?: string }): Promise<boolean> {
  const client = clientFor(ctx);
  if (domain && (await client.listRegister(orgId, "account", { filter: [{ field: "domain", op: "in", value: [domain] }], limit: 1 })).rows.length) return true;
  if (!name) return false;
  const { rows } = await client.listRegister(orgId, "account", { filter: nameStartsWithAny([...new Set([name, nameKey(name)].filter(Boolean))]), limit: 200 });
  return rows.some((row) => !row.values.domain && nameKey(row.title) === nameKey(name));
}
