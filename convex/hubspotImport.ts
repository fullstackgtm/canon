/**
 * Bring a whole HubSpot portal across (CP12): the import run's state and its writes. The steps that read HubSpot
 * are hubspotImportActions.ts; the order and the mapping are lib/hubspotImport.ts. Nothing here writes to HubSpot.
 */
import { holdWakes } from "./lib/heldWakes";
import { connectRequired } from "./lib/connectRequired";
import { can, refusal } from "./lib/capabilities";
import { ConvexError, v } from "convex/values";
import type { FunctionReturnType } from "convex/server";
import { type MutationCtx, internalAction, internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, requireCap } from "./lib";
import { accessFor, requireUnrestricted } from "./permissions";
import { narrowsReads } from "./lib/access";

import { edgeStore, mergedRecords } from "./associations";
import { dealOfStream, legacyRolesOf } from "./dealCommittee";
import { applyEdgeCommand, seedDealRoles, type EdgeCommand } from "./lib/objects/associations";
import { DEAL_ROLES, STANDARD_OBJECTS, resolveObjectDef, type DealRole, type OrgObjectExtension } from "./lib/objects/registry";
import { fromStored, toStored } from "./lib/objects/validators";
import { ID } from "./lib/canon/identity";
import { asEntry, asState, loadDef } from "./objects";
import { crmEmail, logCrmEmails } from "./lib/crmEmails";
import { bringsHistory, crmConnection, historyFinished } from "./lib/crmHistory";
import { arrived, ownEntry } from "./lib/crmEntryQueue";
import { save, type SaveCommand } from "./lib/objects/write";
import { foldAll, project } from "./lib/objects/fold";
import { fieldValue, picklistOption } from "./lib/objects/validators";
import { IMPORT_OBJECTS, nameStages, planHubspotPipelines, rawStages, retireUnnamedStages, unseenDeal, type CustomField, type ImportObject } from "./lib/hubspotImport";
import { addField, updateField } from "./lib/objects/fieldBuilder";
import { RegistryError } from "./lib/objects/registry";
import { scheduleNudge } from "./ledgerFeed";
import { saveDealLifecycle, saveDealValues, saveParty, survivorOf } from "./canon";
import { activeParty } from "./crmCompanies";
import type { DealValues } from "./lib/canon/dealLedger";
import { groupFields, isPersonFact, winningFact } from "./lib/canon/personHold";
import { mappedField, normalizeFieldMappings } from "./lib/crmMappings";

/** A run whose heartbeat is older than this stopped (its step failed or was lost); it may be resumed. */
const STALE_MS = 10 * 60 * 1000;
/** Failures one run keeps for the screen; the counts stay exact. */
const FAILURES_MAX = 50;

const objectsArg = v.array(v.union(...IMPORT_OBJECTS.map((o) => v.literal(o))));
const resultArg = v.object({ object: v.string(), read: v.number(), written: v.number(), failed: v.number() });
const failureArg = v.object({ object: v.string(), id: v.string(), message: v.string() });
const noticeArg = v.object({ object: v.string(), message: v.string() });
const ownerArg = v.object({
  crmOwnerId: v.string(), name: v.string(), email: v.union(v.string(), v.null()), archived: v.boolean(),
  userId: v.union(v.string(), v.null()), member: v.boolean(), records: v.number(),
});

const customFieldArg = v.object({
  object: v.union(v.literal("account"), v.literal("contact"), v.literal("deal")), property: v.string(), apiName: v.string(),
  type: v.string(), options: v.array(v.object({ hubspot: v.string(), canon: v.string() })),
});

const hubspotOf = (ctx: { db: any }, orgId: Id<"organizations">) =>
  ctx.db.query("integrations").withIndex("by_orgId_provider", (q: any) => q.eq("orgId", orgId).eq("provider", "hubspot")).first() as Promise<Doc<"integrations"> | null>;

/** The org's newest runs, newest first. */
export const recentRuns = (ctx: QueryCtx, orgId: Id<"organizations">) =>
  ctx.db.query("crmImports").withIndex("by_orgId_startedAt", (q) => q.eq("orgId", orgId)).order("desc").take(20);

export const isStale = (run: Doc<"crmImports">) => run.status === "running" && Date.now() - run.heartbeatAt > STALE_MS;

/** The import screen: whether HubSpot is connected, and the latest run. */
export const latest = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const [integration, runs] = await Promise.all([hubspotOf(ctx, user.orgId), recentRuns(ctx, user.orgId)]);
    // What a sync brought since is not an import someone looks at here, unless it is what holds one up.
    const run = runs.find((r) => r.since === undefined) ?? null;
    // A failure and a spot-check mismatch name a record: only a role that sees every record is shown them (CP14).
    const access = await accessFor(ctx, user);
    const whole = !narrowsReads(access) && !access.preview;
    return {
      connected: Boolean(integration?.isActive),
      displayName: integration?.displayName ?? null,
      canImport: can(user, "imports.run"),
      run: run ? { ...run, ...(whole ? {} : { failures: [], spotCheck: undefined }), stale: isStale(run) } : null,
    };
  },
});

const refuseRunning = async (ctx: QueryCtx, orgId: Id<"organizations">) => {
  const [newest] = await recentRuns(ctx, orgId);
  if (newest?.status === "running" && !isStale(newest)) {
    throw new ConvexError(newest.since === undefined ? "An import is already running" : "Canon is bringing in what changed in HubSpot. Try again in a few minutes.");
  }
};

