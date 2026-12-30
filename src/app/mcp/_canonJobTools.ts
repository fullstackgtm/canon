/**
 * Canon tools for the work that fills and keeps the CRM: researching a
 * company and populating its market, the ICP, TAM scoring, AI fields,
 * audiences, signals, and the review decisions a person makes in the app.
 *
 * Each tool groups one area's named actions. `args` passes through to the
 * Convex function the dashboard calls, whose validator checks it, so a tool
 * stays a list of names rather than a copy of each schema.
 */
import { POST as startResearch } from "../api/lead-magnet/start/route.ts";
import type { ConvexHttpClient } from "convex/browser";
import type { FunctionReference, FunctionReturnType } from "convex/server";
import { z } from "zod/v4";
import { api } from "../../../convex/_generated/api.js";
import { MAX_PLAN_COMPANIES } from "../../../convex/lib/addRecords.ts";
import { offerLines, offerProblem, type Offer } from "../../../convex/lib/calendar/offers.ts";
import { withoutUnverifiedSums, type GroupsResponse } from "../../../convex/lib/objects/views.ts";
import { savedViewHref } from "../../components/records/record-target.ts";
import { siteUrl } from "../../lib/siteUrl.ts";
import type { CanonTool, ToolRisk } from "./_canonTools.ts";
import { allRejected, bulk, mayRefuse, orNothing, plan, ran, savedRows, type Refusal } from "./_outcome.ts";

type Ref = FunctionReference<"query" | "mutation" | "action", "public">;
type ConvexStep = { kind: "query" | "mutation" | "action"; ref: Ref; args: string; fixed?: Record<string, unknown>; result?: (value: unknown, args: Record<string, unknown>) => unknown; refused?: Refusal<never>; risk: ToolRisk };
/** `local`: answered by this server, from what it ships or from several reads. */
type LocalStep = { kind: "local"; args: string; risk: "read"; run: (args: Record<string, unknown>, convex: ToolClient) => unknown };
export type ToolClient = Pick<ConvexHttpClient, "query" | "mutation" | "action">;
type Step = { kind: "server"; args: string; risk: ToolRisk } | LocalStep | ConvexStep;

export const q = (ref: Ref, args = "{}"): ConvexStep => ({ kind: "query", risk: "read", ref, args });
/**
 * A write's args text and how to read its answer (_outcome.ts). The reader may be left out only for a function that
 * answers nothing or an id: anything else could answer a refusal, so its tool must say (`ran` when it throws instead).
 */
type Told<F extends Ref, R = FunctionReturnType<F>> = 0 extends 1 & R ? [args: string, refused: Refusal<R>]
  : [R] extends [null | void] ? [args?: string] : [R] extends [string] ? [args?: string] : [args: string, refused: Refusal<R>];
const write = (kind: "mutation" | "action", ref: Ref, [args = "{}", refused]: [args?: string, refused?: Refusal<never>]): ConvexStep => ({ kind, risk: "write", ref, args, refused });
export const m = <F extends Ref>(ref: F, ...told: Told<F>): ConvexStep => write("mutation", ref, told);
export const a = <F extends Ref>(ref: F, ...told: Told<F>): ConvexStep => write("action", ref, told);

export const readAction = (ref: Ref, args = "{}"): ConvexStep => ({ kind: "action", ref, args, risk: "read" });
export const local = (run: LocalStep["run"], args = "{}"): LocalStep => ({ kind: "local", args, risk: "read", run });
export const dangerous = (step: ConvexStep): ConvexStep => ({ ...step, risk: "dangerous" });

/** The words of an offer, so that the times are found again in the email that carries them. */
function offerText(args: Record<string, unknown>) {
  const offer = z.object({ times: z.array(z.number()).min(1), minutes: z.number(), zone: z.string(), theirZone: z.string().optional(), location: z.string().optional() }).parse(args) satisfies Offer;
  const problem = offerProblem(offer);
  if (problem) throw new Error(problem);
  return { text: offerLines(offer), offer };
}

async function call(convex: ToolClient, step: Step, args: Record<string, unknown>, request?: Request) {
  if (step.kind === "server") {
    if (!request) throw new Error("Research start requires an HTTP request");
    const response = await startResearch(new Request(new URL("/api/lead-magnet/start", request.url), {
      method: "POST", headers: request.headers, body: JSON.stringify(args),
    }));
    const out = await response.json();
    if (!response.ok) throw new Error(out.error ?? "Research request refused");
    return out;
  }
  if (step.kind === "local") return step.run(args, convex);
  const value = step.kind === "query" ? await convex.query(step.ref as never, args as never)
    : step.kind === "mutation" ? await convex.mutation(step.ref as never, args as never)
      : await convex.action(step.ref as never, args as never);
  return step.result ? step.result(value, args) : value;
}

/** One tool over a set of named actions; the description lists each action's args. */
export function groupTool(name: string, summary: string, actions: Record<string, Step>): CanonTool {
  const names = Object.keys(actions) as [string, ...string[]];
  return {
    name, summary,
    title: name.replace(/^canon_/, "").replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase()),
    description: `${summary}\nActions and their args:\n${names.map((n) => `- ${n} [${actions[n].risk}]: ${actions[n].args}`).join("\n")}`,
    inputSchema: {
      action: z.enum(names),
      args: z.record(z.string(), z.unknown()).optional().describe("The action's arguments, as listed above"),
    },
    risk: names.some((n) => actions[n].risk === "dangerous") ? "dangerous" : names.some((n) => actions[n].risk === "write") ? "write" : "read",
    riskFor: (input) => actions[String(input.action)]?.risk ?? "dangerous",
    actionDescriptions: Object.fromEntries(names.map((n) => [n, actions[n].args])),
    actionRisks: Object.fromEntries(names.map((n) => [n, actions[n].risk])),
    refused: (answer, input) => {
      const step = actions[String(input.action)];
      return step && "refused" in step ? step.refused?.(answer) ?? null : null;
    },
    run: async (convex, input, request) => {
      const step = actions[String(input.action)];
      if (!step) throw new Error(`Unknown action ${String(input.action)}`);
      return call(convex, step, { ...(input.args ?? {}) as Record<string, unknown>, ...("fixed" in step ? step.fixed : {}) }, request);
    },
  };
}