/** Begin a run. The caller has checked who asks and that no other is running. */
export async function beginRun(ctx: MutationCtx, run: { orgId: Id<"organizations">; startedBy: Id<"users">; objects: ImportObject[]; since?: number; whole?: string[] }): Promise<Id<"crmImports">> {
  const now = Date.now();
  const runId = await ctx.db.insert("crmImports", {
    ...run, provider: "hubspot", status: "running", startedAt: now, heartbeatAt: now, parentLinksAs: "hubspot", linksAs: "hubspot",
    phase: "owners", cursor: null, lease: 1, results: [], failures: [], owners: [], notices: [],
  });
  await ctx.scheduler.runAfter(0, internal.hubspotImportActions.step, { runId, lease: 1 });
  return runId;
}

/** Carry a stopped run on from the phase and page it reached. */
export async function continueRun(ctx: MutationCtx, run: Doc<"crmImports">) {
  const lease = run.lease + 1;
  await ctx.db.patch(run._id, { status: "running", lease, heartbeatAt: Date.now(), error: undefined });
  await ctx.scheduler.runAfter(0, internal.hubspotImportActions.step, { runId: run._id, lease });
}

/** Start importing the chosen objects from the connected portal. Admins and managers; one run at a time. */
export const start = mutation({
  args: { objects: objectsArg },
  handler: async (ctx, args): Promise<Id<"crmImports">> => {
    const user = await requireCap(ctx, "imports.run");
    await requireUnrestricted(ctx, "the HubSpot import");
    const integration = await hubspotOf(ctx, user.orgId);
    if (!integration?.isActive) connectRequired("hubspot", "/dashboard/integrations/hubspot", "Connect HubSpot before continuing.");
    const objects = IMPORT_OBJECTS.filter((o) => args.objects.includes(o));
    if (!objects.length) throw new ConvexError("Pick something to import");
    await refuseRunning(ctx, user.orgId);
    return beginRun(ctx, { orgId: user.orgId, startedBy: user._id, objects });
  },
});

/** Carry on a run that failed or stopped from the phase and page it reached. */
export const resume = mutation({
  args: { runId: v.id("crmImports") },
  handler: async (ctx, args) => {
    const user = await requireCap(ctx, "imports.run");
    await requireUnrestricted(ctx, "the HubSpot import");
    const run = await ctx.db.get(args.runId);
    if (!run || run.orgId !== user.orgId) throw new ConvexError("Import not found");
    if (run.status === "completed" || (run.status === "running" && !isStale(run))) throw new ConvexError("This import is not stopped");
    await refuseRunning(ctx, user.orgId);
    await continueRun(ctx, run);
    return null;
  },
});

/** The signed-in admin or manager an import action runs for. */
export const importer = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await requireCap(ctx, "imports.run");
    return { orgId: user.orgId, userId: user._id };
  },
});

export const runOf = internalQuery({
  args: { runId: v.id("crmImports") },
  handler: (ctx, args) => ctx.db.get(args.runId),
});

/** The org's HubSpot field mappings, read by every records page. */
export const mappingsOf = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) => (await hubspotOf(ctx, args.orgId))?.fieldMappings ?? null,
});

const addResults = (rows: Doc<"crmImports">["results"], add: Doc<"crmImports">["results"]) => {
  const out = rows.map((r) => ({ ...r }));
  for (const a of add) {
    const row = out.find((r) => r.object === a.object);
    if (row) Object.assign(row, { read: row.read + a.read, written: row.written + a.written, failed: row.failed + a.failed });
    else out.push({ ...a });
  }
  return out;
};

/**
 * Record what one step did (several pages, and at a parallel stage each lane's) and where the run is now, then
 * schedule the next step. A step under an old lease (the run was resumed meanwhile) changes nothing, so no page is
 * written by two steps at once. `lanes` is left out once the run is past a parallel stage, which clears them.
 */
export const advance = internalMutation({
  args: {
    runId: v.id("crmImports"), lease: v.number(), phase: v.string(), cursor: v.union(v.string(), v.null()),
    lanes: v.optional(v.array(v.object({ phase: v.string(), cursor: v.union(v.string(), v.null()), done: v.boolean() }))),
    results: v.array(resultArg), failures: v.array(failureArg), notices: v.array(noticeArg),
    owners: v.optional(v.array(ownerArg)),
    customFields: v.optional(v.array(customFieldArg)),
    ownerRecords: v.optional(v.array(v.object({ crmOwnerId: v.string(), records: v.number() }))),
    missed: v.optional(v.number()),
    skipped: v.optional(v.array(v.string())),
    error: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const run = await ctx.db.get(a.runId);
    if (!run || run.lease !== a.lease || run.status !== "running") return null;
    const now = Date.now();
    const owners = (a.owners ?? run.owners).map((o) => ({ ...o, records: o.records + (a.ownerRecords?.find((r) => r.crmOwnerId === o.crmOwnerId)?.records ?? 0) }));
    const notices = [...run.notices];
    for (const n of a.notices) if (!notices.some((x) => x.object === n.object && x.message === n.message)) notices.push(n);
    const done = a.phase === "done";
    const missed = (run.missed ?? 0) + (a.missed ?? 0);
    const skipped = [...new Set([...(run.skipped ?? []), ...(a.skipped ?? [])])];
    await ctx.db.patch(run._id, {
      phase: a.phase, cursor: a.cursor, lanes: a.lanes, heartbeatAt: now, results: addResults(run.results, a.results),
      failures: [...run.failures, ...a.failures].slice(0, FAILURES_MAX), notices, owners, missed, skipped, ...(a.customFields ? { customFields: a.customFields } : {}),
      ...(a.error !== undefined ? { status: "failed" as const, error: a.error.slice(0, 500) } : done ? { status: "completed" as const, finishedAt: now } : {}),
    });
    if (a.error === undefined && done && bringsHistory("hubspot", run.objects)) {
      await historyFinished(ctx, "hubspot", { ...run, missed, skipped });
      // Each sync adds a run: only the last one of changes is kept.
      if (run.since !== undefined) for (const old of await recentRuns(ctx, run.orgId)) if (old._id !== run._id && old.since !== undefined && old.status !== "running") await ctx.db.delete(old._id);
    }
    if (a.error === undefined && !done) await ctx.scheduler.runAfter(0, internal.hubspotImportActions.step, { runId: run._id, lease: a.lease });
    return null;
  },
});