const ICP_SPEC = "{ market: { industries: string[] (Leadsforge values, lowercase), employeeBands: string[] (\"1-10\"…\"10001+\"), countries: string[] (ISO, lowercase; where the company is) }, persona: { levels, departments, titles: string[], countries?: string[] (ISO, lowercase; where the buyer is) }, exclude: { industries, countries, titles: string[] }, custom?: [{ slug (an account AI field), values?: string[] (option keys, \"true\"/\"false\", or exact text), min?, max? }] }";
const ICP_OFFERING = "offering: { id, name, isDefault (follows the oldest unarchived offering), archived } or null if none is visible";
const ICP_QUERY = "a query line (docs/icp-tree.md): space-separated key:value,value clauses. Company keys: industry (one of LinkedIn's industry names, words joined by -, e.g. software-development; an unknown one is refused with the closest names), size (\"1-10\"…\"10001+\"), country (ISO, lowercase), field.<account AI field slug>:<answers> or field.<slug>:min..max; -industry and -country exclude. A segment (not an ICP) also takes region (north-america, latin-america, europe, middle-east-africa, asia-pacific; not with country), city, owner (a member id, or none) and revenue (bands: 1m-10m, 50m+); -region and -owner exclude. Person keys, inside has(…) or on a persona: level (cxo, vp, head, director, manager, owner, founder, partner), dept (e.g. sales, revenue-operations), title (a word in the job title; quote phrases: title:\"chief revenue officer\"), -title (never), location. An ICP takes company keys and one has(…), its buyer (none: C-suite to Director). A segment narrows its parent's accounts: company keys, has(…) (someone like this works there) and -has(…) (no one like this does). A persona takes person keys only: the people to reach at its parent's accounts. Example ICP: industry:software-development size:201-500,501-1000 country:us has(level:vp,head dept:revenue-operations -title:intern)";
/** The link that opens one saved list, for the person an agent made it for. */
const viewUrl = (object: unknown, viewId: unknown) => `${siteUrl()}${savedViewHref(String(object), String(viewId))}`;
const VIEW_SPEC = "{ filter: [{ field, op, value? }] (canon_list_records' grammar), sort?: { field, dir }, columns: [field apiName], layout: \"table\" | \"board\", group?: { field, bucket? } (a table: a picklist, owner, lookup, yes/no field, or a date by bucket \"day\" | \"week\" | \"month\" | \"quarter\" | \"year\"; a board: a picklist, no bucket) }";
const TAM_FILTER = "filter?: { segmentId?, status?, ownerId?, minFit?, q?, icpId?, industry?: string[], country?: string[], employeeMin?, employeeMax?, sizeBand?: string[], region?: string[], traits?: { <segmentKey>: string[] } }";

const STAGED = "jobId, then fill_status. Use approve_fill or review /dashboard/imports/<jobId> within 14 days.";
const MARKET = "market: { industries, employeeBands, countries }, persona: { levels, departments, titles, countries? } (all string arrays)";
const CSV = "object, storageId, mapping?: (field name|null)[] in column order, createCompanies?, kind?, allowUntargeted?, skipUnknownOwners?, valueMap?: [{ field, from: <cell>, to: option value or label, or \"\" to leave it out }], defaults?: { closeDate?, stage? } for new deals, restoreArchived?: true to restore the archived records the preview counts and import their rows, source?: the CRM the file was exported from (pipedrive, zoho, attio, close, or its name in lower-case letters and digits): its ID columns then say which rows are the same record and which belong together, and an owner is mapped with field owner, cents?: amounts are in cents, formats?: [{ column: position from 0, as: comma|dot for amounts and numbers (what the decimal point is), dayFirst|monthFirst for dates }], newFields?: [{ column: position from 0, label, type: text|number|currency|date|checkbox|picklist }] to keep columns as new custom fields on an account, contact or deal (needs dataModel.edit, admins only; leave their mapping null)";