/** Users with these (lowercased) emails, and whether each is a CRM sync's placeholder rather than a member. */
export const usersByEmail = internalQuery({
  args: { orgId: v.id("organizations"), emails: v.array(v.string()) },
  handler: async (ctx, args) => {
    const found = await Promise.all(args.emails.map((email) => ctx.db.query("users").withIndex("by_orgId_email", (q) => q.eq("orgId", args.orgId).eq("email", email)).first()));
    return found.flatMap((u, i) => (u ? [{ email: args.emails[i], userId: u._id as string, placeholder: /^(hubspot|salesforce):/.test(u.clerkUserId) }] : []));
  },
});

/** The mirror's crmAccounts rows for these HubSpot company ids. */
export const accountRows = internalQuery({
  args: { orgId: v.id("organizations"), crmIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const rows = await Promise.all(args.crmIds.map((crmId) => ctx.db.query("crmAccounts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", crmId)).first()));
    return rows.flatMap((r) => (r ? [{ crmId: r.crmId, id: r._id }] : []));
  },
});

/** A deal stream's custom field values, from its hot row (deals keep one). */
async function dealProjection(ctx: QueryCtx, orgId: Id<"organizations">, streamId: Id<"canonEntities">) {
  const row = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q: any) => q.eq("orgId", orgId).eq("streamId", streamId)).unique();
  if (!row) return { custom: {}, streamCreatedAt: null };
  const def = await loadDef(ctx, orgId, "deal");
  const projected = project(def, asState(row));
  return { streamCreatedAt: row.createdAt, custom: Object.fromEntries(Object.entries(projected.values).filter(([k]) => k.startsWith("custom."))) };
}

/** The deals rows and streams of these HubSpot deal ids, with what the spot check compares. */
export const dealRefs = internalQuery({
  args: { orgId: v.id("organizations"), crmIds: v.array(v.string()) },
  handler: async (ctx, args) => Promise.all(args.crmIds.map(async (crmId) => {
    const deal = await ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", crmId)).first();
    if (!deal) return { crmId, deal: null };
    const stream = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", args.orgId).eq("projectionId", deal._id)).first();
    const account = deal.accountId ? await ctx.db.get(deal.accountId) : null;
    const people = stream
      ? (await ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", args.orgId).eq("association", "deal_contact").eq("fromId", stream._id)).take(200))
        .filter((e) => e.active).map((e) => `${e.toId}:${e.label}`)
      : [];
    return {
      crmId,
      deal: {
        streamId: stream?._id ?? null, name: deal.name, amount: deal.amount ?? null, currency: deal.currency, stage: deal.stage ?? null, closeDate: deal.closeDate,
        ownerId: deal.primaryRepId ?? null, company: account?.crmId ?? null, createdAt: deal.createdAt, isClosed: deal.isClosed, isWon: deal.isWon, people,
        ...(stream ? await dealProjection(ctx, args.orgId, stream._id) : { custom: {}, streamCreatedAt: null }),
      },
    };
  })),
});

const stageArg = v.object({ id: v.string(), label: v.string(), displayOrder: v.optional(v.number()), archived: v.optional(v.boolean()), metadata: v.optional(v.object({ probability: v.optional(v.string()), isClosed: v.optional(v.string()) })) });
const pipelineArg = v.object({ id: v.string(), label: v.string(), displayOrder: v.optional(v.number()), archived: v.optional(v.boolean()), stages: v.array(stageArg) });

/** Make the org's deal pipelines HubSpot's (planHubspotPipelines): stage options with HubSpot's labels, then the pipeline rows. */
export const writePipelines = internalMutation({
  args: { orgId: v.id("organizations"), pipelines: v.array(pipelineArg) },
  handler: async (ctx, a) => {
    const defRow = await ctx.db.query("objectDefs").withIndex("by_orgId_apiName", (q) => q.eq("orgId", a.orgId).eq("apiName", "deal")).unique();
    const ext = defRow ? fromStored<OrgObjectExtension>(defRow) : undefined;
    const field = resolveObjectDef(STANDARD_OBJECTS.deal, ext).byApiName.get("stage");
    const options = field && "options" in field ? field.options : [];
    const rows = await ctx.db.query("dealPipelines").withIndex("by_orgId", (q) => q.eq("orgId", a.orgId)).take(100);
    const plan = planHubspotPipelines(options, rows.map((r) => ({ id: r._id as string, name: r.name, stages: r.stages, createdAt: r.createdAt })), a.pipelines);
    const picklistOptions = toStored({ ...ext?.picklistOptions, stage: plan.options });
    if (defRow) await ctx.db.patch(defRow._id, { picklistOptions, updatedAt: Date.now() });
    else await ctx.db.insert("objectDefs", { orgId: a.orgId, apiName: "deal", registryVersion: 0, customFields: [], picklistOptions, updatedAt: Date.now() });
    let createdAt = Date.now();
    for (const w of plan.writes) {
      if (w.kind === "insert") await ctx.db.insert("dealPipelines", { orgId: a.orgId, name: w.name, stages: w.stages, createdAt: createdAt++ });
      else await ctx.db.patch(w.id as Id<"dealPipelines">, { name: w.name, stages: w.stages });
    }
    return { pipelines: a.pipelines.filter((p) => !p.archived).length };
  },
});

async function stageOptions(ctx: QueryCtx, orgId: Id<"organizations">) {
  const row = await ctx.db.query("objectDefs").withIndex("by_orgId_apiName", (q) => q.eq("orgId", orgId).eq("apiName", "deal")).unique();
  const ext = row ? fromStored<OrgObjectExtension>(row) : undefined;
  return { row, ext, options: ext?.picklistOptions?.stage ?? [] };
}

/** The org's deal stages that show a raw HubSpot id (rawStages). */
export const unnamedStages = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, a) => rawStages((await stageOptions(ctx, a.orgId)).options),
});

/** Put HubSpot's names on stages that show a raw id (nameStages). Pipelines, order and a person's own names stay. */
export const writeStageNames = internalMutation({
  args: { orgId: v.id("organizations"), names: v.array(v.object({ id: v.string(), stage: v.union(v.object({ label: v.string(), outcome: picklistOption.fields.outcome }), v.null()) })) },
  handler: async (ctx, a) => {
    const { row, ext, options } = await stageOptions(ctx, a.orgId);
    const next = nameStages(options, new Map(a.names.map((n) => [n.id, n.stage])));
    if (row && next) await ctx.db.patch(row._id, { picklistOptions: toStored({ ...ext?.picklistOptions, stage: next }), updatedAt: Date.now() });
    return null;
  },
});

const BUILT_IN_STAGES = new Set(STANDARD_OBJECTS.deal.fields.flatMap((f) => (f.apiName === "stage" && "options" in f ? f.options.map((o) => o.value) : [])));
const stageKey = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Until #2228 a HubSpot stage id Canon did not have yet joined a stage whose name reads the same, such as another
 * pipeline's "Contract Sent" for `contractsent`. Says whether that happened to a live deal: `misfiled`, or why a deal
 * that looks like it is not one. A person's stage stays, a built-in stage was renamed to HubSpot's name on purpose,
 * and `unclear` is a stage whose record does not say HubSpot set it. Null: the deal does not look like it.
 */
async function stageMatchedByName(ctx: QueryCtx, deal: Doc<"deals">, options: Awaited<ReturnType<typeof stageOptions>>["options"]) {
  const raw = deal.rawData?.properties?.dealstage;
  if (deal.crmProvider !== "hubspot" || deal.archivedAt !== undefined || typeof raw !== "string" || !deal.stage) return null;
  const wanted = stageKey(raw);
  const option = options.find((o) => o.value === deal.stage);
  if (!wanted || !option || stageKey(option.value) === wanted || stageKey(option.label) !== wanted) return null;
  const found = { from: option.value, name: option.label, to: raw.trim() };
  if (BUILT_IN_STAGES.has(option.value)) return { ...found, verdict: "renamedBuiltIn" as const };
  const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", deal.orgId).eq("projectionId", deal._id)).first();
  const row = entity && await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", deal.orgId).eq("streamId", entity._id)).first();
  const state = row && asState(row);
  const fact = (field: string) => winningFact(state?.fields[field]?.candidates ?? []);
  // A person holds the stage with the fields that move with it (lib/canon/personHold.ts FIELD_GROUPS).
  if (groupFields("deal", "stage").some((f) => { const w = fact(f); return w !== null && isPersonFact(w); })) return { ...found, verdict: "setByPerson" as const };
  const stage = fact("stage");
  return { ...found, verdict: stage && (stage.sourceKind === "hubspot" || stage.sourceRef.startsWith("hubspot-history:")) ? "misfiled" as const : "unclear" as const };
}

/** One page of every workspace's deals for countMisfiledStages. Reads only. */
export const misfiledStagesPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { cursor }) => {
    // Rows carry rawData, and each deal found reads its record too: the caps keep a page well under a query's read limit.
    const page = await ctx.db.query("deals").paginate({ cursor, numItems: 100, maximumBytesRead: 2_000_000 });
    const stagesOf = new Map<Id<"organizations">, { options: Awaited<ReturnType<typeof stageOptions>>["options"]; mapped: boolean }>();
    const found = [];
    let checked = 0;
    for (const deal of page.page) {
      if (deal.crmProvider !== "hubspot" || deal.archivedAt !== undefined) continue;
      if (!stagesOf.has(deal.orgId)) {
        const mappings = normalizeFieldMappings((await hubspotOf(ctx, deal.orgId))?.fieldMappings);
        stagesOf.set(deal.orgId, { options: (await stageOptions(ctx, deal.orgId)).options, mapped: mappedField(mappings, "deals", "stage", "dealstage") !== "dealstage" });
      }
      const { options, mapped } = stagesOf.get(deal.orgId)!;
      checked++;
      const match = await stageMatchedByName(ctx, deal, options);
      // Where the workspace now reads its stage from another HubSpot property, `dealstage` does not say the stage is wrong.
      if (match) found.push({ orgId: deal.orgId, dealId: deal._id, ...match, ...(mapped && match.verdict === "misfiled" ? { verdict: "stageFromAnotherProperty" as const } : {}) });
    }
    return { checked, found, cursor: page.isDone ? null : page.continueCursor };
  },
});