export const canonJobTools: CanonTool[] = [
  groupTool("canon_prospect", "Read audience highlight settings, preview workspace ICP fit without providers, start company-only prospect research, and read its progress.", {
    highlight_settings: q(api.prospectResearch.highlightSettings, "{} -> { icps: [{ id, name, inMyAudiences, audiences: string[] }], hasAudiences }; active workspace ICPs and audiences created by you; available to every member"),
    fit_preview: readAction(api.prospectResearch.fitPreview, "{ companies: [{ domain, name?, employees?, industry?, country?, authorTitle? }] } (max 25) -> { canResearch, results: [{ domain, status: fits|no|unknown, inCrm, accountId?, fit?, icps: [{ id, name }], reasons, missing }] }"),
    start_research: a(api.prospectResearch.startResearch, '{ domain, name?, employees?, industry?, country?, source: "x", handle?, postUrl?, evidence? } -> { runId, status, shareUrl, accountId, deduplicated }', ran),
    research_status: q(api.prospectResearch.researchStatus, "{ runId } -> { runId, domain, status: running|ready|failed, events: [{ at, text }], shareUrl, accountId, error?, summary? }; workspace-scoped"),
  }),
  groupTool("canon_admin", "Changing workspace settings requires workspace.edit. Feedback and audit require permissions.manage.", {
    update_settings: dangerous(m(api.organizations.updateSettings, "{ name?, industry?, domain?, fiscalYearStartMonth?: 1..12, defaultCurrency?: ISO code, currencyDecimals?: 0..4, timezone?, syncSchedule?: daily|weekly|monthly, hierarchySource?: salesforce|hubspot|csv|manual }")),
    feedback: q(api.agentFeedback.list, "{} -> latest 50 feedback reports in this workspace"),
    audit_log: q(api.adminAudit.list, "{ paginationOpts: { numItems: 1..50, cursor: string | null }, actorId?, operation?: exact operation, start?, end?: epoch milliseconds } -> { page, isDone, continueCursor }; pass continueCursor for the next page, even when filters leave page empty"),
  }),
  groupTool(
    "canon_records",
    "Create up to 25 custom-object records, or change up to 25 ledger records per call. Create checks every row before saving and refuses the whole batch on an invalid row. Each record must be visible and writable by your role. Archive is soft delete; restore returns archived records. Unprocessed ids can be retried. update sets one change on every record; update_rows gives each its own. update, archive and restore refuse companies and people: change those with update_rows and archive them with canon_delete_record.",
    {
      employment: readAction(api.employmentChecks.forPerson, "{ contactId } -> last applicable job check, including its time and decision, or null. Reads saved results only."),
      job_changes: readAction(api.employmentChecks.suggestions, "{ cursor: null | next cursor } -> proposed job changes and cursor"),
      decide_job_change: a(api.employmentChecks.respond, "{ contactId, at, destinationId, destinationName, decision: accept | dismiss }. Copy at, destinationId (null for a new company) and result.company as destinationName from the suggestion. Accept adds a missing company and moves the profile to a new contact."),
      create: a(api.objects.createManyScoped, "{ object: custom object apiName, rows: [{ <field apiName>: value }] } -> save results (max 25)", savedRows),
      add_person: a(api.addPerson.add, "{ person: { fullName, title?, email?, linkedinUrl?, phone? }, company?: { id } | { domain, name } | { name }, idempotencyKey } -> { id, accountId? }. One person someone met, where a name is enough. Look for them by name first (canon_list_records). Someone with the same name and number, email or profile is returned, not doubled. A company known only by its name is reused when it is here, else added by its name. canon_upsert_contacts takes a list.", ran),
      add_phone: a(api.addPerson.savePhone, "{ contactId, phone, idempotencyKey } -> null. Becomes their phone, or one more number when they have one. Never replaces a number."),
      update: { ...a(api.objects.bulkScoped, "{ object, streamIds: string[], values: { <field apiName>: value } }", bulk), fixed: { op: "update" } },
      update_rows: a(api.objects.updateRowsScoped, "{ object: any but lineItem and a module's, account and contact included, rows: [{ id, values: { <field apiName>: value }, expectedVersion? }] } (max 25) -> { results: [{ id, result: { status, version, errors? } }], unprocessed: ids to send again }. Each row takes its own values and the version it was read at: a stale one answers conflict with the version it is at, and the other rows still save. id: register id for an account or contact, else stream id. canon_get_record { ids } reads the rows and versions.", bulk),
      archive: dangerous({ ...a(api.objects.bulkScoped, "{ object, streamIds: string[] }", bulk), fixed: { op: "delete" } }),
      restore: dangerous({ ...a(api.objects.bulkScoped, "{ object, streamIds: string[] }", bulk), fixed: { op: "restore" } }),
    },
  ),
  groupTool(
    "canon_integrations",
    "Requires integrations.manage. HubSpot and Salesforce syncs return after the first step. If continuing: true, counts are interim. Follow runId as _id in list_runs. On timeout check list_runs before retrying.",
    {
      salesforce_metadata: dangerous(a(api.salesforceMetadata.importMetadata, "{} -> refresh Salesforce objects and fields", ({ failed, recordService }) =>
        failed.length || recordService === "failed" ? `${failed.length} object descriptions failed, record definitions: ${recordService}` : null)),
      salesforce_object: dangerous(m(api.salesforceMetadata.setObjectSyncEnabled, "{ apiName, enabled: boolean }")),
      salesforce_preview: readAction(api.salesforceImport.preview, "{} -> object names and row counts"),
      salesforce_import: dangerous(a(api.salesforceImport.start, "{ objects?: string[] } -> jobId, poll salesforce_status", ran)),
      salesforce_status: q(api.salesforceImport.get, "{ jobId }"),
      sync_calls: dangerous(a(api.callProviderActions.syncProvider, "{ provider: gong|chorus|fathom|avoma }", ran)),
      sync_explee: dangerous(a(api.expleeActions.syncNow, "{} -> interested leads imported", ({ imported, already, skipped }) => skipped && !imported && !already ? `all ${skipped} leads were skipped` : null)),
      update_settings: dangerous(m(api.integrations.updateSettings, "{ provider: hubspot|salesforce|gong|chorus|fathom|avoma|granola, schedule: manual|hourly|daily|weekly|monthly, fieldMappings?: { <object>: { <field>: provider field } } }")),
      coverage: dangerous(a(api.enrichFreeFill.coverage, "{ runKey: fresh unique string } -> poll progress with runKey for HubSpot fill coverage")),
      progress: q(api.enrichFreeFillRuns.progress, "{ runKey }"),
      create_plan: dangerous(a(api.enrichFreeFill.createPlan, "{ includeEstimates: boolean } -> created|partial (patchPlanId), nothing_to_fill|incomplete, gaps", (result) =>
        result.status === "incomplete" ? "company lookup incomplete, no plan created"
          : result.status === "partial" ? `company lookup incomplete, partial plan ${result.patchPlanId} saved` : null)),
      import_revenue: dangerous(a(api.stripeActions.importRevenue, "{} -> import Stripe revenue, then preview_bookings", ran)),
      preview_bookings: readAction(api.stripeBookings.preview, "{} -> proposed Stripe deals for a person to approve"),
      sync_hubspot: a(api.hubspotActions.syncAll, "{ full?: boolean } -> counts and runId", ran),
      sync_salesforce: a(api.salesforceActions.syncAll, "{} -> counts and runId", ran),
      list_runs: q(api.integrations.listSyncRuns, '{ provider?: "salesforce" | "hubspot", limit?: number (max 50) }'),
      stop_sync: m(api.integrations.stopSync, '{ provider: "salesforce" | "hubspot", expectedRunIds: string[] } -> { stopped }: refuses if the in-flight run set changed', ran),
    },
  ),
  groupTool(
    "canon_event_agents",
    "Event agents answer account AI fields.",
    {
      list: q(api.agentTurns.list),
      turns: q(api.agentTurns.turns, "{ agentId } -> latest 25 turns"),
      create: dangerous(m(api.agentTurns.create, "{ label, fieldSlugs: string[1..10], turnsPerDay: 1..500 } -> agentId", ran)),
      archive: dangerous(m(api.agentTurns.archive, "{ agentId }")),
      set_crm_trigger: dangerous(m(api.agentTurns.setCrmTrigger, "{ agentId, trigger: { event: deal.stage_changed, toStage? } | null }")),
      set_routing: dangerous(m(api.agentTurns.setRouting, "{ agentId, audienceId: id|null, rule: { fieldSlug, op: equals|contains, value } | null }")),
      set_slack: dangerous(m(api.agentTurns.setSlack, "{ agentId, mode: all|qualified|failures|null }")),
      set_paused: dangerous(m(api.agents.setPaused, "{ agent: { agentId } | { fieldSlug }, paused: boolean }")),
      test_run: dangerous(m(api.agentTurns.testRun, "{ agentId, payload: JSON string with domain } -> spends owner plan, follow turnId in turns { agentId }",
        ({ status }) => status === "skipped" ? "test skipped, see turns for the reason" : null)),
    },
  ),
  groupTool(
    "canon_field_standards",
    "Consolidate CRM columns. Poll get { id } for discovery, preview (run) and writes (history by runId).",
    {
      list: q(api.fieldConsolidations.list),
      get: q(api.fieldConsolidations.get, "{ id }"),
      create: m(api.fieldConsolidations.create, "{ concept } -> id, starts discovery"),
      rediscover: m(api.fieldConsolidations.rediscover, "{ id, keywords: string[] }"),
      rename: m(api.fieldConsolidations.rename, "{ id, concept }"),
      remove: dangerous(m(api.fieldConsolidations.remove, "{ id }")),
      define: m(api.fieldConsolidations.define, "{ id, from: column key, destinations: [{ column, mode: off|shadow|review }], sources: column keys[] }"),
      set_destinations: m(api.fieldConsolidations.setDestinations, "{ id, destinations as define }"),
      set_sources: m(api.fieldConsolidations.setSources, "{ id, sources: column keys[] }"),
      set_map: m(api.fieldConsolidations.setMap, "{ id, entries: [{ from, to: string|null, origin: auto|ai|user, confidence: 0..1 }] }"),
      set_scales: m(api.fieldConsolidations.setScales, "{ id, scales: [{ column, factor, origin: auto|user }] }"),
      set_policy: m(api.fieldConsolidations.setPolicy, "{ id, policy: { mode: blanks|overwrite, protectedValues: string[], minConfidence, combine?: first|mean|median|min|max, tolerance? } }"),
      suggest: dangerous(a(api.fieldConsolidationActions.suggest, "{ id, ai: boolean }", ({ added, ai, detail }) => {
        if (ai !== "failed" && ai !== "no_llm") return null;
        const why = detail || (ai === "no_llm" ? "no model connected" : "AI mapping failed");
        return added ? `${why} (${added} mappings saved)` : why;
      })),
      preview: dangerous(a(api.fieldConsolidationActions.preview, "{ id } -> runId. Saves the standard’s values on matched Canon records and replaces the prior preview and CSV.")),
      apply_run: dangerous(m(api.fieldConsolidations.applyRun, "{ id, runId } -> poll get with id for CRM writes")),
      undo_run: dangerous(m(api.fieldConsolidations.undoRun, "{ id, runId }")),
      create_undo_plan: a(api.fieldConsolidationActions.createUndoPlan, "{ id, patchPlanId } -> reversal patch plan", ran),
    },
  ),
  groupTool(
    "canon_research",
    "Research a company's website into an ICP and market, then claim it into this workspace: the claim imports the market's accounts and starts populating the CRM with buyers from free sources (hours; watch with status). Use once per workspace, with the workspace's own company domain.",
    {
      start: { kind: "server", risk: "write", args: "{ domain: string } -> { token }" },
      session: q(api.researchSessions.get, "{ token: string } (the research's status, ICP and market)"),
      claim: m(api.researchSessions.claim, "{ token: string } (call once research is ready; applies the plan and starts import)", ran),
      status: q(api.researchView.forMyOrg, "{} (the claimed research's import and population progress)"),
    },
  ),
  groupTool(
    "canon_icp",
    "The workspace's ICPs: distinct pockets of the market, each a tree: the ICP (companies and its buyer), segments that narrow its accounts, and personas, the people to reach inside them. Every node is one query line, the same text the ICPs page shows and edits. An account is in an ICP only when it meets every criterion (unknown values and unanswered AI fields count as not met); inside, fit ranks how central it is; outside every active ICP, fit is 0. An ICP can name the offering it sells. Changing that choice leaves fit unchanged. The default ICP starts Add records. Also legacy scoring profiles, top accounts by fit, and 'challenge my ICP' (proposed changes to accept or dismiss). List an ICP's accounts with canon_tam facets or AI-field runs using filter.icpId.",
    {
      list: q(api.icps.list, `{} -> { canEdit, icps (each with ${ICP_OFFERING}), research }`),
      tree: q(api.icpTree.list, `{} -> { canEdit, icps (each with its query and ${ICP_OFFERING}), nodes: [{ _id, icpId, parentId? (the segment it sits under; none: under the ICP), kind: segment|persona, name, query, role?, pointOfView?, offer? }] }`),
      tree_counts: readAction(api.icpTree.counts, "{} -> { nodes: [{ id, accounts, people (personas) }], overlaps: [{ a, b, accounts }] (accounts each pair of siblings shares) } | null (record service too old)"),
      add_node: m(api.icpTree.createNode, `{ icpId, parentId? (a segment; none: directly under the ICP), kind: "segment"|"persona", name, query: ${ICP_QUERY}, role? (a persona's part, e.g. "Champion"), pointOfView?, offer? }`),
      update_node: m(api.icpTree.updateNode, "{ nodeId, name?, query?, role?, pointOfView?, offer? }"),
      remove_node: dangerous(m(api.icpTree.removeNode, "{ nodeId } (removes what sits under it too)")),
      stats: readAction(api.icps.stats, "{} -> { gates: [{ id (icpId), members, unverified }] } (active ICPs; unverified = would pass but a value is unknown)"),
      ranking_gaps: readAction(api.icps.rankingGaps, "{} -> { total, ranked, hasIcp, missing: { industry?, country?, employees? } (accounts without it), incomplete (accounts missing any), outside: { accounts, atLeast? } (nothing missing, but no ICP is for them), buyers: [{ name (ICP), accounts (in its market with no matching person) }], fillable (accountIds for read_websites) }. Accounts nobody has looked up yet are looked up in the free company data in the background; read again in a minute."),
      read_websites: a(api.companyBasics.read, "{ accountIds (at most 4) } -> [{ id, name, facts: [{ attribute: industry|country|employees, value, quote, sourceUrl }], failed? }]. Reads each company's public site on your ChatGPT plan for what your ICPs check and the account lacks. Saves nothing: check that each quote says what the value claims, then save the ones that hold with save_website_facts.", ran),
      save_website_facts: a(api.companyBasics.save, "{ accounts: [{ id, facts: [as read_websites returned them, only those you checked] }] (at most 4) } -> { saved, kept, rejected: [{ id, name, attribute?, reason }] }. Checks that each quote is on the page read_websites saved, then writes the value with it as evidence; whether the quote means the value is yours to check. kept = someone filled the field meanwhile.",
        ({ saved, kept, rejected }) => allRejected({ unchanged: saved + kept, rejected })),
      create: m(api.icps.create, `{ name, offeringId? (visible unarchived offering record id, defaults to the oldest unarchived offering), description?, pointOfView? (what you believe about this buyer's problem, 1-2 sentences; deal outreach drafts open from it), offer? (the one free thing a first touch may offer this buyer, e.g. "a one-page check of which plans to cut"), query: ${ICP_QUERY} (or spec: ${ICP_SPEC}), active?: boolean }`),
      update: m(api.icps.update, `{ icpId, offeringId? (visible unarchived offering record id, null restores the default), name?, description?, pointOfView? ("" clears it), offer? ("" clears it), query? (or spec?), active?: boolean }`),
      duplicate: m(api.icps.duplicate, "{ icpId } (copies the ICP and its offering choice, without segments or personas, and starts it inactive)"),
      set_default: m(api.icps.setDefault, "{ icpId }"),
      remove: dangerous(m(api.icps.remove, "{ icpId }")),
      derive_from_website: a(api.icpActions.deriveFromWebsite, "{ domain } (saved off unless it is the first ICP)", ran),
      import_research: m(api.icps.importFromResearch, "{} (saves the claimed signup research's ICP)"),
      import_findings: m(api.icps.createFromFindings, "{ text: the research someone copied from canoncrm.com, whole } -> icpId (saves its ICP, and the website and first offering where the workspace has none; a website guessed from an email address is replaced; refused if the workspace already has the ICP from research on that website)"),
      suggestion: q(api.icpSuggestions.current, "{} -> { suggestion: { _id, domain, status: running|ready|failed|accepted|dismissed, name?, summary?, spec?, error? } | null, domain: { domain, source, stored } | null, hasIcps, canEdit, needsChatgpt (connect a ChatGPT plan before suggest) }"),
      suggest: m(api.icpSuggestions.request, "{ retry?: boolean, domain?: the company's website, saved in place of the one the workspace has (needs permission to change workspace settings) } -> suggestionId | null (starts a background ICP suggestion from the workspace domain when it has no ICP; poll suggestion)", orNothing("no suggestion started: an ICP already exists, signup research has one to save (import_research), the workspace has no website domain, no AI plan is connected, or your role cannot edit ICPs")),
      accept_suggestion: m(api.icpSuggestions.accept, "{ suggestionId, name? } -> icpId (saves a ready suggestion; refused once the workspace has an ICP)"),
      dismiss_suggestion: m(api.icpSuggestions.dismiss, "{ suggestionId }"),
      profiles: q(api.icp.listProfiles),
      profile: q(api.icp.getProfile, "{ profileId }"),
      create_profile: m(api.icp.createProfile, "{ name, description?, attributes: [{ field, operator, value, weight }], isDefault: boolean }"),
      update_profile: m(api.icp.updateProfile, "{ profileId, name?, description?, attributes?, isDefault? }"),
      top_accounts: q(api.icp.getTopAccounts, "{ limit? }"),
      challenge: m(api.icpChallenge.start, "{}", ran),
      challenge_latest: q(api.icpChallenge.latest),
      challenge_accept: m(api.icpChallenge.accept, "{ runId, index } (searches and imports the market, or saves it as an ICP where data search is off)"),
      challenge_dismiss: m(api.icpChallenge.dismiss, "{ runId, index, reason? }"),
    },
  ),
  groupTool(
    "canon_tam",
    "The total addressable market: segments (traits accounts are scored on), breakdowns, and scoring or revenue-estimate runs over a scope of accounts.",
    {
      preview_market: dangerous(a(api.addRecords.previewMarket, `{ ${MARKET}, exclude?: { industries, countries, titles } } -> how many people match and five of them; holds nothing. To find buyers go straight to start_market, which is free too: this is one more thing for a person to approve, so only for someone who asks how large a market is. Not on a ChatGPT plan`, ran)),
      start_market: dangerous(a(api.addRecords.startMarket, `{ same as preview_market, icpKey?: the saved ICP it comes from, whose daily imports then skip whoever the review leaves out for 90 days } -> ${STAGED} Free, and nothing is added until the review. Without a data source it searches the web on the ChatGPT plan of the person you act for, for up to ${MAX_PLAN_COMPANIES} companies: ask them first. Each result has discoverySources, the page and sentence it was read on; what no page states is null.`, ran)),
      start_accounts: dangerous(a(api.addRecords.startAccounts, `{ text: company domains (at most ${MAX_PLAN_COMPANIES} on a ChatGPT plan), persona, exclude? as in preview_market } -> ${STAGED}`, ran)),
      set_seat_price: m(api.tamSettings.setSeatPrice, "{ seatPriceUsd: annual USD per employee up to 1000000, or null to reset }"),
      provider_tests: q(api.providerTests.catalog, "{} -> paid sources, test allowance and recent tests"),
      test_provider: dangerous(a(api.providerTests.run, "{ provider, market, persona as preview_market } -> spends test allowance, see testId in provider_tests", ({ error }) => error ? `${error}. Test recorded, check allowance before retrying` : null)),
      paid_sources: q(api.paidRuns.sources, "{} -> eligible providers, creditsPerRecord and minRunCapCredits"),
      start_paid: dangerous(a(api.paidRuns.start, `{ provider, ${MARKET}, capCredits: maximum to spend, confirmedCreditsPerRecord: price from paid_sources } -> ${STAGED} Charges for unique new contacts kept for review, even if never imported. Check recent_fills before retrying.`, ran)),
      recent_fills: q(api.addRecords.recentFills, "{} -> staged jobs with review state, status, detail and retryAt (epoch ms) if scheduled. Check before retrying."),
      fill_status: q(api.staging.run, "{ jobId } -> review state and fill { status, detail, retryAt? (epoch ms), phases }, choices (changes when the search ends or runs again, and with each one-by-one choice), latest approval { status, added, refused, detail } until retry. Check fill.status even when state is ready."),
      sample_fill: q(api.staging.rows, "{ jobId, kind: account|contact, limit? (max 100), cursor?: next from the page before, show?: out|in (only the ones left out, or picked), selection: { region?, industry?, sizeBand?, seniority?, department? (string arrays), existing?: new|existing, keywords? as count_fill, only?: picked } } -> { rows: [{ id, kept, facts }], next }. Read on while next is set, even after a short page"),
      fill_by_company: q(api.staging.byCompany, "{ jobId, selection as sample_fill, from?: next from the page before } -> for a findBuyers job: { companies: [{ id, name, domain, found, people: [{ id, fullName, title, kept, existing, why }], more }], next }. found 0 means nobody was found there"),
      count_fill: readAction(api.staging.countSelection, "{ jobId, selection as sample_fill plus accountsWithContacts?: boolean, keywords?: { title?, company? } each { include?: string[], exclude?: string[] } } -> cells: count, and out or in for records chosen one by one"),
      choose_fill: m(api.staging.choose, "{ jobId, ids: up to 100 row ids from sample_fill, keep: boolean, selection as approve_fill } -> choices. Leaving out a company leaves out its people, and keeping a person keeps their company", ran),
      approve_fill: dangerous(m(api.staging.approve, "{ jobId, selection as count_fill, or { only: picked } to add only what choose_fill kept, counted?: { accounts, contacts }, choices: from fill_status once state is ready, read before counting, or from choose_fill; refuses if results or choices changed since } People left out of a search from an ICP are passed on: its daily imports skip them for 90 days. With only: picked, those never kept are not, and fill_status then answers open: true: choose_fill and approve_fill again adds more until expiresAt. -> poll fill_status with original jobId", ran)),
      discard_fill: dangerous(m(api.staging.discard, "{ jobId } -> purge staged rows, follow fill_status")),
      direct_fill: q(api.addRecords.directFill, "{ jobId } -> direct population status"),
      stop_fill: m(api.populateActions.stop, "{ jobId } -> follow fill_status (staged) or direct_fill with jobId", (result) => result?.stopped === false ? "nothing left to stop" : null),
      start_suggestions: dangerous(m(api.tamSuggestions.start, `{ ${TAM_FILTER.replace("filter?", "filter")} } -> runId, check list_suggestions before retrying (uses your plan)`, ran)),
      segments: q(api.tam.segments),
      jobs: q(api.tam.jobs),
      facets: readAction(api.tam.facets, `{ groupBy, limit?, ${TAM_FILTER} }`),
      create_segment: m(api.tam.createSegment, "{ label, criterion }", ran),
      ensure_jtbd: m(api.tam.ensureJtbd, "{}", ran),
      start_job: m(api.tam.startJob, `{ kind: "segment" | "revenue", segmentKey? (for segment), ${TAM_FILTER.replace("filter?", "filter")} }`, ({ jobId }) => (jobId ? null : "no run started: account scoring is not set up on this Canon")),
      cancel_job: m(api.tam.cancelJob, "{ jobId }"),
      list_suggestions: q(api.tamSuggestions.latest, "{} -> the latest recommendation run and its indexed suggestions"),
      accept_suggestion: m(api.tamSuggestions.add, "{ runId, index }: once the run is done, saves one existing recommendation as a segment; starts no research", ran),
    },
  ),
  groupTool(
    "canon_ai_fields",
    "AI fields: a question researched for every account or contact in a scope, with cited answers. Runs spend the starter's ChatGPT plan, which costs no credits; without one they use Canon's research model at 1 workspace credit per answer found.",
    {
      list: q(api.researchAgents.list),
      create: m(api.researchAgents.create, '{ label, kind: "classify" | "qa", question, options?: [{ key, label, description? }], answerType?: "text" | "number" | "boolean", entityType?: "account" | "contact" }', ran),
      update: m(api.researchAgents.update, "{ slug, label, question, options?: [{ key, label, description? }] (classify: keep every existing key; new keys add options), askAgain?: true to make every record count as unanswered }"),
      run: m(api.researchAgents.startRun, `{ slug, ${TAM_FILTER} (accounts) | contacts?: { kind: "all" } | { kind: "view", viewId } | { kind: "ids", ids }, capCredits?: without a ChatGPT plan, the most the run may spend at 1 credit per answer (default 100) }`, mayRefuse),
      probe: m(api.researchAgents.startProbe, `{ slug, ${TAM_FILTER} (accounts) | contacts?: same as run }: research a random 25 of what run would, then read the verdict in runs`, mayRefuse),
      runs: q(api.researchAgents.runs, "{ slug }"),
      watch_ticket: readAction(api.piRuntime.watch, "{ runId }: a fresh 60-second WebSocket ticket for an enabled Pi run's progress counts"),
      cancel_run: m(api.researchAgents.cancelRun, "{ runId }"),
      answers: readAction(api.researchAgents.answersScoped, "{ slug, limit? }: the answers on records you can see"),
      contact_answers: readAction(api.researchAgents.contactAnswersScoped, "{ slugs: string[], recordIds: string[] }"),
      set_refresh: m(api.researchAgents.setRefresh, '{ slug, cadence: "weekly" | "monthly" | null }'),
      remove: dangerous(m(api.researchAgents.remove, "{ slug }")),
    },
  ),
  groupTool(
    "canon_views",
    "Saved views are the lists a person keeps of an object's records: filters, sorting, columns and an optionally grouped table or board. Private to their creator until shared with the workspace. After you save one, give the person its url: it opens exactly that list. They also find it by name under Saved lists on Accounts, People and Opportunities. `groups` reads an object's records grouped by one field with a count per group. Deal sums in cents require one visible currency for all priced deals. A null sum means the total is unavailable. Group by currency to see separate totals. A group's records are canon_list_records with the group's key added as a filter (eq the key, empty for null, or gte/lt the bucket's first day for a date).",
    {
      list: {
        ...q(api.savedViews.list, "{ object } -> [{ _id, name, shared, mine, spec, url }]"),
        result: (value, { object }) => (value as FunctionReturnType<typeof api.savedViews.list>).map((view) => ({ ...view, url: viewUrl(object, view._id) })),
      },
      create: {
        ...m(api.savedViews.create, `{ object, name, shared: boolean, spec: ${VIEW_SPEC} } -> { viewId, url }`),
        result: (viewId, { object }) => ({ viewId, url: viewUrl(object, viewId) }),
      },
      update: m(api.savedViews.update, `{ viewId, name?, shared?, spec? } (its creator or an admin)`),
      remove: dangerous(m(api.savedViews.remove, "{ viewId } (its creator or an admin)")),
      groups: {
        ...readAction(api.objects.groups, "{ object, filter?: [{ field, op, value? }], group: { field, bucket? } } -> { groups: [{ key, count, sum }], rows, sum, summed, truncated, currencies?: { groups (same order), total }, partialSums? (some sums could not be verified) }"),
        result: (value) => withoutUnverifiedSums(value as GroupsResponse),
      },
    },
  ),
  groupTool(
    "canon_audiences",
    "Audiences: saved contact lists (filters as in canon_list_records) to export or push to a sequencer campaign: provider \"instantly\" (the default), \"emailbison\" or \"smartlead\", each connected in Integrations. Each is private to its creator until shared; create_from_icp starts one from a saved ICP (filter accountIcpIds).",
    {
      list: q(api.audiences.list),
      create: m(api.audiences.create, "{ name, filter: [{ field, op, value? }], viewId?, related?: [{ path: \"company\", filter } | { path: \"company.deals\", has: \"some\" | \"none\", filter }] }: deal conditions count Canon company links and CRM-synced deals within caller access; some requires a match and none requires no match"),
      create_from_icp: m(api.audiences.createFromIcp, "{ icpId }: a private audience of the people at the ICP's accounts"),
      suggestions: q(api.audiences.suggestions, "{} -> [{ id, icpId, name, why, filter }]: ready-made audiences from active ICPs that you have not saved; save one with create { name, filter }"),
      preview_definition: readAction(api.audienceActions.previewDefinition, "{ filter } -> { total, withEmail, limit (the audience size limit), sample: [{ id, fullName, title, company }] }: an unsaved definition's size as you see it; saves nothing"),
      update: m(api.audiences.update, "{ audienceId, name?, filter?: [{ field, op, value? }], shared?, related?: [{ path: \"company\", filter } | { path: \"company.deals\", has: \"some\" | \"none\", filter }] }: deal conditions count Canon company links and CRM-synced deals within caller access; some requires a match and none requires no match"),
      history: q(api.audiences.history, "{ audienceId }"),
      used_in: q(api.audiences.usedIn, "{ audienceId }: in-force uses and bounded history"),
      remove: dangerous(m(api.audiences.remove, "{ audienceId }: permanently delete an audience and hand-added membership; refuses in-force uses; keeps history")),
      campaigns: readAction(api.audienceActions.campaigns, "{ provider? }"),
      preview: readAction(api.audienceActions.preview, "{ audienceId, campaignId?, provider? } -> { total, withEmail, customVariables, computedAt, push (with a campaignId) }: counted now, as you see it"),
      push: dangerous(a(api.audienceActions.push, "{ audienceId, campaignId, expectToSend: number (the preview's count), provider? }", ({ sent, rejected, unconfirmed }) =>
        unconfirmed ? `the campaign took ${unconfirmed} contacts without saying which, so none of that batch is recorded as sent; look at the campaign before pushing again` : !sent && rejected ? `the campaign rejected all ${rejected} contacts` : null)),
      export_csv: a(api.audienceActions.exportCsv, "{ audienceId }", ran),
      export_view_csv: readAction(api.audienceActions.exportViewCsv, "{ filter: [{ field, op, value? }], related? } -> { csv, count }: visible contacts matching the filter and related conditions; saves nothing"),
    },
  ),
  groupTool(
    "canon_csv_upload",
    "Import a CSV with imports.run and full read visibility. POST file bytes to generate_url's result, then claim the returned storageId with the file's base64 SHA-256.",
    {
      generate_url: m(api.csvImports.generateUploadUrl, "{} -> upload URL"),
      claim: m(api.csvImports.claimUpload, "{ storageId, sha256 } -> preview"),
      discard: m(api.csvImports.discardUpload, "{ storageId } deletes an upload no import was started from"),
      preview: readAction(api.csvImports.preview, `{ ${CSV} } -> review mapping, counts and problems before start. unknownValues need a valueMap entry; formats: columns to check, each with a cell and how it reads. as: null means it could be either (12.000, 03/04/2026): ask your person, then send formats in preview and start alike, or its rows fail; also lists the other objects this file has columns for: import account, then contact, then deal. columns: per column, unknown: true when Canon has no field for it (whatever mapping and newFields you sent), with a proposed type, the object it describes, a free label per object, and misfits (values that don't fit a type). Tell your person about unknown columns, and send the ones to keep as newFields with the import of that object, in preview and start alike. Fields are made with the first row that fills them; the same file finds them again. kept: the apiNames newFields fill, for canon_list_records filters. Moving from another CRM: pass source on every file, in the order account, contact, deal, activity (kind note, task, call or meeting)`),
      start: a(api.csvImports.start, "{ preview args with mapping required, addOwners?: newOwners emails for deals, fileName?: shown under Past imports, with source also sourceLabel? } -> jobId, then status. Retry with the same storageId while running.", ran),
      status: q(api.csvImports.job, "{ jobId, storageId? (detect interruptions), page?: 0 or nextPage } -> progress and failures [{ row, name, message }]. Follow nextPage until null after completion. failuresWithheld means access denied. If failuresIncomplete, the list is still saving or was cut short. Read status again shortly."),
      past: q(api.importUndo.list, "{} -> imports by file, newest first, each part with its jobId, object, records created and changed, undo state and mayUndo"),
      records: q(api.importUndo.records, "{ jobId, kept?: true for only what an undo left, paginationOpts: { numItems, cursor } } -> each record the import created or changed, and why an undo kept it"),
      undo_preview: readAction(api.importUndo.preview, "{ jobId, only?: true for this part and not its whole file } -> records an undo would archive and put back by object, those it would keep by reason, how many of the kept get some values back (partly), and the members and new fields it leaves. Changes nothing"),
      undo: dangerous(a(api.importUndo.start, "{ jobId, only? }: archive the records this import created and put back the values it changed. Anything worked on since stays. Show your person undo_preview's numbers first -> undoJobId; read past for the outcome", ran)),
    },
  ),
  groupTool(
    "canon_email",
    "Use your linked mailbox and a visible contact's current email. Check Drafts or Sent before retrying.",
    {
      accounts: q(api.emailAccounts.mine, "{} -> your accounts and daily cap, use account _id. One with provider imap sends what you write to one person; sequences need Gmail or Outlook. configured false: no mailbox can be linked here, so your person sends from their own mail program and you record_sent"),
      write_first: a(api.emailDraftActions.firstEmail, "{ contactId, dealId? (reads that deal's calls and next step too), about? (the id of a call or meeting to follow up on), channel?: \"linkedin\" (a note short enough for an invitation, with subject \"\") | \"text\" (a text or WhatsApp message your person sends from their own phone, with subject \"\"), language?, timeZone? } -> { subject, body, kind, language, sources: { label, at, words }[], read, quote }: the message that fits what happened with them last, written on your ChatGPT plan (canon_home start says whether one is connected; without it, write the email yourself). kind says which: recap (after a call or meeting), again (your last email has no answer), enquiry (their website form), next, or first when nothing has happened. sources are the timeline entries it came from, quote the sentence on their site. It is in the language they last wrote in, else the one you last wrote to them in, else English; for a first email to someone who works in another language pass language, a code such as de. Ask your person for what it leaves in [brackets]. Nothing is saved or sent.", ran),
      write_answer: a(api.emailDraftActions.answer, "{ contactId, theirs?, dealId?, language?, timeZone? } -> { subject, body, language, sources }, or { needsTheirs } when Canon holds only the subject: ask your person what the reply says and pass it as theirs. An answer to their reply that waits for you, written on your ChatGPT plan from that conversation in your own mailbox, in the language they wrote in unless you pass another (a code such as de). Ask your person for what it leaves in [brackets]. Nothing is saved or sent.", ran),
      draft: a(api.emailActions.draftToContact, "{ accountId, contactId, subject, body, after?, cc?: string[] (without a deal), deal?: { id, cc?: string[] }, offer? (times to offer, their lines already in body: see offer_text) } -> finish in your mailbox", ran),
      send: dangerous(a(api.emailActions.sendToContact, "{ accountId, contactId, subject, body, after? (last's sent.id), cc?: up to 5 addresses (without a deal, such as the others on the email it answers), deal?: { id, cc?: up to 5 addresses }, offer? (times to offer, their lines already in body: see offer_text) } -> { ok, threaded }: sends now, check contact timeline. With deal it is on that deal too; a PDF is attached by a person, in the message box on their page or the deal's. Your signature (accounts) isn't added, so end body with it. With after it joins that email's thread when the mailbox, address and subject (or \"Re: \" and it) are the same. An answer to their reply that waits (canon_home) joins its thread by itself, from the mailbox it came to and under its subject. threaded false: it went as a new email", ran)),
      write_language: readAction(api.emailHistory.language, "{ contactId } -> { language: a code such as de | null }: what write_first and write_answer would write to them in; null matches their own words"),
      last_note: readAction(api.emailHistory.lastNote, "{ contactId, dealId?, about? (a call's or meeting's id) } -> { note: { label, at, words } | null }: the latest call, meeting or note about them, or the deal, to write from without a plan"),
      last: readAction(api.unanswered.last, "{ contactId } -> { channel: email | linkedin | text, app? (of a text: sms | whatsapp), subject, body, to, sentAt, failed (that address doesn't work), returned (this email was turned away, the address may work), backOn, unread: { address, from, until } | null (mail Canon could not read, which may hold their answer), own, sent: { id, accountId } | null } | null: your person's latest email, LinkedIn message or text to them that has no reply seen, to write a second one after"),
      record_sent: a(api.unanswered.recordSent, "{ contactId, subject, body, cc? (without a deal), deal?: { id, cc? }, offer? (times to offer, their lines already in body: see offer_text) }, or { contactId, channel: \"linkedin\", body } for a message or invitation note, or { contactId, channel: \"text\", app: \"sms\" | \"whatsapp\", body } for one from their own phone: your person says they sent this themselves, from their own mail program, on LinkedIn or from their phone, so it goes on the timeline and Home brings the person up in 3 days. When a follow-up of theirs that asked for this is still open, ask whether to complete it. Never record one they didn't say they sent, or one sent from a mailbox linked to Canon, which logs those itself", ran),
      record_received: a(api.unanswered.recordReceived, "{ contactId, app: \"sms\" | \"whatsapp\", body }: your person says this buyer texted them, and body is what they wrote: it goes on the timeline as told by your person, and whatever your person waited on with them is answered. For an answer to a text in canon_activities no_reply use no_reply_answered instead. Then offer to write back, a follow-up, a meeting or a deal. If they asked to be left alone, canon_activities do_not_contact. Never record one your person didn't tell you of", ran),
      offer_text: local((args) => offerText(args), "{ times: [epoch ms], minutes: 15 | 30 | 45 | 60 | 90 | 120, zone: your person's IANA time zone, theirZone?: the buyer's, only when known, location? } -> { text, offer }: put text in body as it is and pass offer with the email. Then canon_activities offered_times has them when they answer. Times come from canon_activities free_times or from your person"),
      invitation: readAction(api.meetingInvitations.look, "{ meetingId, zone: your person's IANA time zone, accountId? } -> { held (who has the meeting in their calendar, and whether they accepted), off (who was told it is canceled), unsettled (an email about it nobody confirmed: settle it first), steps: [{ kind: invite | update | cancel, to, name, subject, body, from, problem }] }: place (null: the meeting says no place, so tell your person the buyer won't know where to join, and set location on the meeting first): what the person a planned meeting is with should be told now, with exactly the email that would go. After a meeting moved or was canceled, its step changes the event they have"),
      send_invitation: dangerous(a(api.meetingInvitations.send, "{ meetingId, zone, accountId (the step's from.accountId), to, subject, body } (one of invitation's steps, word for word): sends that email with the calendar invitation, change or cancellation, now, from the linked mailbox. Refused when the meeting changed since. Show your person the email first", ran)),
      set_signature: m(api.emailAccounts.setSignature, "{ accountId, signature } (your own mailbox; an empty one takes it off)"),
      for_deal: readAction(api.dealEmails.forDealScoped, "{ dealId } -> { log, answers }: the emails sent on a deal, to whom, who was in copy, their files (id, name), and whether each was answered or failed"),
      open_file: readAction(api.dealEmails.openFile, "{ fileId (from for_deal, or a sent email on a person's timeline) } -> { url }: a download link, good for 15 minutes"),
      unconfirmed: readAction(api.dealEmails.unconfirmedScoped, "{ dealId } or { contactId } -> your emails from this deal, or with files to this person on none, that the mailbox never confirmed: nothing more goes to that person from there until settle"),
      settle: m(api.dealEmails.settle, "{ sendId, went }: what your person saw in their Sent folder. went: true puts it on the timeline; false returns { draft } to send again, or went: true when the mailbox has it after all. Never answer without asking them", ran),
    },
  ),
  groupTool(
    "canon_signals",
    "Buying signals (job-board hiring) and the heat score for top accounts, and signal watches: a yes-or-no question asked of each account weekly (an account AI field) with a rule that tasks the account's owner when the answer turns yes. watch_catalog lists the starters and what the workspace watches; watch makes one from a starter key or your own label and question (admins). A watch answers nothing until you run its field on the accounts to watch with canon_ai_fields \"run\", and its rule stays paused until a person resumes it on the Automations page.",
    {
      backtest: readAction(api.signalBacktest.run, "{ windowDays?: 7..365 }"),
      strong: q(api.shell.strongSignals),
      set_strong: m(api.signalBacktest.setStrong, "{ classes: string[] from backtest }"),
      check_first: readAction(api.signalWatches.checkFirst, "{ key, icpId? } -> scope count, weekly/monthly findings and credits, history/default basis and same-source overlap. No paid provider calls; overlap samples are labelled."),
      watch_catalog: q(api.signalWatches.catalog, "{} -> { templates: [{ key, label, question, task, group, watching: { slug, attribute, refresh } | null }], custom: [...], canInstall }"),
      watch: m(api.signalWatches.watch, "{ key } | { label, question (yes or no, about one company), task? (the owner's task when it turns yes) }, filter? (the accounts to watch, as canon_list_records filters accounts, e.g. { icpId } or { minFit: 70 }; with it the watch asks them within the hour and any new ones weekly) -> { slug, attribute, ruleId, next }", ran),
      set_scope: m(api.signalWatches.setScope, "{ slug, filter | null } (give an account AI field a lasting scope, asked from the next hourly check and then on its cadence; null clears it)"),
      status: q(api.signals.status),
      set_enabled: m(api.signals.setEnabled, "{ enabled: boolean }"),
      check_now: m(api.signals.checkNow, "{}", orNothing("no check started: one is already running, or signal sources are not set up on this Canon; read status")),
      for_account: readAction(api.signals.forAccountScoped, "{ domain }"),
      heat: readAction(api.signals.heatByDomainScoped, "{ domains: string[] } -> heat and growth by domain, for the companies you see"),
    },
  ),
  groupTool(
    "canon_review",
    "Decisions a reviewer makes in the app: accept or reject proposed facts (see canon_review_queue), and approve, reject or apply a patch plan (see canon_patch_plans). Applying writes the approved operations to the connected CRM.",
    {
      decide_facts: a(api.canonGate.decideScoped, '{ decisions: [{ factId, status: "accepted" | "rejected" }] }', ({ decided, skipped }) => (!decided && skipped ? `no fact was decided: ${skipped} were already decided or changed since` : null)),
      resolve_contested: a(api.canonGate.resolveContestedScoped, "{ factId } (makes that fact the field's value)", ran),
      decide_plan: dangerous(m(api.patchPlans.approve, '{ patchPlanId, decision: "approved" | "rejected", reason?, approvedOperationIds?: string[] }', ran)),
      revoke_approval: m(api.patchPlans.revokeApproval, "{ patchPlanId, reason? }", ran),
      apply_plan: dangerous(a(api.patchPlanActions.apply, "{ patchPlanId } (an approved plan)", plan)),
    },
  ),
];