type MisfiledMove = { verdict: "misfiled" | "unclear" | "stageFromAnotherProperty"; workspace: Id<"organizations">; from: string; name: string; to: string; deals: number; example: Id<"deals"> };
type MisfiledCount = { checked: number; stageFromAnotherProperty: number; misfiled: number; setByPerson: number; renamedBuiltIn: number; unclear: number; moves: MisfiledMove[]; continueFrom: string | null };
/** The count stops here, inside the 10-minute action limit, and says where to go on from. */
const COUNT_MS = 8 * 60 * 1000;

/**
 * How many deals an earlier HubSpot sync filed under another pipeline's stage of the same name (stageMatchedByName),
 * and from which stage to which, per workspace. Changes nothing. Run by hand: `convex run hubspotImport:countMisfiledStages`.
 * When `continueFrom` is not null, run it again with that as `cursor` and add the two up.
 */
export const countMisfiledStages = internalAction({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, a): Promise<MisfiledCount> => {
    const until = Date.now() + COUNT_MS;
    const out: MisfiledCount = { checked: 0, stageFromAnotherProperty: 0, misfiled: 0, setByPerson: 0, renamedBuiltIn: 0, unclear: 0, moves: [], continueFrom: null };
    const moves = new Map<string, MisfiledMove>();
    let cursor: string | null = a.cursor ?? null;
    do {
      const page: FunctionReturnType<typeof internal.hubspotImport.misfiledStagesPage> = await ctx.runQuery(internal.hubspotImport.misfiledStagesPage, { cursor });
      out.checked += page.checked;
      for (const d of page.found) {
        out[d.verdict]++;
        if (d.verdict === "setByPerson" || d.verdict === "renamedBuiltIn") continue;
        const key = JSON.stringify([d.verdict, d.orgId, d.from, d.to]);
        const move = moves.get(key) ?? { verdict: d.verdict, workspace: d.orgId, from: d.from, name: d.name, to: d.to, deals: 0, example: d.dealId };
        move.deals++;
        moves.set(key, move);
      }
      cursor = page.cursor;
    } while (cursor !== null && Date.now() < until);
    out.continueFrom = cursor;
    out.moves = [...moves.values()].sort((a, b) => b.deals - a.deals);
    return out;
  },
});

/** Whether HubSpot is still connected as the sync read it. After another portal is connected, what the sync found says nothing about it. */
async function sameConnection(ctx: MutationCtx, orgId: Id<"organizations">, connectedAt: number): Promise<boolean> {
  const connection = await ctx.db.query("integrations").withIndex("by_orgId_provider", (q) => q.eq("orgId", orgId).eq("provider", "hubspot")).first();
  return connection?.isActive === true && connection.connectedAt === connectedAt;
}

/** Archive deals HubSpot no longer has (hubspotImportActions.archiveGone). A deal it archived before and a person restored stays. */
export const archiveGoneDeals = internalMutation({
  args: { orgId: v.id("organizations"), crmIds: v.array(v.string()), sync: v.object({ fullSyncAt: v.number(), connectedAt: v.number() }) },
  handler: async (ctx, a) => {
    if (!(await sameConnection(ctx, a.orgId, a.sync.connectedAt))) return 0;
    holdWakes(ctx);
    let archived = 0;
    for (const crmId of a.crmIds) {
      const deal = await ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => q.eq("orgId", a.orgId).eq("crmId", crmId)).first();
      // Read again here: a sync since may have found the deal.
      if (!deal || !unseenDeal(deal, a.sync)) continue;
      const result = await saveDealLifecycle(ctx, deal, "delete", { provider: "hubspot", crmId });
      if (result.status !== "applied" && result.status !== "unchanged") continue;
      await ctx.db.patch(deal._id, { crmGoneAt: Date.now() });
      archived++;
    }
    return archived;
  },
});

/** Turn off the unnamed stages no live deal is in (lib/hubspotImport.ts retireUnnamedStages). */
export const retireStages = internalMutation({
  args: { orgId: v.id("organizations"), connectedAt: v.number() },
  handler: async (ctx, a) => {
    if (!(await sameConnection(ctx, a.orgId, a.connectedAt))) return null;
    const { row, ext, options } = await stageOptions(ctx, a.orgId);
    // Read here, not from the sync: a deal may have entered the stage since.
    const inUse = new Set<string>();
    for (const stage of rawStages(options).unnamed) {
      if (await ctx.db.query("deals").withIndex("by_orgId_stage_archivedAt", (q) => q.eq("orgId", a.orgId).eq("stage", stage).eq("archivedAt", undefined)).first()) inUse.add(stage);
    }
    const next = retireUnnamedStages(options, inUse);
    if (row && next) await ctx.db.patch(row._id, { picklistOptions: toStored({ ...ext?.picklistOptions, stage: next }), updatedAt: Date.now() });
    return null;
  },
});

async function hubspotContactId(ctx: QueryCtx, orgId: Id<"organizations">, stream: Id<"canonEntities">) {
  async function directId(entityId: Id<"canonEntities">) {
    const ids = await ctx.db.query("canonExternalIds").withIndex("by_entityId", q => q.eq("entityId", entityId)).take(50);
    return ids.find(id => id.provider === ID.crmContact("hubspot"))?.externalId;
  }
  const direct = await directId(stream);
  if (direct) return direct;
  for await (const child of mergedRecords(ctx, orgId, stream)) {
    const inherited = await directId(child._id);
    if (inherited) return inherited;
  }
}

const linkArg = v.union(
  v.object({ kind: v.literal("primaryCompany"), ref: v.string(), contactId: v.union(v.string(), v.null()), companyId: v.union(v.string(), v.null()),
    contactStream: v.id("canonEntities"), companyStream: v.id("canonEntities") }),
  v.object({ kind: v.literal("companies"), ref: v.string(), contactId: v.string(), seed: v.optional(v.string()), companyIds: v.array(v.string()) }),
  v.object({ kind: v.literal("parent"), ref: v.string(), accountId: v.string(), parentId: v.string() }),
  v.object({ kind: v.literal("people"), ref: v.string(), streamId: v.string(), members: v.array(v.object({ contactId: v.string(), role: v.union(...DEAL_ROLES.map((r) => v.literal(r))) })) }),
);

/**
 * Write a page's associations as edges, as HubSpot's (each its HubSpot record's source ref): a person at each of their
 * companies (the first one primary), a company under its parent, people on a deal in their roles. The edge writer's
 * CRM rule (EdgeWriter.crm) keeps what a person decided in Canon, and records what HubSpot says instead. An edge that
 * is already there is unchanged, so a re-run writes nothing new. Returns the HubSpot records whose edges were refused.
 */
export const writeLinks = internalMutation({
  args: { hold: v.optional(v.boolean()), orgId: v.id("organizations"), userId: v.optional(v.id("users")), links: v.array(linkArg) },
  handler: async (ctx, a) => {
    if (a.hold) holdWakes(ctx);
    const store = edgeStore(ctx);
    const now = Date.now();
    const out = { applied: 0, failed: [] as Array<{ ref: string; message: string }> };
    for (const l of a.links) {
      const edgeCtx = hubspotEdges(a.orgId, `hubspot:${l.ref}`, now);
      const cmds: EdgeCommand[] = [];
      if (l.kind === "people") {
        const deal = await dealOfStream(ctx, a.orgId, l.streamId);
        if (!deal) { out.failed.push({ ref: l.ref, message: "Deal not found" }); continue; }
        await seedDealRoles(store, a.orgId, l.streamId, await legacyRolesOf(ctx, deal._id));
        for (const m of l.members) cmds.push({ op: "setRole", dealId: l.streamId, contactId: m.contactId, role: m.role as DealRole });
      } else if (l.kind === "parent") {
        cmds.push({ op: "setParent", accountId: l.accountId, parentId: l.parentId });
      } else if (l.kind === "primaryCompany") {
        if (l.contactId && !(await store.edgesFrom(a.orgId, "contact_account", l.contactId, 1)).length) continue;
        if (!await activeParty(ctx, a.orgId, l.contactStream, "contact") || !await activeParty(ctx, a.orgId, l.companyStream, "account")) continue;
        if (await hubspotContactId(ctx, a.orgId, l.contactStream) !== l.ref) continue;
        if (!l.contactId || !l.companyId) {
          out.failed.push({ ref: l.ref, message: "Waiting for the register" });
          continue;
        }
        cmds.push({ op: "link", fromId: l.contactId, toId: l.companyId, primary: true });
      } else {
        l.companyIds.forEach((toId, i) => cmds.push({ op: "link", fromId: l.contactId, toId, ...(i === 0 ? { primary: true } : {}) }));
        cmds.push({ op: "keepOnly", association: "contact_account", fromId: l.contactId, toIds: l.companyIds });
      }
      for (const cmd of cmds) {
        const res = await applyEdgeCommand(store, edgeCtx, cmd, l.kind === "companies" ? l.seed : undefined);
        if (res.status === "invalid") {
          out.failed.push({ ref: l.ref, message: res.message });
          break;
        }
        if (res.status === "applied") out.applied++;
      }
    }
    return out;
  },
});

/** A HubSpot record's edge writes: its source ref, the integration as actor. */
const hubspotEdges = (orgId: Id<"organizations">, ref: string, now: number) =>
  ({ orgId, source: { kind: "hubspot" as const, ref }, actor: { kind: "integration" as const, id: "hubspot" }, now });

const activityArg = v.object({
  hubspotId: v.string(), object: v.union(v.literal("call"), v.literal("meeting"), v.literal("note"), v.literal("task")),
  values: v.record(v.string(), fieldValue), createdAt: v.union(v.number(), v.null()), targets: v.array(v.string()),
});

/** The external id an engagement's activity is found by again: one per HubSpot object, so a call and a note never share one. */
const engagementProvider = (object: string) => `hubspot:${object}`;

/**
 * Write a page of calls, meetings, notes and tasks through the object API's `save`, as HubSpot's records: a new one is
 * created with HubSpot's date and found again on a re-run by its HubSpot id (which then changes nothing), then gets
 * an `activity_target` edge to each company, person and deal it is about, so it shows on each timeline.
 */
export const writeActivities = internalMutation({
  args: { hold: v.optional(v.boolean()), orgId: v.id("organizations"), userId: v.id("users"), rows: v.array(activityArg) },
  handler: async (ctx, a) => {
    if (a.hold) holdWakes(ctx);
    // Activities and their links must allocate ledger positions from the same shard-head cache.
    const store = edgeStore(ctx);
    const out = { created: 0, updated: 0, unchanged: 0, failed: [] as Array<{ ref: string; message: string }> };
    const portal = (await crmConnection(ctx, a.orgId, "hubspot"))?.externalOrgId;
    for (const r of a.rows) {
      // Canon wrote it there: the entry is here already, and stays as it is here, deleted ones too.
      const own = await ownEntry(ctx, a.orgId, portal, r.object, r.hubspotId, r.values[r.object === "note" ? "body" : "notes"]);
      if (own) {
        if (own !== "moved" && own.state !== "written") await arrived(ctx, store, own, r.hubspotId);
        out.unchanged++;
        continue;
      }
      const def = await loadDef(ctx, a.orgId, r.object);
      const provider = engagementProvider(r.object);
      const found = await store.findByExternalId(a.orgId, provider, r.hubspotId);
      const cmd: SaveCommand = found
        ? { op: "update", streamId: found, values: r.values }
        : { op: "create", values: r.values, externalId: { provider, externalId: r.hubspotId }, ...(r.createdAt !== null ? { createdAt: r.createdAt } : {}) };
      const res = await save(store, {
        orgId: a.orgId, def, source: { kind: "hubspot", ref: `${provider}:${r.hubspotId}` }, actor: { kind: "integration", id: "hubspot" }, now: Date.now(),
        alwaysKeepHotRow: def.residency === "all",
      }, cmd);
      if (res.status === "invalid" || res.status === "conflict") {
        out.failed.push({ ref: r.hubspotId, message: res.status === "invalid" ? res.errors.map((e) => e.message).join("; ") : "The record changed while it was imported" });
        continue;
      }
      let changed = res.status !== "unchanged";
      if (r.targets.length) {
        const edge = await applyEdgeCommand(store, hubspotEdges(a.orgId, `${provider}:${r.hubspotId}`, Date.now()), { op: "target", activityId: res.streamId, toIds: r.targets });
        if (edge.status === "invalid") {
          out.failed.push({ ref: r.hubspotId, message: edge.message });
          continue;
        }
        changed ||= edge.status === "applied";
      }
      if (!changed) out.unchanged++;
      else out[found ? "updated" : "created"]++;
    }
    return out;
  },
});

/** Log a page of HubSpot emails on each of their people's timelines (lib/crmEmails.ts). */
export const writeEmails = internalMutation({
  args: { orgId: v.id("organizations"), rows: v.array(crmEmail) },
  handler: async (ctx, a) => ({ logged: await logCrmEmails(ctx, a.orgId, "hubspot", a.rows) }),
});

/** What Canon holds for these engagements: each activity's values and targets, or each email's logged people. `own` ones Canon wrote to HubSpot itself. */
export const engagementRows = internalQuery({
  args: { orgId: v.id("organizations"), object: v.string(), items: v.array(v.object({ id: v.string(), contactIds: v.array(v.string()) })) },
  handler: async (ctx, a) => {
    if (a.object === "email") {
      return Promise.all(a.items.map(async ({ id, contactIds }) => {
        const key = `hubspot:email:${id}`;
        const rows = (await Promise.all(contactIds.map((contactId) =>
          ctx.db.query("observations").withIndex("by_orgId_subjectContactId_bodyKey", (q) => q.eq("orgId", a.orgId).eq("subject.contactId", contactId).eq("body.key", key)).first()))).filter((r) => r !== null);
        const first = rows[0];
        const event = first?.body.type === "email" ? first.body.event : null;
        return { id, row: event ? { subject: event.subject, body: "body" in event ? event.body : "", at: first!.occurredAt ?? null, people: rows.map((r) => (r!.subject.object === "contact" ? r!.subject.contactId : "")) } : null };
      }));
    }
    const def = await loadDef(ctx, a.orgId, a.object);
    const portal = (await crmConnection(ctx, a.orgId, "hubspot"))?.externalOrgId;
    return Promise.all(a.items.map(async ({ id }) => {
      if (await ownEntry(ctx, a.orgId, portal, a.object, id, null)) return { id, row: null, own: true };
      const ext = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", a.orgId).eq("provider", engagementProvider(a.object)).eq("externalId", id)).first();
      if (!ext) return { id, row: null };
      const entries = await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", ext.entityId)).take(200);
      const state = foldAll(entries.map(asEntry));
      const targets = await ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", a.orgId).eq("association", "activity_target").eq("fromId", ext.entityId)).take(50);
      if (!state) return { id, row: null };
      const projected = project(def, state);
      const values = Object.fromEntries(Object.entries(projected.values).map(([fieldId, value]) => [def.byFieldId.get(fieldId as never)?.apiName ?? fieldId, value]));
      return { id, row: { values, createdAt: projected.createdAt, targets: targets.filter((t) => t.active).map((t) => t.toId) } };
    }));
  },
});

const specArg = v.object({
  object: v.union(v.literal("account"), v.literal("contact"), v.literal("deal")), property: v.string(), label: v.string(),
  type: v.union(v.literal("text"), v.literal("number"), v.literal("date"), v.literal("datetime"), v.literal("checkbox"), v.literal("picklist"), v.literal("multipicklist")),
  options: v.array(v.object({ value: v.string(), label: v.string() })),
});

/**
 * Make a custom field for each HubSpot property, as an admin's field builder would (lib/objects/fieldBuilder.ts). A
 * field with the property's label is that property's field, so a re-run reuses it, adding any option HubSpot added.
 * Returns each property's field and the Canon value of each HubSpot option; a property that cannot be a field is reported.
 */
export const ensureCustomFields = internalMutation({
  args: { orgId: v.id("organizations"), specs: v.array(specArg) },
  handler: async (ctx, a): Promise<{ fields: CustomField[]; refused: Array<{ property: string; message: string }> }> => {
    const fields: CustomField[] = [];
    const refused: Array<{ property: string; message: string }> = [];
    for (const object of ["account", "contact", "deal"] as const) {
      const specs = a.specs.filter((s) => s.object === object);
      if (!specs.length) continue;
      const row = await ctx.db.query("objectDefs").withIndex("by_orgId_apiName", (q) => q.eq("orgId", a.orgId).eq("apiName", object)).unique();
      let ext = row ? fromStored<OrgObjectExtension>(row) : undefined;
      const before = JSON.stringify(ext?.customFields ?? []);
      for (const spec of specs) {
        let field = ext?.customFields.find((f) => f.archivedAt === undefined && f.label.toLowerCase() === spec.label.toLowerCase());
        // A datetime property imported before Canon had date-and-time fields stays the date field it became.
        const type = field?.type === "date" && spec.type === "datetime" ? "date" : spec.type;
        if (field && field.type !== type) {
          refused.push({ property: spec.property, message: `A ${field.type} field is already named ${spec.label}` });
          continue;
        }
        try {
          if (!field) {
            const out = addField(object, ext, { label: spec.label, type: spec.type, options: spec.options.map((o) => ({ label: o.label })) });
            ext = out.ext;
            field = out.field;
          } else if (field.type === "picklist" || field.type === "multipicklist") {
            const current = field.options;
            const missing = spec.options.filter((o) => !current.some((x) => x.label.toLowerCase() === o.label.toLowerCase()));
            if (missing.length) {
              ext = updateField(object, ext, field.fieldId, { options: [...current.map((o) => ({ value: o.value, label: o.label })), ...missing.map((o) => ({ label: o.label }))] });
              field = ext.customFields.find((f) => f.fieldId === field!.fieldId)!;
            }
          }
        } catch (e) {
          if (!(e instanceof RegistryError)) throw e;
          refused.push({ property: spec.property, message: e.message });
          continue;
        }
        const options = "options" in field && field.options ? field.options : [];
        fields.push({
          object, property: spec.property, apiName: field.apiName, type,
          options: spec.options.flatMap((o) => {
            const canon = options.find((x) => x.label.toLowerCase() === o.label.toLowerCase());
            return canon ? [{ hubspot: o.value, canon: canon.value }] : [];
          }),
        });
      }
      if (ext && JSON.stringify(ext.customFields) !== before) {
        const doc = { registryVersion: ext.registryVersion, customFields: toStored(ext.customFields), updatedAt: Date.now(), ...(ext.picklistOptions ? { picklistOptions: toStored(ext.picklistOptions) } : {}) };
        if (row) await ctx.db.patch(row._id, doc);
        else await ctx.db.insert("objectDefs", { orgId: a.orgId, apiName: object, ...doc });
      }
    }
    await scheduleNudge(ctx, a.orgId);
    return { fields, refused };
  },
});

const historyArg = v.object({
  object: v.union(v.literal("account"), v.literal("contact"), v.literal("deal")), crmId: v.string(),
  field: v.string(), value: v.union(v.string(), v.number(), v.null()), at: v.number(), ref: v.string(),
});

/**
 * Record HubSpot's past values as dated facts on each record's ledger stream, each from its own source record and
 * valid from HubSpot's timestamp, so the record's history shows when each value held. They rank below the record's
 * live HubSpot values, so the current value stays current. A re-run appends nothing.
 */
export const writeHistory = internalMutation({
  args: { hold: v.optional(v.boolean()), orgId: v.id("organizations"), rows: v.array(historyArg) },
  handler: async (ctx, a) => {
    if (a.hold) holdWakes(ctx);
    let written = 0;
    const missing: string[] = [];
    for (const r of a.rows) {
      if (r.object === "deal") {
        const deal = await ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => q.eq("orgId", a.orgId).eq("crmId", r.crmId)).first();
        if (!deal) {
          missing.push(r.crmId);
          continue;
        }
        // Keep history points mirrored inline so one record never queues past PARTY_MIRROR_FLUSH (50); wakes stay held.
        const out = await saveDealValues(ctx, deal, { kind: "csv", ref: r.ref, actorId: "hubspot", validFrom: r.at }, { [r.field]: r.value } as DealValues, { now: Date.now() });
        if (out.result.status === "applied") written++;
        continue;
      }
      const ext = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", a.orgId).eq("provider", r.object === "account" ? ID.crmAccount("hubspot") : ID.crmContact("hubspot")).eq("externalId", r.crmId)).first();
      if (!ext) {
        missing.push(r.crmId);
        continue;
      }
      const out = await saveParty(ctx, {
        orgId: a.orgId, object: r.object, identity: { entityId: await survivorOf(ctx, ext.entityId) }, seed: null,
        source: { kind: "import", ref: r.ref, actorId: "hubspot", validFrom: r.at }, values: { [r.field]: r.value },
      });
      if (out.result.status === "applied") written++;
    }
    return { written, missing };
  },
});

const mismatchArg = v.object({ id: v.string(), name: v.string(), field: v.string(), hubspot: v.union(v.string(), v.null()), canon: v.union(v.string(), v.null()) });

export const saveSpotCheck = internalMutation({
  args: { runId: v.id("crmImports"), objects: v.array(v.object({ object: v.string(), sampled: v.number(), fields: v.number(), mismatches: v.array(mismatchArg) })) },
  handler: async (ctx, a) => {
    await ctx.db.patch(a.runId, { spotCheck: { at: Date.now(), objects: a.objects.map((o) => ({ ...o, mismatches: o.mismatches.slice(0, 100) })) } });
    return null;
  },
});

export type ImportRun = Doc<"crmImports">;
export type { ImportObject };
