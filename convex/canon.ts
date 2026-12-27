/**
 * CanonCRM ledger in Convex for deals, accounts and contacts
 * (docs/canoncrm-spec.md P0 and P2, docs/cp0-object-layer.md migration steps
 * 4 and 7).
 *
 * - saveDeal: called in the same mutation that writes a deal (CRM sync, user
 *   edit, owner write-back, create). Appends to the deal's object-layer
 *   stream, mirrors the appended facts into `facts`, patches the deals row
 *   from the fold's projection and (for provider syncs) records shadow
 *   outbound rows. lib/canon/dealLedger.ts holds the logic.
 * - saveCrmAccount, saveCrmContact, saveRecordEditIn: the same for accounts and
 *   contacts once they are worked (lib/canon/partyLedger.ts). Their CRM
 *   mirror rows stay the provider's copy and are not patched.
 * - mirrorGateProposal, mirrorDecidedFacts: the agent write gate's proposals
 *   and decisions, mirrored into the record's stream.
 * - backfillDealLedger, backfillAccountContactLedger: convert existing facts
 *   and CRM rows into streams; checkDealLedger and checkAccountContactLedger
 *   prove the projections equal canonFieldState and the CRM rows.
 * - backfillDeals: records every existing deal's values as an `import`.
 * - dealAsOf: replays a deal's facts through the policy at a point in time.
 */
import { importedDealCreatedAt, validCreationTime } from "./lib/crmCreatedAt";
import { errorFacts } from "./lib/errorText";
import { NOT_WRITTEN } from "./lib/syncUnchanged";
import { confirmDealCreation } from "./lib/objects/write";
import type { AutomationMark } from "./lib/automations";
import { wakesHeld } from "./lib/heldWakes";
import { ConvexError, v } from "convex/values";
import { internalAction, internalMutation, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser } from "./lib";
import { accessFor, dealVisible, principalAccess } from "./permissions";
import { referenceErrors } from "./lib/recordReferences";
import { hiddenFields } from "./lib/access";
import { DEAL_ATTRIBUTES, ensureEntity, type DealAttribute, type ExternalId, type LedgerStore, type NewFact, type ProjectionTable, type StoredFact } from "./lib/canon/ledger";
import { CUSTOM_ATTRIBUTE, type EntityType } from "./lib/canon/attributes";
import type { Decider } from "./lib/canon/decider";
import { ID, accountExternalIds, contactExternalIds } from "./lib/canon/identity";
import { crmCustomerStatus, type CustomerStatus } from "./lib/customers";
import {
  backfillPage, checkPartyEdit, clearStaleEmailStatus, compareParty, copyRegisterEmailStatus, crmAccountValues, crmContactValues, emailStatusVerdict, ensurePartyStream, mirrorPartyDecisions, mirrorPartyProposal, PARTY_ATTRIBUTES_MAX, PARTY_CONVERSION_FACTS_MAX,
  streamState, syncPartyBatch, type EmailStatusOutcome, type EmailStatusVerdict, type RegisterEmailStatus, type RowOutcome,
  recordEditValues, recordHolds as recordHoldsIn, staleEmailStatus, writeParty, writeRecordEdit, writeRecordLifecycle,
  type BackfillOutcome, type PartyLookup, type PartyMismatch, type PartyObject, type PartySeed, type PartySource, type PartyStores, type PartyValues, type PartyWriteResult, type RecordAccountSnapshot, type RecordContactSnapshot, type RecordPatch,
} from "./lib/canon/partyLedger";
import { mirrorAppended, type MirrorJob } from "./lib/canon/streamLedger";
import { groupOf, isPersonFact, winningFact, type HeldObject } from "./lib/canon/personHold";
import { compareDeal, crmGroupValues, ensureDealStream, isHistoricalSource, mirrorDecisions, mirrorProposal, writeDeal, writeDealLifecycle, type DealMismatch, type DealSource, type DealStores, type DealValues, type DealWriteResult } from "./lib/canon/dealLedger";
import type { OwnershipOverride } from "./lib/canon/gate";
import { dealCrm, trackDeal } from "./lib/crmDealQueue";
import { knownStage } from "./lib/crmDeals";
import { stageOf } from "./lib/pipelines";
import { orgPipelines } from "./pipelines";
import { fieldClaimsOf, fieldClaimStore } from "./lib/fieldClaimStore";
import { resolveAttribute, type FactValue, type Resolution } from "./lib/canon/policy";
import { project } from "./lib/objects/fold";
import { coerce, customFieldType, resolveObjectDef, STANDARD_OBJECTS, withCustomField, matchPicklistOption, withPicklistOption, type CoerceError, type OrgObjectExtension, type ResolvedObjectDef } from "./lib/objects/registry";
import { accountSnapshot, contactSnapshot, fromStored, toStored as storedShape } from "./lib/objects/validators";
import { afterDealWrite, projectedStage } from "./lib/agents/crmEvents";
import { followDealDecision } from "./deals";
import { asState, convexObjectStore, readStore, recordLabel } from "./objects";

/** Facts read per (entity, attribute) when resolving; the write rule keeps this small. */
export const FACTS_PER_ATTRIBUTE = 200;

function toStored(f: Doc<"facts">): StoredFact {
  return { ...f, _id: f._id, orgId: f.orgId, entityId: f.entityId };
}

/**
 * Facts one CRM sync mutation may read before it hands its remaining accounts
 * or contacts back (syncPartyBatch). Appending to a long-lived record's stream
 * re-resolves each appended field from up to 200 facts, so a batch of 100 such
 * records could pass Convex's 32,000 reads. The check runs before each record,
 * and one record reads at most a conversion (PARTY_CONVERSION_FACTS_MAX) plus
 * its appended fields' facts, which leaves room for the batch's other reads.
 */
const PARTY_SYNC_FACT_READ_BUDGET = 12_000;
const factReads = new WeakMap<MutationCtx, { count: number }>();

function factReadsFor(ctx: MutationCtx) {
  let reads = factReads.get(ctx);
  if (!reads) factReads.set(ctx, (reads = { count: 0 }));
  return reads;
}

/** Whether the transaction `ctx` runs in may still sync another account or contact (see PARTY_SYNC_FACT_READ_BUDGET). */
export const partySyncHasBudget = (ctx: MutationCtx) => factReadsFor(ctx).count < PARTY_SYNC_FACT_READ_BUDGET;

/** How many merges deep an identity is followed to its survivor. */
const MERGE_HOPS_MAX = 8;

/** The record an entity was merged into, following merges in turn; the entity itself when it was not merged. */
export async function survivorOf(ctx: { db: QueryCtx["db"] }, entityId: Id<"canonEntities">): Promise<Id<"canonEntities">> {
  let current = entityId;
  for (let hop = 0; hop < MERGE_HOPS_MAX; hop++) {
    const next = (await ctx.db.get(current))?.mergedInto;
    if (!next) return current;
    current = next;
  }
  return current;
}

export function convexLedgerStore(ctx: MutationCtx): LedgerStore {
  const orgId = (id: string) => id as Id<"organizations">;
  const reads = factReadsFor(ctx);
  return {
    // A merged record's identities name its survivor (CP15a), so an import or sync never recreates it.
    async findEntityByExternalId(org, provider, externalId) {
      const row = await ctx.db.query("canonExternalIds")
        .withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId(org)).eq("provider", provider).eq("externalId", externalId))
        .first();
      return row ? survivorOf(ctx, row.entityId) : null;
    },
    async findEntityByProjection(org, projectionId) {
      const row = await ctx.db.query("canonEntities")
        .withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId(org)).eq("projectionId", projectionId))
        .first();
      return row ? survivorOf(ctx, row._id) : null;
    },
    async createEntity(e) {
      return ctx.db.insert("canonEntities", { ...e, orgId: orgId(e.orgId), createdAt: Date.now() });
    },
    async addExternalId(e) {
      await ctx.db.insert("canonExternalIds", { ...e, orgId: orgId(e.orgId), entityId: e.entityId as Id<"canonEntities"> });
    },
    async hasStream(entityId) {
      return hasEntries(ctx, entityId as Id<"canonEntities">);
    },
    async latestBySourceRef(org, sourceRef) {
      const row = await ctx.db.query("facts")
        .withIndex("by_orgId_sourceRef_observedAt", (q) => q.eq("orgId", orgId(org)).eq("sourceRef", sourceRef))
        .order("desc")
        .first();
      reads.count++;
      return row ? toStored(row) : null;
    },
    async insertFact(f: NewFact) {
      await flushPartyMirror(ctx, f.entityId);
      return ctx.db.insert("facts", {
        ...f, value: storedShape(f.value), orgId: orgId(f.orgId), entityId: f.entityId as Id<"canonEntities">,
        patchPlanId: f.patchPlanId as Id<"patchPlans"> | undefined,
      });
    },
    async confirmFact(factId, at) {
      await ctx.db.patch(factId as Id<"facts">, { lastConfirmedAt: at });
    },
    async getFact(factId) {
      const row = await ctx.db.get(factId as Id<"facts">);
      return row ? toStored(row) : null;
    },
    async decideFact(factId, d) {
      await ctx.db.patch(factId as Id<"facts">, d);
    },
    async setLedgerFactId(factId, ledgerFactId) {
      await ctx.db.patch(factId as Id<"facts">, { ledgerFactId });
    },
    async factsFor(entityId, attribute) {
      await flushPartyMirror(ctx, entityId);
      const rows = await ctx.db.query("facts")
        .withIndex("by_entity_attribute_observedAt", (q) => q.eq("entityId", entityId as Id<"canonEntities">).eq("attribute", attribute))
        .order("desc")
        .take(FACTS_PER_ATTRIBUTE);
      reads.count += rows.length;
      return rows.map(toStored);
    },
    async upsertFieldState(row) {
      await flushPartyMirror(ctx, row.entityId);
      const entityId = row.entityId as Id<"canonEntities">;
      const existing = await ctx.db.query("canonFieldState")
        .withIndex("by_entityId_attribute", (q) => q.eq("entityId", entityId).eq("attribute", row.attribute))
        .first();
      const entity = await ctx.db.get(entityId);
      if (!entity) return;
      const doc = {
        orgId: entity.orgId, entityId, attribute: row.attribute, value: storedShape(row.value),
        factId: row.factId as Id<"facts"> | null, sourceKind: row.sourceKind, state: row.state,
        contestedBy: row.contestedBy as Id<"facts">[] | undefined, updatedAt: row.updatedAt,
      };
      if (existing) await ctx.db.replace(existing._id, doc);
      else await ctx.db.insert("canonFieldState", doc);
    },
    async recordShadowOutbound(row) {
      const entityId = row.entityId as Id<"canonEntities">;
      const existing = await ctx.db.query("canonOutboundShadow")
        .withIndex("by_entityId_provider_attribute", (q) => q.eq("entityId", entityId).eq("provider", row.provider).eq("attribute", row.attribute))
        .first();
      const doc = {
        orgId: orgId(row.orgId), entityId, provider: row.provider, attribute: row.attribute,
        providerValue: storedShape(row.providerValue), canonicalValue: storedShape(row.canonicalValue),
        factId: row.factId as Id<"facts"> | null, updatedAt: row.at,
      };
      if (existing) await ctx.db.replace(existing._id, doc);
      else await ctx.db.insert("canonOutboundShadow", doc);
    },
  };
}

export type { DealSource };

/**
 * Facts one transaction may convert into records' streams, shared by all of
 * its deal, account and contact writes (keyed by the mutation's ctx). A
 * converted fact costs one read and at most three writes (its entry, and for a
 * pending proposal its ledgerFactId patch and its proposal-queue row; a decided
 * one costs its proposal and its decision). A record whose history does not
 * fit what is left waits, unless it is the transaction's first, so a
 * transaction converts at most 3,000 facts or one record's history: a deal
 * holds at most 12 x 200 facts and an account or contact is converted only
 * with at most PARTY_CONVERSION_FACTS_MAX (4,000) facts, about 12,000 writes,
 * inside Convex's 16,000 written and 32,000 read. Past the budget, records are
 * written to `facts` only and converted later; a larger account or contact
 * history stays in `facts`.
 */
const CONVERSION_FACT_BUDGET = 3_000;
const conversionBudgets = new WeakMap<MutationCtx, { remaining: number; limit: number }>();

/** The conversion budget of the transaction `ctx` runs in, shared by its deal, account and contact writes. */
function conversionBudgetFor(ctx: MutationCtx) {
  let budget = conversionBudgets.get(ctx);
  if (!budget) conversionBudgets.set(ctx, (budget = { remaining: CONVERSION_FACT_BUDGET, limit: CONVERSION_FACT_BUDGET }));
  return budget;
}

export function dealStores(ctx: MutationCtx, objects = convexObjectStore(ctx)): DealStores {
  return {
    facts: convexLedgerStore(ctx),
    objects,
    conversionBudget: conversionBudgetFor(ctx),
    queueMirror: (job) => queuePartyMirror(ctx, job),
    fieldClaims: fieldClaimStore(ctx),
    async getRow(dealId) {
      return ctx.db.get(dealId as Id<"deals">);
    },
    async patchRow(dealId, patch) {
      const id = dealId as Id<"deals">, to = patch as Partial<Doc<"deals">>;
      const was = to.isClosed === false || to.isWon === true ? await ctx.db.get(id) : null;
      const lostIn = was?.isClosed && !was.isWon ? was.orgId : null;
      await ctx.db.patch(id, to);
      // What was said about trying it again was said of that loss (lostBuyers.ts): the next one is asked about anew.
      if (!lostIn) return;
      const stream = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", lostIn).eq("projectionId", id)).first();
      const said = stream && await ctx.db.query("lostDealAnswers").withIndex("by_orgId_and_dealId", (q) => q.eq("orgId", lostIn).eq("dealId", stream._id)).unique();
      if (said) await ctx.db.delete(said._id);
    },
  };
}

export async function readDealDef(ctx: QueryCtx, orgId: Id<"organizations">) {
  const row = await ctx.db.query("objectDefs").withIndex("by_orgId_apiName", (q) => q.eq("orgId", orgId).eq("apiName", "deal")).unique();
  return { row, ext: row ? fromStored<OrgObjectExtension>(row) : undefined };
}

/**
 * The org's deal definition. A stage a CRM or a person writes is registered
 * as one of the org's stage options first: the CRM is the system of record
 * for its pipeline's stage names, so its values are never rejected. A `past`
 * value the deal no longer holds is accepted without turning a removed or archived stage back on.
 */
export async function dealDef(ctx: MutationCtx, orgId: Id<"organizations">, stage?: unknown, past = false): Promise<ResolvedObjectDef> {
  const { row, ext } = await readDealDef(ctx, orgId);
  const next = typeof stage === "string" && stage.trim() ? withPicklistOption(STANDARD_OBJECTS.deal, ext, "stage", stage) : null;
  const staysOff = past && ext?.picklistOptions?.stage?.some((o) => o.value === stage);
  if (next && !staysOff) {
    const picklistOptions = storedShape(next.picklistOptions ?? {});
    if (row) await ctx.db.patch(row._id, { picklistOptions, updatedAt: Date.now() });
    else await ctx.db.insert("objectDefs", { orgId, apiName: "deal", registryVersion: next.registryVersion, customFields: [], picklistOptions, updatedAt: Date.now() });
  }
  return resolveObjectDef(STANDARD_OBJECTS.deal, next ?? ext);
}

/**
 * A proposed deal value as the ledger will store it: coerced by the org's deal
 * definition (text trimmed, dates normalized). The gate stores this form in
 * `facts` too, so both ledgers hold the same value. Agents cannot add stages.
 */
async function normalizeDealProposal(ctx: MutationCtx, orgId: Id<"organizations">, attribute: string, value: FactValue): Promise<{ ok: true; value: FactValue } | { ok: false; message: string }> {
  const { ext } = await readDealDef(ctx, orgId);
  const coerced = coerce(resolveObjectDef(STANDARD_OBJECTS.deal, ext), { [attribute]: value }, { mode: "update" });
  if (!coerced.ok) return { ok: false, message: coerced.errors.map((e) => e.message).join("; ") };
  return { ok: true, value: (coerced.values[0]?.value ?? null) as FactValue };
}

/** The stream saveDeal writes `deal` to, found or created now: a sync learns each deal write's ledger shard first. */
export async function dealEntity(ctx: MutationCtx, deal: Doc<"deals">, source?: DealSource): Promise<string> {
  const isProvider = source?.kind === "salesforce" || source?.kind === "hubspot";
  return ensureEntity(convexLedgerStore(ctx), {
    orgId: deal.orgId, projectionId: deal._id,
    ...(isProvider ? { provider: source.kind, externalId: source.crmId } : deal.crmId && deal.crmProvider ? { provider: deal.crmProvider, externalId: deal.crmId } : {}),
  });
}

function stageOptions(def: ResolvedObjectDef) {
  const stage = def.byApiName.get("stage");
  return stage && "options" in stage ? stage.options : [];
}

/**
 * HubSpot says a deal's stage by its id (`contractsent`), in a sync and in the history an import brings
 * (hubspotImport.ts writeHistory). Another pipeline can have a stage labelled "Contract Sent", so its ids match
 * stages by value only, never by label.
 */
const saysStageId = (source: DealSource) => source.kind === "hubspot" || (source.kind === "csv" && source.actorId === "hubspot");

/** The stages of the pipeline a deal is in, where Salesforce's name for two stages means this one's (lib/crmDeals.ts StageWords). */
export async function stagesNear(ctx: QueryCtx, deal: Pick<Doc<"deals">, "orgId" | "stage" | "crmProvider">): Promise<string[]> {
  if (deal.crmProvider !== "salesforce" || !deal.stage) return [];
  return stageOf(await orgPipelines(ctx, deal.orgId), deal.stage)?.pipeline.stages.map((s) => s.value) ?? [];
}

/** Write explicit values of a deal through its ledger stream (see lib/canon/dealLedger.ts writeDeal). */
export async function saveDealValues(
  ctx: MutationCtx,
  deal: Doc<"deals">,
  source: DealSource,
  values: DealValues,
  opts: { now?: number; evidence?: string; creates?: true; deferMirror?: true; columns?: Record<string, unknown>; asOf?: number; reread?: readonly string[]; sent?: true } = {},
): Promise<DealWriteResult & { entityId: string }> {
  const entityId = await dealEntity(ctx, deal, source);
  // A stage a CRM names in its own words ("Closed Won") is the stage Canon already has ("closed_won"), not a second column.
  if (typeof values.stage === "string") {
    const options = stageOptions(resolveObjectDef(STANDARD_OBJECTS.deal, (await readDealDef(ctx, deal.orgId)).ext));
    const shared = source.kind === "salesforce" && !isHistoricalSource(source) && options.filter((o) => matchPicklistOption([o], values.stage as string)).length > 1;
    const near = shared ? await stagesNear(ctx, deal) : [];
    const known = knownStage({ crm: saysStageId(source) ? "hubspot" : "salesforce", options, near }, values.stage);
    if (known) values = { ...values, stage: known };
  }
  const before = "stage" in values ? await projectedStage(ctx, deal.orgId, entityId) : null;
  // A CRM's own write (not a person taking its value) always wins the fields an admin set to follow it.
  const follows = (source.kind === "salesforce" || source.kind === "hubspot") && !source.takenBy ? await transactionFollows(ctx, deal.orgId, source.kind) : null;
  // What waits to be written to the deal's CRM follows from any write but that CRM's own (lib/crmDealQueue.ts).
  const crm = dealCrm(deal);
  const tracked = crm !== null && !opts.sent && !(source.kind === crm && !source.takenBy);
  const claims = tracked && source.kind === "user" && source.byHand ? await fieldClaimsOf(ctx, deal.orgId, entityId) : [];
  const out = await writeDeal(dealStores(ctx), {
    orgId: deal.orgId, def: await dealDef(ctx, deal.orgId, values.stage, isHistoricalSource(source)), dealId: deal._id, streamId: entityId,
    source, values, now: opts.now ?? Date.now(), ...(opts.evidence !== undefined ? { evidence: opts.evidence } : {}), ...(opts.creates ? { creates: opts.creates } : {}),
    ...(opts.deferMirror ? { deferMirror: opts.deferMirror } : {}), ...(opts.columns ? { columns: opts.columns } : {}), ...(opts.asOf !== undefined ? { asOf: opts.asOf } : {}), ...(opts.reread ? { reread: opts.reread } : {}), ...(opts.sent ? { sent: opts.sent } : {}),
    ...(follows?.size ? { crmFollows: (group: string) => follows.has(group) } : {}),
  });
  // A person's edit of a field that follows the deal's CRM lasts until that CRM's next sync: the deal's fingerprint is
  // let go, so the next sync writes it even when the CRM changed nothing.
  if (source.kind === "user" && deal.syncHash && (deal.crmProvider === "salesforce" || deal.crmProvider === "hubspot") && out.result.status !== "invalid") {
    const followed = await transactionFollows(ctx, deal.orgId, deal.crmProvider);
    if (Object.keys(values).some((f) => followed.has(groupOf("deal", f)))) await ctx.db.patch(deal._id, { syncHash: undefined });
  }
  if (tracked) await trackDeal(ctx, deal, entityId, source, claims, await transactionFollows(ctx, deal.orgId, crm));
  // A CRM or a file reopened a deal closed in Canon: what that close kept to put back (lib/dealClosing.ts) is over.
  if (deal.closing && source.kind !== "user" && !(await ctx.db.get(deal._id))?.isClosed) await ctx.db.patch(deal._id, { closing: undefined });
  // A stage change wakes event agents listening for it (lib/agents/crmEvents.ts). A dated past value from an import is
  // history, not a move happening now, so it never wakes them.
  if (before && !isHistoricalSource(source) && out.result.status === "applied") await afterDealWrite(ctx, deal, entityId, before, out.result.version);
  return { ...out, entityId };
}

/**
 * The values a person taking `values` from a CRM record writes: those, and the rest of each one's group as that record
 * last said them (lib/canon/dealLedger.ts crmGroupValues). Authorize every one before writing them.
 */
export async function crmTakenValues(ctx: MutationCtx, deal: Doc<"deals">, provider: "salesforce" | "hubspot", crmId: string, values: DealValues): Promise<DealValues> {
  const entityId = await dealEntity(ctx, deal, { kind: provider, crmId });
  return crmGroupValues(dealStores(ctx), entityId, `${provider}:${crmId}`, values);
}

/** crmTakenValues for a company or a person, by its stream. */
export async function crmPartyTakenValues(ctx: MutationCtx, object: PartyObject, entityId: Id<"canonEntities">, provider: "salesforce" | "hubspot", crmId: string, values: PartyValues): Promise<PartyValues> {
  return crmGroupValues(partyStores(ctx), entityId, `${provider}:${object}:${crmId}`, values, object);
}

/** Archive or restore a deal, by a person or by the CRM that no longer has it (see lib/canon/dealLedger.ts writeDealLifecycle). */
export async function saveDealLifecycle(
  ctx: MutationCtx, deal: Doc<"deals">, op: "delete" | "restore", by: { userId: Id<"users"> } | { provider: "hubspot" | "salesforce"; crmId: string }, expectedVersion?: number,
) {
  const streamId = await dealEntity(ctx, deal, "userId" in by ? { kind: "user", userId: by.userId } : { kind: by.provider, crmId: by.crmId });
  return writeDealLifecycle(dealStores(ctx), {
    orgId: deal.orgId, def: await dealDef(ctx, deal.orgId), dealId: deal._id, streamId, op, by, now: Date.now(), ...(expectedVersion !== undefined ? { expectedVersion } : {}),
  });
}

/**
 * Record a deal write. Call it right after the writer's own insert or patch,
 * in the same mutation, with the attributes that write set; the deals row
 * ends equal to the ledger's projection. `owner`: the owner a CRM sync says
 * (null: none), written through the ledger, which patches the row's
 * `primaryRepId` unless a person holds the owner.
 */
export async function saveDeal(
  ctx: MutationCtx,
  deal: Doc<"deals">,
  source: DealSource,
  attributes: readonly DealAttribute[],
  now = Date.now(),
  opts: { deferMirror?: true; owner?: string | null } = {},
): Promise<DealWriteResult & { entityId: string }> {
  const row = deal as unknown as Record<string, FactValue | undefined>;
  const values: DealValues = { ...Object.fromEntries(attributes.map((a) => [a, row[a] ?? null])), ...(opts.owner !== undefined ? { ownerId: opts.owner } : {}) };
  return saveDealValues(ctx, deal, source, values, { now, ...(opts.deferMirror ? { deferMirror: opts.deferMirror } : {}) });
}

async function dealOfEntity(ctx: MutationCtx, entityId: string) {
  const entity = await ctx.db.get(entityId as Id<"canonEntities">);
  if (entity?.projectionTable !== "deals") return null;
  const id = ctx.db.normalizeId("deals", entity.projectionId);
  const deal = id ? await ctx.db.get(id) : null;
  return deal ? { entity, deal } : null;
}

/** The person behind an accepted deal fact: who accepted it, or who set the rule that did. A standing grant covers no deal fields. */
async function acceptedBy(ctx: MutationCtx, orgId: Id<"organizations">, decider: Decider): Promise<string | null> {
  if (decider.kind !== "rule") return decider.kind === "user" ? decider.userId : null;
  const rules = await ctx.db.query("canonAutoAcceptRules").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(500);
  return rules.find((r) => r.enabled && (r.entityType ?? "opportunity") === "opportunity" && (r.attribute === "stage" || r.attribute === "forecastCategory"))?.updatedBy ?? null;
}

/** Apply the gate's decisions to each decided deal's stream and re-project its row. Facts about accounts and contacts are skipped. */
async function mirrorDealDecisions(ctx: MutationCtx, decided: readonly StoredFact[], decider: Decider, at: number) {
  const byEntity = new Map<string, StoredFact[]>();
  for (const f of decided) byEntity.set(f.entityId, [...(byEntity.get(f.entityId) ?? []), f]);
  for (const [entityId, facts] of byEntity) {
    const target = await dealOfEntity(ctx, entityId);
    if (!target) continue;
    const before = { ...target.deal };
    const patch = await mirrorDecisions(dealStores(ctx), {
      orgId: target.deal.orgId, def: await dealDef(ctx, target.deal.orgId), dealId: target.deal._id, streamId: entityId, decided: facts, decider, at,
    });
    // A proposal can name a stage removed since: the deal is in it now, so it returns to its pipeline rather than hide the deal.
    if (typeof patch.stage === "string") await dealDef(ctx, target.deal.orgId, patch.stage);
    const decided = Object.fromEntries(facts.flatMap((f) => (f.attribute in patch ? [[f.attribute, (patch[f.attribute] ?? null) as FactValue]] : [])));
    const by = "stage" in decided || "forecastCategory" in decided ? await acceptedBy(ctx, target.deal.orgId, decider) : null;
    if (by) await followDealDecision(ctx, before, decided, by);
  }
}

/** The current `facts` resolution of one attribute of an entity. */
export async function factResolution(ctx: MutationCtx, entityId: string, attribute: string): Promise<Resolution> {
  return resolveAttribute(await convexLedgerStore(ctx).factsFor(entityId, attribute));
}

/** Attributes a provider deal sync sets (nextStep and lossReason are not synced). */
export const SYNCED_DEAL_ATTRIBUTES: readonly DealAttribute[] = DEAL_ATTRIBUTES.filter((a) => a !== "nextStep" && a !== "lossReason" && a !== "splitAllocations");

/** Record existing deals' values as `import` facts; reschedules itself until done. */
export const backfillDeals = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())), batchSize: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("deals").paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.batchSize ?? 25, 100) });
    let appended = 0;
    for (const deal of page.page) {
      const { result } = await saveDeal(ctx, deal, { kind: "import" }, DEAL_ATTRIBUTES);
      if (result.status === "applied") appended++;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.canon.backfillDeals, { cursor: page.continueCursor, batchSize: args.batchSize });
    }
    return { deals: page.page.length, appended, done: page.isDone };
  },
});

/** Facts one backfill transaction converts before it hands the rest of its page to the next run (see CONVERSION_FACT_BUDGET). */
const BACKFILL_FACT_BUDGET = CONVERSION_FACT_BUDGET;

/** Deals one step of the creation date walk repairs, and stalled deals one cron tick tries again. */
const CREATION_PAGE = 20, CREATION_RETRIES = 200;
const CREATION_RETRY_MS = 15 * 60_000;

/** Give one imported deal its CRM creation time, on its stream and its row. True when no stored date says what that is. */
async function restoreDealCreation(ctx: MutationCtx, deal: Doc<"deals">): Promise<boolean> {
  if (!deal.crmId || deal.origin || deal.copyOf || deal.lastSyncAt === NOT_WRITTEN ||
      (deal.crmProvider !== "hubspot" && deal.crmProvider !== "salesforce")) return false;
  let createdAt = importedDealCreatedAt(deal);
  if (createdAt === undefined && deal.crmProvider === "salesforce" && deal.rawData === undefined && validCreationTime(deal.createdAt)) {
    const firstImport = await ctx.db.query("sfImportJobs").withIndex("by_orgId_and_startedAt", q => q.eq("orgId", deal.orgId)).first();
    const imported = await ctx.db.query("sfImportIds").withIndex("by_orgId_and_sfId", q => q.eq("orgId", deal.orgId).eq("sfId", deal.crmId!)).first();
    if (imported?.object === "Opportunity" && firstImport && deal.createdAt < firstImport.startedAt && firstImport.startedAt <= deal._creationTime) {
      createdAt = deal.createdAt;
    }
  }
  if (createdAt === undefined) return true;
  const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", q => q.eq("orgId", deal.orgId).eq("projectionId", deal._id)).first();
  if (entity) {
    if (entity.projectionTable !== "deals") return false;
    const eligible = await confirmDealCreation(convexObjectStore(ctx), {
      orgId: deal.orgId, def: await dealDef(ctx, deal.orgId), now: Date.now(),
    }, entity._id, createdAt);
    if (!eligible) return false;
  }
  if (deal.createdAt !== createdAt || deal.rawData === undefined) {
    await ctx.db.patch(deal._id, { createdAt, ...(deal.rawData === undefined ? { rawData: { CreatedDate: createdAt } } : {}) });
  }
  return false;
}

/** The walk's row, and whether the walk still stands at `cursor`: a step run twice, or late, moves nothing. */
async function creationWalk(ctx: QueryCtx, cursor: string | null) {
  const progress = await ctx.db.query("dealCreationMigration").unique();
  return { progress, here: !progress?.complete && !progress?.scanned && (progress?.cursor ?? null) === cursor };
}

const creationPage = (ctx: QueryCtx, cursor: string | null, numItems: number) =>
  ctx.db.query("deals").paginate({ cursor, numItems, maximumBytesRead: 2_000_000 });

/** Move the walk past a page whose every deal is repaired or has a stall row, and schedule its next step. Complete only with no stall left. */
async function advanceCreationWalk(
  ctx: MutationCtx, progress: Doc<"dealCreationMigration"> | null,
  page: { continueCursor: string; isDone: boolean }, missing: number, single?: number,
) {
  const complete = page.isDone && !(await ctx.db.query("dealCreationStalls").first());
  const next = { cursor: page.continueCursor, scanned: page.isDone, complete, missingDate: (progress?.missingDate ?? 0) + missing, updatedAt: Date.now() };
  if (progress) await ctx.db.patch(progress._id, next);
  else await ctx.db.insert("dealCreationMigration", next);
  if (complete) console.log("Deals awaiting a CRM creation date", next.missingDate);
  if (page.isDone) return;
  const left = (single ?? 1) - 1;
  await ctx.scheduler.runAfter(left ? 0 : 1000, internal.canon.repairDealCreationDates, { cursor: page.continueCursor, ...(left ? { single: left } : {}) });
}

const creationStep = { cursor: v.union(v.string(), v.null()), single: v.optional(v.number()) };

/** One step of the walk in one transaction: a page of deals, or one deal while `single` counts down a page that failed. */
export const restoreDealCreationDates = internalMutation({
  args: creationStep,
  returns: v.null(),
  handler: async (ctx, { cursor, single }) => {
    const { progress, here } = await creationWalk(ctx, cursor);
    if (!here) return null;
    const page = await creationPage(ctx, cursor, single ? 1 : CREATION_PAGE);
    let missing = 0;
    for (const deal of page.page) if (await restoreDealCreation(ctx, deal)) missing++;
    await advanceCreationWalk(ctx, progress, page, missing, single);
    return null;
  },
});

/** Record the one deal at the cursor as stalled and let the walk go on without it. */
export const stallDealCreation = internalMutation({
  args: { ...creationStep, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { cursor, single, reason }) => {
    const { progress, here } = await creationWalk(ctx, cursor);
    if (!here) return null;
    const page = await creationPage(ctx, cursor, 1);
    const first = !(await ctx.db.query("dealCreationStalls").first());
    const now = Date.now();
    for (const deal of page.page) {
      console.error("Deal creation date not repaired", deal._id, reason);
      await ctx.db.insert("dealCreationStalls", { dealId: deal._id, reason, attempts: 1, firstFailedAt: now, retryAt: now + CREATION_RETRY_MS });
    }
    if (first && page.page.length) {
      await ctx.scheduler.runAfter(0, internal.appErrors.notify, {
        path: "background job: CRM deal creation dates", count: 1,
        message: `A deal could not be repaired (${reason}). It is retried, and the dealCreationStalls table lists every such deal.`,
      });
    }
    await advanceCreationWalk(ctx, progress, page, 0, single);
    return null;
  },
});

/** What the cron has to do: the cursor of a walk that stopped (absent while one runs or is over), and the stalled deals due again. */
export const dealCreationWork = internalQuery({
  args: {},
  returns: v.object({ cursor: v.optional(v.union(v.string(), v.null())), due: v.array(v.object({ id: v.id("dealCreationStalls"), attempts: v.number() })) }),
  handler: async (ctx) => {
    const progress = await ctx.db.query("dealCreationMigration").unique();
    const now = Date.now();
    const stopped = !progress || (!progress.complete && !progress.scanned && now - progress.updatedAt >= 60_000);
    const due = await ctx.db.query("dealCreationStalls").withIndex("by_retryAt", q => q.lte("retryAt", now)).take(CREATION_RETRIES);
    return { ...(stopped ? { cursor: progress?.cursor ?? null } : {}), due: due.map(s => ({ id: s._id, attempts: s.attempts })) };
  },
});

/** Repair a stalled deal and drop its row in one transaction. The last row to go after the walk completes the repair. */
export const retryDealCreation = internalMutation({
  args: { id: v.id("dealCreationStalls") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const stall = await ctx.db.get(id);
    if (!stall) return null;
    const deal = await ctx.db.get(stall.dealId);
    const missing = deal ? await restoreDealCreation(ctx, deal) : false;
    await ctx.db.delete(id);
    const progress = await ctx.db.query("dealCreationMigration").unique();
    const complete = !!progress?.scanned && !(await ctx.db.query("dealCreationStalls").first());
    if (progress && (missing || complete)) {
      const missingDate = progress.missingDate + (missing ? 1 : 0);
      await ctx.db.patch(progress._id, { missingDate, complete });
      if (complete) console.log("Deals awaiting a CRM creation date", missingDate);
    }
    return null;
  },
});

/** Put a stalled deal's next try off, up to a day. Only the attempt that failed does: the row may be gone or tried again since. */
export const postponeDealCreation = internalMutation({
  args: { id: v.id("dealCreationStalls"), attempts: v.number(), reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, attempts, reason }) => {
    const stall = await ctx.db.get(id);
    if (!stall || stall.attempts !== attempts) return null;
    console.error("Deal creation date still not repaired", stall.dealId, reason, `after ${attempts + 1} tries`);
    await ctx.db.patch(id, { reason, attempts: attempts + 1, retryAt: Date.now() + Math.min(CREATION_RETRY_MS * 2 ** attempts, 86_400_000) });
    return null;
  },
});

/** Why a repair failed, in words safe to keep: an error's class does not survive the call from an action, and its text can quote a record. */
function creationFailure(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  return /has no hot row and more than/.test(message) ? "history too long to read without its current values" : errorFacts({ message }).message;
}

/**
 * Restore imported deals' CRM creation dates. With a `cursor` it takes the walk's next step. A page that fails is walked
 * again one deal at a time, so one deal that always fails is set aside in `dealCreationStalls` and holds up no other.
 * The cron passes nothing: that restarts a walk that stopped and tries stalled deals again.
 */
export const repairDealCreationDates = internalAction({
  args: { cursor: v.optional(v.union(v.string(), v.null())), single: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const work: { cursor?: string | null; due: { id: Id<"dealCreationStalls">; attempts: number }[] } =
      args.cursor === undefined ? await ctx.runQuery(internal.canon.dealCreationWork, {}) : { cursor: args.cursor, due: [] };
    const { cursor } = work;
    if (cursor !== undefined) {
      let single = args.single;
      if (!single) {
        try {
          await ctx.runMutation(internal.canon.restoreDealCreationDates, { cursor });
        } catch (e) {
          console.error("Deal creation dates: a page failed, so its deals go one at a time", e);
          single = CREATION_PAGE;
        }
      }
      if (single) {
        try {
          await ctx.runMutation(internal.canon.restoreDealCreationDates, { cursor, single });
        } catch (e) {
          await ctx.runMutation(internal.canon.stallDealCreation, { cursor, single, reason: creationFailure(e) });
        }
      }
    }
    for (const { id, attempts } of work.due) {
      try {
        await ctx.runMutation(internal.canon.retryDealCreation, { id });
      } catch (e) {
        await ctx.runMutation(internal.canon.postponeDealCreation, { id, attempts, reason: creationFailure(e) });
      }
    }
    return null;
  },
});

const ledgerTotals = v.object({ deals: v.number(), converted: v.number(), created: v.number(), existing: v.number(), factsRead: v.number() });
type LedgerTotals = typeof ledgerTotals.type;

/**
 * CP1d backfill: give every deal's stream its history, converted from the
 * deal's facts (a deal with none gets a create entry). Idempotent: a stream
 * with entries is skipped, so a run cut short resumes from its cursor and a
 * deal a live write already converted is left alone. Reschedules itself.
 */
export const backfillDealLedger = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())), batchSize: v.optional(v.number()), totals: v.optional(ledgerTotals) },
  handler: async (ctx, args): Promise<LedgerTotals & { done: boolean }> => {
    const totals = { ...(args.totals ?? { deals: 0, converted: 0, created: 0, existing: 0, factsRead: 0 }) };
    const batchSize = Math.max(1, Math.min(args.batchSize ?? 25, 100));
    const page = await ctx.db.query("deals").paginate({ cursor: args.cursor ?? null, numItems: batchSize });
    const defs = new Map<string, ResolvedObjectDef>();
    let read = 0;
    for (const deal of page.page) {
      if (read >= BACKFILL_FACT_BUDGET) {
        // Rerun this page: deals done so far are skipped as existing.
        await ctx.scheduler.runAfter(0, internal.canon.backfillDealLedger, { cursor: args.cursor ?? null, batchSize, totals });
        return { ...totals, done: false };
      }
      let def = defs.get(deal.orgId);
      if (!def) defs.set(deal.orgId, (def = await dealDef(ctx, deal.orgId)));
      const init = await ensureDealStream(dealStores(ctx), { orgId: deal.orgId, def, streamId: await dealEntity(ctx, deal), dealId: deal._id, row: deal, now: Date.now() });
      if (init.status === "deferred") {
        await ctx.scheduler.runAfter(0, internal.canon.backfillDealLedger, { cursor: args.cursor ?? null, batchSize, totals });
        return { ...totals, done: false };
      }
      read += init.factsRead;
      if (init.status !== "existing") totals[init.status]++;
      totals.factsRead += init.factsRead;
    }
    totals.deals += page.page.length;
    totals.existing = totals.deals - totals.converted - totals.created;
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.canon.backfillDealLedger, { cursor: page.continueCursor, batchSize, totals });
    else console.log(`backfillDealLedger done ${JSON.stringify(totals)}`);
    return { ...totals, done: page.isDone };
  },
});

type DealCheck = {
  deals: number;
  matched: number;
  noStream: number;
  mismatched: Array<{ dealId: Id<"deals">; name: string; mismatches: DealMismatch[] }>;
  /** Per attribute: deals whose row holds a value the ledger never resolved. */
  unseen: Record<string, number>;
};

/**
 * CP1d proof, one page of deals: each deal's projection, folded from its
 * stream, must equal its canonFieldState and its deals row.
 */
export const checkDealLedger = internalQuery({
  args: { cursor: v.optional(v.union(v.string(), v.null())), batchSize: v.optional(v.number()) },
  handler: async (ctx, args): Promise<DealCheck & { continueCursor: string; isDone: boolean }> => {
    const page = await ctx.db.query("deals").paginate({ cursor: args.cursor ?? null, numItems: Math.max(1, Math.min(args.batchSize ?? 100, 200)) });
    const out: DealCheck = { deals: 0, matched: 0, noStream: 0, mismatched: [], unseen: {} };
    const defs = new Map<string, ResolvedObjectDef>();
    for (const deal of page.page) {
      out.deals++;
      const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", deal.orgId).eq("projectionId", deal._id)).first();
      const hot = entity && await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", deal.orgId).eq("streamId", entity._id)).unique();
      if (!entity || !hot) {
        out.noStream++;
        continue;
      }
      let def = defs.get(deal.orgId);
      if (!def) defs.set(deal.orgId, (def = resolveObjectDef(STANDARD_OBJECTS.deal, (await readDealDef(ctx, deal.orgId)).ext)));
      const states = await ctx.db.query("canonFieldState").withIndex("by_entityId_attribute", (q) => q.eq("entityId", entity._id)).take(100);
      const projected = project(def, asState(hot));
      const result = compareDeal(def, deal, projected, new Map(states.map((s) => [s.attribute, s])));
      for (const a of result.unseen) out.unseen[a] = (out.unseen[a] ?? 0) + 1;
      if (result.mismatches.length) out.mismatched.push({ dealId: deal._id, name: deal.name, mismatches: result.mismatches });
      else out.matched++;
    }
    return { ...out, continueCursor: page.continueCursor, isDone: page.isDone };
  },
});

/** Run checkDealLedger over every deal and add the pages up. */
export const checkAllDealLedgers = internalAction({
  args: { batchSize: v.optional(v.number()) },
  handler: async (ctx, args): Promise<DealCheck> => {
    const total: DealCheck = { deals: 0, matched: 0, noStream: 0, mismatched: [], unseen: {} };
    let cursor: string | null = null;
    for (;;) {
      const page: DealCheck & { continueCursor: string; isDone: boolean } = await ctx.runQuery(internal.canon.checkDealLedger, { cursor, batchSize: args.batchSize });
      total.deals += page.deals;
      total.matched += page.matched;
      total.noStream += page.noStream;
      total.mismatched.push(...page.mismatched.slice(0, Math.max(0, 50 - total.mismatched.length)));
      for (const [a, n] of Object.entries(page.unseen)) total.unseen[a] = (total.unseen[a] ?? 0) + n;
      if (page.isDone) return total;
      cursor = page.continueCursor;
    }
  },
});

async function factsForEntity(ctx: QueryCtx, entityId: Id<"canonEntities">, attribute: string) {
  return (await ctx.db.query("facts")
    .withIndex("by_entity_attribute_observedAt", (q) => q.eq("entityId", entityId).eq("attribute", attribute))
    .order("desc")
    .take(FACTS_PER_ATTRIBUTE)).map(toStored);
}

/**
 * A deal as it stood at a point in time: `knownAt` (what Canon knew then,
 * transaction time) and/or `validAt` (what was true then, valid time).
 * Bounded: one entity, FACTS_PER_ATTRIBUTE per attribute.
 */
export const dealAsOf = query({
  args: { dealId: v.id("deals"), knownAt: v.optional(v.number()), validAt: v.optional(v.number()) },
  handler: async (ctx, args): Promise<Record<string, { value: FactValue; state: Resolution["state"]; sourceKind: string | null }> | null> => {
    const user = await getCurrentUser(ctx);
    const deal = await ctx.db.get(args.dealId);
    if (!user || !deal || deal.orgId !== user.orgId || !dealVisible(await accessFor(ctx, user), deal)) return null;
    const entity = await ctx.db.query("canonEntities")
      .withIndex("by_orgId_projectionId", (q) => q.eq("orgId", deal.orgId).eq("projectionId", deal._id))
      .first();
    if (!entity) return null;
    const out: Record<string, { value: FactValue; state: Resolution["state"]; sourceKind: string | null }> = {};
    // Fields hidden from the caller's role are not answered (CP14).
    const hidden = new Set(hiddenFields(await accessFor(ctx, user), "deal"));
    for (const attribute of DEAL_ATTRIBUTES) {
      if (hidden.has(attribute)) continue;
      const r = resolveAttribute(await factsForEntity(ctx, entity._id, attribute), undefined, { knownAt: args.knownAt, validAt: args.validAt });
      out[attribute] = { value: r.value, state: r.state, sourceKind: r.sourceKind };
    }
    return out;
  },
});

// ───────────────────────────── Accounts and contacts (CP2a) ─────────────────────────────

const PARTY_OBJECTS = ["account", "contact"] as const satisfies readonly PartyObject[];
const isPartyEntity = (e: Doc<"canonEntities">): e is Doc<"canonEntities"> & { entityType: PartyObject } =>
  (PARTY_OBJECTS as readonly string[]).includes(e.entityType);
const CRM_PROVIDERS = ["hubspot", "salesforce"] as const;
const crmProvider = (provider: string) => (CRM_PROVIDERS as readonly string[]).includes(provider) ? provider as (typeof CRM_PROVIDERS)[number] : null;

export async function readPartyDef(ctx: QueryCtx, orgId: Id<"organizations">, object: PartyObject) {
  const row = await ctx.db.query("objectDefs").withIndex("by_orgId_apiName", (q) => q.eq("orgId", orgId).eq("apiName", object)).unique();
  return { row, ext: row ? fromStored<OrgObjectExtension>(row) : undefined };
}

/**
 * The field type of a `custom.<slug>` attribute: its research agent's answer
 * type when one defines it (a classify agent answers with an option key),
 * else the type of the value it is first written with.
 */
async function customType(ctx: QueryCtx, orgId: Id<"organizations">, attribute: string, value: unknown) {
  const agent = await ctx.db.query("researchAgents")
    .withIndex("by_orgId_and_slug", (q) => q.eq("orgId", orgId).eq("slug", attribute.slice("custom.".length))).unique();
  if (agent) return agent.kind === "classify" || !agent.answerType || agent.answerType === "text" ? "text" : agent.answerType === "boolean" ? "checkbox" : "number";
  return customFieldType(value);
}

/**
 * Which of `attributes` are `custom.<slug>` attributes the org has: a field of
 * its account or contact definition, or a research agent's answer slot that
 * becomes one on first answer. Reads only.
 */
export async function customAttributesOf(ctx: QueryCtx, orgId: Id<"organizations">, object: PartyObject, attributes: readonly string[]): Promise<Set<string>> {
  const custom = [...new Set(attributes)].filter((a) => CUSTOM_ATTRIBUTE.test(a));
  const known = new Set<string>();
  if (!custom.length) return known;
  const def = resolveObjectDef(STANDARD_OBJECTS[object], (await readPartyDef(ctx, orgId, object)).ext);
  for (const attribute of custom) {
    const agent = def.byApiName.has(attribute) ? null : await ctx.db.query("researchAgents")
      .withIndex("by_orgId_and_slug", (q) => q.eq("orgId", orgId).eq("slug", attribute.slice("custom.".length))).unique();
    if (def.byApiName.has(attribute) || agent?.entityType === object) known.add(attribute);
  }
  return known;
}

/**
 * The org's account or contact definition, with each `custom.<slug>` field
 * in `values` registered first, so an agent's answer has a field to land in.
 */
async function partyDef(ctx: MutationCtx, orgId: Id<"organizations">, object: PartyObject, values: Record<string, unknown> = {}, labels: Record<string, string> = {}): Promise<ResolvedObjectDef> {
  const { row, ext } = await readPartyDef(ctx, orgId, object);
  let next = ext;
  for (const [attribute, value] of Object.entries(values)) {
    if (!CUSTOM_ATTRIBUTE.test(attribute) || resolveObjectDef(STANDARD_OBJECTS[object], next).byApiName.has(attribute)) continue;
    const type = await customType(ctx, orgId, attribute, value);
    if (type) next = withCustomField(STANDARD_OBJECTS[object], next, attribute, type, labels[attribute]) ?? next;
  }
  if (next && next !== ext) {
    const doc = { registryVersion: next.registryVersion, customFields: storedShape(next.customFields), updatedAt: Date.now() };
    if (row) await ctx.db.patch(row._id, doc);
    else await ctx.db.insert("objectDefs", { orgId, apiName: object, ...doc, ...(next.picklistOptions ? { picklistOptions: storedShape(next.picklistOptions) } : {}) });
  }
  return resolveObjectDef(STANDARD_OBJECTS[object], next);
}

/** Register one `custom.<slug>` field on the org's account or contact definition now, typed by its AI field. */
export async function registerCustomField(ctx: MutationCtx, orgId: Id<"organizations">, object: PartyObject, attribute: string): Promise<void> {
  await partyDef(ctx, orgId, object, { [attribute]: null });
}

/** Register `custom.<slug>` fields now, each typed by a sample value (a string is text, a number a number, a boolean a checkbox) and named by `labels` when it is new. */
export async function registerTypedCustomFields(ctx: MutationCtx, orgId: Id<"organizations">, object: PartyObject, samples: Record<string, string | number | boolean>, labels: Record<string, string> = {}): Promise<ResolvedObjectDef> {
  return partyDef(ctx, orgId, object, samples, labels);
}

/** Register enrichment's `custom.<slug>` columns on the org's account or contact definition, typed by their values. */
export const ensureCustomFields = internalMutation({
  args: { orgId: v.id("organizations"), object: v.union(v.literal("account"), v.literal("contact")), fields: v.array(v.object({ attribute: v.string(), value: v.union(v.string(), v.number(), v.boolean()) })) },
  handler: async (ctx, a): Promise<null> => {
    await partyDef(ctx, a.orgId, a.object, Object.fromEntries(a.fields.map((f) => [f.attribute, f.value])));
    return null;
  },
});

/** `reads.entries` counts the ledger entries the stores read, for a batch that stops before Convex's read limit. */
export function partyStores(ctx: MutationCtx, reads = { entries: 0 }, objects = convexObjectStore(ctx, reads)): PartyStores {
  return {
    facts: convexLedgerStore(ctx),
    objects,
    conversionBudget: conversionBudgetFor(ctx),
    queueMirror: (job) => queuePartyMirror(ctx, job),
    async factAttributes(entityId, limit) {
      const rows = await ctx.db.query("canonFieldState")
        .withIndex("by_entityId_attribute", (q) => q.eq("entityId", entityId as Id<"canonEntities">))
        .take(limit);
      return rows.map((r) => r.attribute);
    },
    defWith: (orgId, object, values) => partyDef(ctx, orgId as Id<"organizations">, object, values),
    ownership: (orgId) => transactionOwnership(ctx, orgId as Id<"organizations">),
    crmFollows: (orgId, provider, object) => transactionFollows(ctx, orgId as Id<"organizations">, provider, object),
    fieldClaims: fieldClaimStore(ctx),
    firstUnder: (orgId, provider) => firstUnder(ctx, orgId as Id<"organizations">, provider),
  };
}

/** The first canonExternalIds row under `provider` (an operation's claim, lib/canon/partyLedger.ts opClaimOf). */
async function firstUnder(ctx: { db: QueryCtx["db"] }, orgId: Id<"organizations">, provider: string) {
  const row = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", provider)).first();
  return row ? { entityId: await survivorOf(ctx, row.entityId) as string, externalId: row.externalId } : null;
}

/**
 * A CRM sync's bulk writes of companies, people and deals leave their `facts` mirror (facts and canonFieldState,
 * ~half of a new record's writes) to a queue drained in its own transactions. The mirror's writes touch none of the ledger's shard heads,
 * which every append in an org takes in turn, so the drain runs beside the sync instead of lengthening each of its
 * transactions. A record's queued jobs always run, in order, before anything else touches its facts: the first read
 * or write of them in a transaction runs them (flushPartyMirror, called by convexLedgerStore), so a later edit,
 * proposal or decision never resolves against a mirror missing the CRM's values, and confirmations stay in order.
 * Readers that go straight to canonFieldState see a synced record's values once the drain reaches it.
 */
const PARTY_MIRROR_DRAIN = 100;
/** Jobs one flush runs for a record (a record rarely has more than a couple queued). */
const PARTY_MIRROR_FLUSH = 50;
/** A job that fails this many times leaves the queue for partyMirrorFailures, where it waits for a repair. */
const PARTY_MIRROR_ATTEMPTS = 5;
const mirrorDrainChecked = new WeakMap<MutationCtx, Set<string>>();
const mirrorFlushed = new WeakMap<MutationCtx, Set<string>>();

async function queuePartyMirror(ctx: MutationCtx, job: MirrorJob) {
  const orgId = job.orgId as Id<"organizations">;
  await ctx.db.insert("partyMirrorQueue", { orgId, streamId: job.streamId as Id<"canonEntities">, job });
  // A later read of this record's facts in the same transaction runs this job first, as for any queued one.
  mirrorFlushed.get(ctx)?.delete(job.streamId);
  // A CRM sync drains its queue when it ends (lib/heldWakes.ts, convex/objects.ts wakeHeldWrites).
  if (wakesHeld(ctx)) return;
  const checked = mirrorDrainChecked.get(ctx) ?? new Set<string>();
  mirrorDrainChecked.set(ctx, checked);
  if (checked.has(orgId)) return;
  checked.add(orgId);
  if (await ctx.db.query("partyMirrorDrains").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).first()) return;
  await ctx.db.insert("partyMirrorDrains", { orgId, scheduledAt: Date.now() });
  await ctx.scheduler.runAfter(0, internal.canon.drainPartyMirror, { orgId });
}

/**
 * Run a record's queued mirror jobs, oldest first, once per transaction. A job that fails goes to the back of the
 * queue to be tried again, and after PARTY_MIRROR_ATTEMPTS to partyMirrorFailures; it is never dropped.
 */
export async function flushPartyMirror(ctx: MutationCtx, entityId: string) {
  const flushed = mirrorFlushed.get(ctx) ?? new Set<string>();
  mirrorFlushed.set(ctx, flushed);
  if (flushed.has(entityId)) return;
  // Marked first: the mirror's own fact reads and writes for this record come back here.
  flushed.add(entityId);
  const id = ctx.db.normalizeId("canonEntities", entityId);
  if (!id) return;
  const rows = await ctx.db.query("partyMirrorQueue").withIndex("by_streamId", (q) => q.eq("streamId", id)).take(PARTY_MIRROR_FLUSH);
  if (!rows.length) return;
  const stores = { facts: convexLedgerStore(ctx), objects: convexObjectStore(ctx) };
  for (const row of rows) {
    const job = row.job as MirrorJob;
    try {
      await mirrorAppended(stores, job);
      await ctx.db.delete(row._id);
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause);
      const attempts = (row.attempts ?? 0) + 1;
      console.error(`partyMirror: ${job.streamId} was not mirrored (attempt ${attempts}): ${error}`);
      await ctx.db.delete(row._id);
      if (attempts >= PARTY_MIRROR_ATTEMPTS) await ctx.db.insert("partyMirrorFailures", { orgId: row.orgId, streamId: row.streamId, job, error, attempts, failedAt: Date.now() });
      else await ctx.db.insert("partyMirrorQueue", { orgId: row.orgId, streamId: row.streamId, job, attempts });
      // Its later jobs wait for it, so the record's mirror stays in order.
      break;
    }
  }
}

/** Run queued party mirrors (queuePartyMirror) record by record, as many as one transaction's fact reads allow; reschedules itself. */
export const drainPartyMirror = internalMutation({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) => {
    const rows = await ctx.db.query("partyMirrorQueue").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).take(PARTY_MIRROR_DRAIN);
    let done = 0;
    for (const row of rows) {
      if (done > 0 && !partySyncHasBudget(ctx)) break;
      // A record's flush runs all its queued jobs, so a later row of the same record may already be gone.
      if (!(await ctx.db.get(row._id))) continue;
      await flushPartyMirror(ctx, row.streamId);
      done++;
    }
    const left = await ctx.db.query("partyMirrorQueue").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).first();
    if (left) {
      await ctx.scheduler.runAfter(0, internal.canon.drainPartyMirror, { orgId: args.orgId });
      return { records: done, more: true };
    }
    // The queue is empty: the next sync transaction schedules a new drain.
    const marker = await ctx.db.query("partyMirrorDrains").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).first();
    if (marker) await ctx.db.delete(marker._id);
    return { records: done, more: false };
  },
});

/** A drain marker this old with work still queued is a drain that was lost; a new one is scheduled. */
const PARTY_MIRROR_STALE_MS = 15 * 60 * 1000;

/** Every few minutes: restart the party mirror drains that stopped (a failed or lost scheduled run) with work queued. */
export const sweepPartyMirror = internalMutation({
  args: {},
  handler: async (ctx) => {
    let restarted = 0;
    for (const marker of await ctx.db.query("partyMirrorDrains").take(200)) {
      if (Date.now() - marker.scheduledAt < PARTY_MIRROR_STALE_MS) continue;
      const oldest = await ctx.db.query("partyMirrorQueue").withIndex("by_orgId", (q) => q.eq("orgId", marker.orgId)).first();
      if (oldest && Date.now() - oldest._creationTime < PARTY_MIRROR_STALE_MS) continue;
      if (!oldest) {
        await ctx.db.delete(marker._id);
        continue;
      }
      await ctx.db.patch(marker._id, { scheduledAt: Date.now() });
      await ctx.scheduler.runAfter(0, internal.canon.drainPartyMirror, { orgId: marker.orgId });
      restarted++;
    }
    return { restarted };
  },
});

/**
 * The values a stream starts from when an agent fact or a decision is the
 * first thing to touch it: the record's CRM mirror row when that is its
 * projection, else its identity (name and domain, or name and email) as of
 * the entity's creation, so it never reads newer than the record's history.
 */
export async function identitySeed(ctx: MutationCtx, entityId: Id<"canonEntities">): Promise<PartySeed | null> {
  const entity = await ctx.db.get(entityId);
  if (!entity || !isPartyEntity(entity)) return null;
  const accountId = entity.projectionTable === "crmAccounts" ? ctx.db.normalizeId("crmAccounts", entity.projectionId) : null;
  const contactId = entity.projectionTable === "crmContacts" ? ctx.db.normalizeId("crmContacts", entity.projectionId) : null;
  const crmRow = accountId
    ? await ctx.db.get(accountId).then((row) => row && { row, values: crmAccountValues(row) })
    : contactId ? await ctx.db.get(contactId).then((row) => row && { row, values: crmContactValues(row) }) : null;
  const provider = crmRow && crmProvider(crmRow.row.provider);
  if (crmRow && provider) return { source: { kind: provider, crmId: crmRow.row.crmId, rawData: crmRow.row.rawData }, values: crmRow.values };
  const key = entity.entityType === "account" ? ID.domain : ID.email;
  const ext = await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", entityId)).take(20);
  const id = ext.find((x) => x.provider === key)?.externalId ?? null;
  const values: PartyValues = entity.entityType === "account" ? { name: entity.label ?? null, domain: id } : { fullName: entity.label ?? null, email: id };
  if (Object.values(values).every((x) => x === null)) return null;
  return { source: { kind: "import", ref: "canon:identity", actorId: "canon", validFrom: entity.createdAt }, values };
}

type PartyIdentity = { externalIds: ExternalId[]; projectionTable: ProjectionTable; projectionId: string; label?: string };

/** The account or contact `identity` names, found or created. */
async function partyEntity(ctx: MutationCtx, orgId: Id<"organizations">, object: PartyObject, identity: PartyIdentity): Promise<Id<"canonEntities">> {
  return await ensureEntity(convexLedgerStore(ctx), {
    orgId, entityType: object, projectionTable: identity.projectionTable, projectionId: identity.projectionId,
    externalIds: identity.externalIds, ...(identity.label ? { label: identity.label } : {}),
  }) as Id<"canonEntities">;
}

/**
 * Write values of an account or contact through its ledger stream (see
 * lib/canon/partyLedger.ts writeParty). The stream is found or created from
 * `identity`. `seed` starts a new stream; undefined seeds it from identity,
 * null not at all (the write is itself the record's first snapshot).
 */
export async function saveParty(ctx: MutationCtx, p: {
  orgId: Id<"organizations">; object: PartyObject; identity: PartyIdentity | { entityId: Id<"canonEntities"> };
  source: PartySource; values: PartyValues; evidence?: string; seed?: PartySeed | null; now?: number;
  /** Mirror into `facts` from the queue, after this transaction (queuePartyMirror). */
  deferMirror?: true;
  /** Append the values even where the source already said them (writeParty `reassert`). */
  reassert?: true;
  /** Fields this CRM's last seen snapshot may still say (writeParty `reread`). */
  reread?: readonly string[];
  /** Fields whose blank only takes back what this CRM record itself said (writeParty `ownBlanks`). */
  ownBlanks?: readonly string[];
}): Promise<PartyWriteResult & { entityId: Id<"canonEntities"> }> {
  const entityId = "entityId" in p.identity ? p.identity.entityId : await partyEntity(ctx, p.orgId, p.object, p.identity);
  const out = await writeParty(partyStores(ctx), {
    orgId: p.orgId, object: p.object, streamId: entityId, now: p.now ?? Date.now(),
    source: p.source, values: p.values, ...(p.evidence !== undefined ? { evidence: p.evidence } : {}),
    seed: async () => (p.seed === undefined ? identitySeed(ctx, entityId) : p.seed),
    ...(p.deferMirror ? { deferMirror: true as const } : {}), ...(p.reassert ? { reassert: true as const } : {}), ...(p.reread ? { reread: p.reread } : {}), ...(p.ownBlanks ? { ownBlanks: p.ownBlanks } : {}),
  });
  if (p.source.kind === "user" && out.result.status !== "invalid") await letGoFollowed(ctx, p.orgId, p.object, entityId, Object.keys(p.values));
  return { ...out, entityId };
}

function crmAccountIdentity(row: Doc<"crmAccounts">, provider: NonNullable<ReturnType<typeof crmProvider>>): PartyIdentity {
  return { externalIds: accountExternalIds({ domain: row.domain, crm: { provider, crmId: row.crmId } }), projectionTable: "crmAccounts", projectionId: row._id, label: row.name };
}

/**
 * The record saveCrmAccount will write `row` (as it will stand) to, found or created now: a sync learns the ledger shard
 * each account's write takes before it writes them, as for people (crmContactEntity). Null for a row from no CRM.
 */
export async function crmAccountEntity(ctx: MutationCtx, row: Doc<"crmAccounts">): Promise<Id<"canonEntities"> | null> {
  const provider = crmProvider(row.provider);
  return provider ? partyEntity(ctx, row.orgId, "account", crmAccountIdentity(row, provider)) : null;
}

/**
 * Keep a CRM's word on whether the company is a customer, after `row` was read saying `says` (lib/customers.ts
 * crmCustomerStatus). The company's records there share that one word: customer while any of them says so, else that it
 * left, else none. Each source only ever speaks for itself: when this CRM has no word left it turns blank, then whoever
 * still has one (the other CRM, a file) says it again under their own name, as a blank newer than a value would hide it.
 * A changed word is `reassert`ed, as the record giving it may have said it before, while another record's word stood.
 */
async function sayCrmCustomer(ctx: MutationCtx, row: Doc<"crmAccounts">, provider: "salesforce" | "hubspot", entityId: Id<"canonEntities">, says: CustomerStatus | null, opts: { deferMirror?: true }) {
  const state = await streamState(partyStores(ctx).objects, entityId);
  const said = state && state !== "tooLong" ? state.fields.customerStatus?.candidates ?? [] : [];
  const current = said.find((f) => f.sourceKind === provider)?.value ?? null;
  // What a person said stands by itself (lib/canon/personHold.ts): a CRM's word is then only noted beside it, so it is passed on even unchanged.
  const shown = winningFact(said);
  const held = shown !== null && isPersonFact(shown);
  const noted = async () => (await fieldClaimStore(ctx).of(row.orgId, entityId)).some((c) => c.field === "customerStatus" && c.ref === `${ID.crmAccount(provider)}:${row.crmId}`);
  if (current === says && !(held && (says || await noted()))) return;
  // After every word said so far: one said again below is dated a moment ahead, and two records can sync at one instant.
  const now = Math.max(Date.now(), ...said.map((f) => f.observedAt + 1));
  const say = (source: PartySource, customerStatus: PartyValues[string], at: number, reassert = true) =>
    saveParty(ctx, { orgId: row.orgId, object: "account", seed: null, identity: { entityId }, source, values: { customerStatus }, now: at, ...(reassert ? { reassert } : {}), ...opts });
  let word = says, crmId = row.crmId, unread = false;
  const merged = says === "customer" ? [] : await ctx.db.query("canonEntities").withIndex("by_orgId_mergedInto", (q) => q.eq("orgId", row.orgId).eq("mergedInto", entityId)).take(20);
  for (const id of says === "customer" ? [] : [entityId, ...merged.map((e) => e._id)]) {
    for (const ext of await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", id)).take(50)) {
      if (word === "customer" || ext.provider !== ID.crmAccount(provider) || ext.externalId === row.crmId) continue;
      const other = await ctx.db.query("crmAccounts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", row.orgId).eq("crmId", ext.externalId)).first();
      const its = other && crmCustomerStatus(provider, other.rawData);
      if (its === undefined) unread = true;
      else if (its === "customer" || (its && !word)) { word = its; crmId = ext.externalId; }
    }
  }
  // Last read without the field, a record has not taken back what it may have said.
  if (word !== "customer" && unread && current !== null) return;
  if (word) {
    if (word !== current || held) await say({ kind: provider, crmId }, word, now, word !== current);
    return;
  }
  const { result } = await say({ kind: provider, crmId: row.crmId }, null, now);
  // The write itself knows whether the person's answer held: a field an admin set to always follow this CRM is let go.
  if ("held" in result && result.held?.length) return;
  const left = said.find((f) => f.value !== null && f.sourceKind !== provider && (f.sourceKind === "import" || f.sourceKind === "salesforce" || f.sourceKind === "hubspot"));
  if (!left) return;
  const { sourceKind: kind, sourceRef: ref } = left;
  await say(kind === "salesforce" || kind === "hubspot" ? { kind, crmId: ref.slice(`${ID.crmAccount(kind)}:`.length) } : { kind: "import", ref, actorId: "canon" }, left.value, now + 1);
}

/**
 * Record a crmAccounts row a sync just wrote. Call it in the same mutation, after the insert or patch. A CRM company
 * with no country clears only the one that CRM gave. `countryRead`: whether the sync read the country at all. Where it
 * couldn't, the CRM says nothing of it, not even the one the row keeps; left out, only HubSpot's blank is one.
 */
export async function saveCrmAccount(ctx: MutationCtx, row: Doc<"crmAccounts">, extra: PartyValues = {}, { countryRead, ...opts }: { deferMirror?: true; countryRead?: boolean } = {}) {
  const provider = crmProvider(row.provider);
  if (!provider) return null;
  const out = await saveParty(ctx, {
    orgId: row.orgId, object: "account", seed: null, ...opts,
    identity: crmAccountIdentity(row, provider),
    source: { kind: provider, crmId: row.crmId, rawData: row.rawData },
    values: { ...(countryRead ?? provider === "hubspot" ? { country: null } : {}), ...crmAccountValues(countryRead === false ? { ...row, country: undefined } : row) },
    ownBlanks: ["country"],
    // Not always read: a company unchanged in its CRM since the last sync still says its country.
    reread: ["country"],
  });
  // What a record says of being a customer and a portal import's further values (custom properties), with no snapshot time, as saveCrmContact writes them.
  const customerStatus = crmCustomerStatus(provider, row.rawData);
  if (customerStatus !== undefined) await sayCrmCustomer(ctx, row, provider, out.entityId, customerStatus, opts);
  if (!Object.keys(extra).length) return out;
  return saveParty(ctx, { orgId: row.orgId, object: "account", seed: null, identity: { entityId: out.entityId }, source: { kind: provider, crmId: row.crmId }, values: extra, ...opts });
}

function crmContactIdentity(row: Doc<"crmContacts">, provider: NonNullable<ReturnType<typeof crmProvider>>, extra: PartyValues): PartyIdentity {
  const { fullName } = crmContactValues(row);
  return {
    // A portal import's other emails name the person too, so a CRM contact whose second address Canon has as someone's primary lands on them.
    externalIds: contactExternalIds({ email: row.email, otherEmails: Array.isArray(extra.additionalEmails) ? extra.additionalEmails : null, crm: { provider, crmId: row.crmId } }),
    projectionTable: "crmContacts", projectionId: row._id,
    ...(typeof fullName === "string" ? { label: fullName } : {}),
  };
}

/**
 * The record saveCrmContact will write `row` (as it will stand) to, found or created now: a sync learns the ledger shard
 * each person's write takes before it writes them (convex/hubspot.ts prepareContacts). Null for a row from no CRM.
 */
export async function crmContactEntity(ctx: MutationCtx, row: Doc<"crmContacts">, extra: PartyValues = {}): Promise<Id<"canonEntities"> | null> {
  const provider = crmProvider(row.provider);
  return provider ? partyEntity(ctx, row.orgId, "contact", crmContactIdentity(row, provider, extra)) : null;
}

/** Record a crmContacts row a sync or import just wrote. Call it in the same mutation, after the insert or patch. */
export async function saveCrmContact(ctx: MutationCtx, row: Doc<"crmContacts">, extra: PartyValues = {}, opts: { deferMirror?: true } = {}) {
  const provider = crmProvider(row.provider);
  if (!provider) return null;
  const out = await saveParty(ctx, {
    orgId: row.orgId, object: "contact", seed: null, ...opts,
    identity: crmContactIdentity(row, provider, extra),
    source: { kind: provider, crmId: row.crmId, rawData: row.rawData }, values: crmContactValues(row),
  });
  // What a portal import reads beside the mirror row (lifecycle stage, lead status), from the same source record. It
  // carries no snapshot time: a sync's snapshot at the same time, which left these fields out, must not refuse them.
  if (!Object.keys(extra).length) return out;
  return saveParty(ctx, { orgId: row.orgId, object: "contact", seed: null, identity: { entityId: out.entityId }, source: { kind: provider, crmId: row.crmId }, values: extra, ...opts });
}

/**
 * The ledger streams of a CRM's contacts, by CRM id: a merged one's survivor's, or null when the survivor has a contact of
 * its own in that CRM, which says where the person works. A contact with no stream is left out. Ask through
 * lib/crmLinks.ts crmStreams, which keeps each call inside Convex's read limit.
 */
export const crmContactStreams = internalQuery({
  args: { orgId: v.id("organizations"), provider: v.union(v.literal("hubspot"), v.literal("salesforce")), crmIds: v.array(v.string()) },
  returns: v.array(v.object({ crmId: v.string(), stream: v.union(v.id("canonEntities"), v.null()) })),
  handler: async (ctx, { orgId, provider, crmIds }) => (await Promise.all(crmIds.map(async (crmId) => {
    const named = await ctx.db.query("canonExternalIds")
      .withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", ID.crmContact(provider)).eq("externalId", crmId)).first();
    if (!named) return [];
    const stream = await survivorOf(ctx, named.entityId);
    if (stream === named.entityId) return [{ crmId, stream }];
    const own = await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", stream)).take(50);
    return [{ crmId, stream: own.some((id) => id.provider === named.provider) ? null : stream }];
  }))).flat(),
});

/**
 * Each CRM company's or person's ledger stream (merged records resolve to their survivor) and the key the register
 * lists it by: its domain or email.
 */
export const crmPartyRefs = internalQuery({
  args: { orgId: v.id("organizations"), provider: v.union(v.literal("hubspot"), v.literal("salesforce")), object: v.union(v.literal("account"), v.literal("contact"), v.literal("lead")), crmIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const provider = args.object === "account" ? ID.crmAccount(args.provider) : args.object === "lead" ? ID.salesforceLead : ID.crmContact(args.provider);
    return Promise.all(args.crmIds.map(async (crmId) => {
      const ext = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", args.orgId).eq("provider", provider).eq("externalId", crmId)).first();
      const row = args.object === "lead" ? null : args.object === "account"
        ? await ctx.db.query("crmAccounts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", crmId)).first()
        : await ctx.db.query("crmContacts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", crmId)).first();
      const key = row ? (args.object === "account" ? (row as Doc<"crmAccounts">).domain : (row as Doc<"crmContacts">).email) : undefined;
      return { crmId, streamId: ext ? await survivorOf(ctx, ext.entityId) : null, key: key?.trim().toLowerCase() || null };
    }));
  },
});

/**
 * Whether a register row holds `values` now: an approved fix whose write conflicted may have landed already. A
 * mutation because the party stores are; with no values to register, it writes nothing.
 */
export const recordHolds = internalMutation({
  args: { orgId: v.id("organizations"), object: v.union(v.literal("account"), v.literal("contact")), recordId: v.string(), values: v.record(v.string(), v.union(v.string(), v.null())) },
  handler: (ctx, args): Promise<boolean> => recordHoldsIn(partyStores(ctx), args),
});

/**
 * The Salesforce live sync's inbound change to a record on the ledger: a
 * partial Salesforce snapshot of the fields the ledger tracks, dated by the
 * change's commit time. The register row takes it from the projector's
 * write-back (docs/cp0-object-layer.md, "One register"), so the sync never
 * writes those fields to the row itself.
 */
export const saveSyncedRecordPatch = internalMutation({
  args: {
    orgId: v.id("organizations"),
    object: v.union(v.literal("account"), v.literal("contact")),
    recordId: v.string(),
    sfId: v.string(),
    /** The stream the register links the row to: the change lands there, and the row's and Salesforce's ids become its identity. */
    streamId: v.string(),
    patch: v.record(v.string(), v.union(v.string(), v.number(), v.null())),
    at: v.number(),
    /** The sync applies these values because Salesforce wins them (its authority, or a person's resolution), not because they are newer. */
    reassert: v.optional(v.boolean()),
    /** The sync operation's key, claimed with the write: a retry replays without writing again, so it never re-dates a value over a later edit. */
    idempotencyKey: v.string(),
  },
  handler: async (ctx, args) => {
    const s = partyStores(ctx);
    const entityId = await registerStream(ctx, args.orgId, args.object, args.streamId);
    if (!entityId) return {
      entityId: args.streamId, status: "invalid",
      rejected: [{ field: "streamId", message: `stream ${args.streamId} is not this org's ${args.object}` }],
    };
    const op = { provider: `op:sync:${args.object}`, key: args.idempotencyKey };
    if ((await s.objects.findByExternalId(args.orgId, op.provider, op.key)) !== null) return { entityId, status: "unchanged", rejected: [] };
    const ids = args.object === "account"
      ? accountExternalIds({ recordId: args.recordId, crm: { provider: "salesforce", crmId: args.sfId } })
      : contactExternalIds({ recordId: args.recordId, crm: { provider: "salesforce", crmId: args.sfId } });
    for (const id of ids) {
      if ((await s.objects.findByExternalId(args.orgId, id.provider, id.externalId)) === null) await s.objects.addExternalId(args.orgId, entityId, id.provider, id.externalId);
    }
    const out = await writeParty(s, {
      orgId: args.orgId, object: args.object, streamId: entityId, now: Date.now(), values: recordEditValues(args.object, args.patch),
      source: { kind: "salesforce", crmId: args.sfId, rawData: { SystemModstamp: args.at } }, partial: true,
      ...(args.reassert ? { reassert: true as const } : {}),
      ownership: await transactionOwnership(ctx, args.orgId),
    });
    if (!out.rejected.length) await s.objects.addExternalId(args.orgId, entityId, op.provider, op.key);
    return { entityId, status: out.result.status, rejected: out.rejected };
  },
});

/**
 * The stream a register row names, when it is this org's record of that object. A row merged into another
 * names its survivor (CP15a): a Salesforce change to the merged record lands on the record it became.
 */
export async function registerStream(ctx: QueryCtx, orgId: Id<"organizations">, object: "account" | "contact", streamId: string) {
  const named = ctx.db.normalizeId("canonEntities", streamId);
  const entityId = named ? await survivorOf(ctx, named) : null;
  const entity = entityId ? await ctx.db.get(entityId) : null;
  if (!entity || entity.orgId !== orgId || entity.entityType !== object) return undefined;
  return entity._id;
}

/** A person's edit of a register account or contact, as objects.ts writeParty hands it to saveRecordEditIn. */
type RecordEditSave = {
  personal?: boolean;
  orgId: Id<"organizations">; userId: Id<"users">; object: PartyObject; recordId: string; patch: RecordPatch;
  snapshot?: RecordAccountSnapshot | RecordContactSnapshot; idempotencyKey: string;
  /** The stream the register row is linked to (one register): the edit goes there, and the row's id becomes its identity. */
  streamId?: string;
  /** The paid provider call that found the values, when the person ran a work-email lookup rather than typing them. */
  automation?: AutomationMark;
  found?: { provider: string; callId: Id<"providerCalls"> };
  /** Values the record must still hold when this writes (a module's approved proposal, CAS): else nothing is written. */
  expect?: Record<string, string | null>;
  /** The version the stream must be at when this writes, 0 for a row with no stream yet: else nothing is written. */
  expectedVersion?: number;
  /** Why the person made the edit, kept on each value it writes (an approved account hierarchy fix's quotes). */
  evidence?: string;
};

/**
 * A person's edit of a register account or contact, in the caller's transaction (objects.ts writeParty, its one
 * caller): the ledger's write (writeRecordEdit), then a followed field let go. A record worked for the first time is
 * promoted: its stream starts from `snapshot`, the row as it was before the edit. The edit is one operation, named by
 * its idempotency key: a replay of it changes nothing.
 */
export async function saveRecordEditIn(ctx: MutationCtx, args: RecordEditSave) {
  const streamId = args.streamId ? await registerStream(ctx, args.orgId, args.object, args.streamId) : undefined;
  const out = await writeRecordEdit(partyStores(ctx), {
    ...(args.expect ? { expect: args.expect } : {}), ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
    ...(args.evidence !== undefined ? { evidence: args.evidence } : {}), ...(streamId ? { streamId } : {}),
    orgId: args.orgId, object: args.object, recordId: args.recordId, patch: args.patch, userId: args.userId, key: args.idempotencyKey, personal: args.personal,
    now: Date.now(), ownership: await transactionOwnership(ctx, args.orgId), identitySeed: (entityId) => identitySeed(ctx, entityId as Id<"canonEntities">),
    ...(args.snapshot ? { snapshot: args.snapshot } : {}), ...(args.found ? { found: args.found } : {}), ...(args.automation ? { automation: args.automation } : {}),
  });
  if (out.result.status !== "invalid" && out.result.status !== "conflict") await letGoFollowed(ctx, args.orgId, args.object, out.entityId as Id<"canonEntities">, Object.keys(args.patch));
  return out;
}

/**
 * Delete or restore a register row (records.bulkRegister): a `lifecycle` entry
 * on its stream, which an unworked row gets by being promoted first
 * (lib/canon/partyLedger.ts writeRecordLifecycle).
 */
export const saveRecordLifecycle = internalMutation({
  args: {
    orgId: v.id("organizations"),
    userId: v.id("users"),
    object: v.union(v.literal("account"), v.literal("contact")),
    recordId: v.string(),
    op: v.union(v.literal("delete"), v.literal("restore")),
    snapshot: v.optional(v.union(accountSnapshot, contactSnapshot)),
    /** The stream the record-service row is linked to, when it has one. */
    streamId: v.optional(v.string()),
    /** The version the stream must be at, 0 for a row with no stream yet. */
    expectedVersion: v.optional(v.number()),
  },
  handler: (ctx, args) => saveRecordLifecycleIn(ctx, args),
});

/** saveRecordLifecycle's write in the caller's transaction (objects.lifecycleFor), its answer as bulkRegister reports it. */
export async function saveRecordLifecycleIn(ctx: MutationCtx, args: {
  orgId: Id<"organizations">; userId: Id<"users">; object: PartyObject; recordId: string; op: "delete" | "restore";
  snapshot?: RecordAccountSnapshot | RecordContactSnapshot; streamId?: string; expectedVersion?: number;
}): Promise<{ status: string; message?: string; version?: number; expectedVersion?: number }> {
    const streamId = args.streamId ? await registerStream(ctx, args.orgId, args.object, args.streamId) : undefined;
    const { result } = await writeRecordLifecycle(partyStores(ctx), {
      ...(streamId ? { streamId } : {}), ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
      orgId: args.orgId, object: args.object, recordId: args.recordId, op: args.op, userId: args.userId, now: Date.now(),
      identitySeed: (entityId) => identitySeed(ctx, entityId as Id<"canonEntities">), ...(args.snapshot ? { snapshot: args.snapshot } : {}),
    });
    if (result.status === "deferred") return { status: "invalid", message: "This record's history is still being moved onto the ledger; try again in a moment" };
    if (result.status === "invalid") return { status: "invalid", message: result.errors.map((e) => e.message).join("; ") };
    if (result.status === "conflict") {
      return args.expectedVersion === undefined
        ? { status: "invalid", message: "Someone else changed this record; reload and try again" }
        : { status: "conflict", version: result.version, expectedVersion: args.expectedVersion };
    }
    return { status: result.status, version: result.version };
}

/**
 * Would saveRecordEditIn take this edit whole? The fields it would leave out (an invalid value, a field the user's
 * ownership denies, a unique value another record holds), checked in the caller's transaction (objects.ts writeParty).
 */
export async function checkRecordEditIn(ctx: QueryCtx, args: {
orgId: Id<"organizations">; object: PartyObject; recordId: string; patch: RecordPatch; idempotencyKey: string;
snapshot?: RecordAccountSnapshot | RecordContactSnapshot; streamId?: string; references?: { userId: Id<"users">; admitted: readonly string[] }; found?: boolean;
}): Promise<{ patch: RecordPatch; refused: CoerceError[]; version: number; unnamed?: CoerceError[] }> {
    const lookup: PartyLookup = {
      async findEntityByExternalId(orgId, provider, externalId) {
        const row = await ctx.db.query("canonExternalIds")
          .withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId as Id<"organizations">).eq("provider", provider).eq("externalId", externalId))
          .first();
        return row ? survivorOf(ctx, row.entityId) : null;
      },
      async findEntityByProjection(orgId, projectionId) {
        const row = await ctx.db.query("canonEntities")
          .withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId as Id<"organizations">).eq("projectionId", projectionId))
          .first();
        return row ? survivorOf(ctx, row._id) : null;
      },
      labelOf: (entityId) => recordLabel(ctx, entityId),
      firstUnder: (orgId, provider) => firstUnder(ctx, orgId as Id<"organizations">, provider),
    };
    // An edit's fields are standard ones (recordEditValues), so the stored definition is the one the save resolves.
    const def = resolveObjectDef(STANDARD_OBJECTS[args.object], (await readPartyDef(ctx, args.orgId, args.object)).ext);
    const { streamId, ...edit } = await checkPartyEdit(lookup, {
      orgId: args.orgId, object: args.object, def, recordId: args.recordId, patch: args.patch, key: args.idempotencyKey,
      ownership: await orgOwnership(ctx, args.orgId), ...(args.snapshot ? { snapshot: args.snapshot } : {}),
      ...(args.streamId ? { streamId: args.streamId } : {}), ...(args.found ? { found: true } : {}),
    });
    const stream = streamId === null ? null : ctx.db.normalizeId("canonEntities", streamId);
    const head = stream ? await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", stream)).order("desc").first() : null;
    const checked = { ...edit, version: head?.version ?? 0 };
    if (!args.references) return checked;
    const access = (await principalAccess(ctx, args.orgId, [args.references.userId]))?.[0];
    if (!access) throw new ConvexError("You are no longer a member of this workspace");
    return { ...checked, unnamed: await referenceErrors(ctx, { orgId: args.orgId, access, admitted: new Set(args.references.admitted) }, def, args.patch) };
}

/** A crmFieldFollows row's object: a deal's carries none, as every row before companies and people did. */
export const followObject = (r: Pick<Doc<"crmFieldFollows">, "object">): HeldObject => r.object ?? "deal";

/**
 * The fields of `object` the workspace set to always follow `provider`, as a key (sorted, comma-separated; "" for none)
 * that a sync folds into each record's fingerprint (a deal's syncHash, a company's or person's mirror row
 * `followsKey`), so a change to them writes each record once more.
 */
export async function crmFollowsKey(ctx: { db: QueryCtx["db"] }, orgId: Id<"organizations">, provider: "salesforce" | "hubspot", object: HeldObject = "deal"): Promise<string> {
  const rows = await ctx.db.query("crmFieldFollows").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(200);
  return rows.filter((r) => r.provider === provider && followObject(r) === object).map((r) => r.attribute).sort().join(",");
}

const followReads = new WeakMap<MutationCtx, Map<string, Promise<Doc<"crmFieldFollows">[]>>>();

/** The fields of `object` (by group lead) that always follow `provider` in the workspace (crmFieldFollows), read once per transaction. */
async function transactionFollows(ctx: MutationCtx, orgId: Id<"organizations">, provider: "salesforce" | "hubspot", object: HeldObject = "deal"): Promise<Set<string>> {
  let reads = followReads.get(ctx);
  if (!reads) followReads.set(ctx, (reads = new Map()));
  let read = reads.get(orgId);
  if (!read) reads.set(orgId, (read = ctx.db.query("crmFieldFollows").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(200)));
  return new Set((await read).filter((r) => r.provider === provider && followObject(r) === object).map((r) => r.attribute));
}

/**
 * A person's edit of a company's or person's field that follows one of its CRMs lasts until that CRM's next sync: the
 * record's mirror rows let go of their fingerprint (`followsKey`), so the next sync writes them even when the CRM
 * changed nothing, as a deal's syncHash is let go (saveDealValues).
 */
async function letGoFollowed(ctx: MutationCtx, orgId: Id<"organizations">, object: PartyObject, entityId: Id<"canonEntities">, fields: readonly string[]) {
  for (const provider of ["salesforce", "hubspot"] as const) {
    const followed = await transactionFollows(ctx, orgId, provider, object);
    if (!fields.some((f) => followed.has(groupOf(object, f)))) continue;
    const ids = await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", entityId)).take(50);
    for (const x of ids.filter((x) => x.provider === (object === "account" ? ID.crmAccount(provider) : ID.crmContact(provider)))) {
      const row = object === "account"
        ? await ctx.db.query("crmAccounts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId).eq("crmId", x.externalId)).first()
        : await ctx.db.query("crmContacts").withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId).eq("crmId", x.externalId)).first();
      if (row?.followsKey && row.provider === provider) await ctx.db.patch(row._id, { followsKey: undefined });
    }
  }
}

const ownershipReads = new WeakMap<MutationCtx, Map<string, Promise<OwnershipOverride[]>>>();

/** orgOwnership read once per transaction: every account and contact write in it (sync, promotion, backfill, edits) applies the same overrides. */
function transactionOwnership(ctx: MutationCtx, orgId: Id<"organizations">): Promise<OwnershipOverride[]> {
  let reads = ownershipReads.get(ctx);
  if (!reads) ownershipReads.set(ctx, (reads = new Map()));
  let read = reads.get(orgId);
  if (!read) reads.set(orgId, (read = orgOwnership(ctx, orgId)));
  return read;
}

/** The org's field-ownership overrides (canonFieldOwnership), as the gate and record edits apply them. */
export async function orgOwnership(ctx: { db: QueryCtx["db"] }, orgId: Id<"organizations">): Promise<OwnershipOverride[]> {
  return (await ctx.db.query("canonFieldOwnership").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).take(500))
    .map((r) => ({ sourceKind: r.sourceKind, attribute: r.attribute, allowed: r.allowed, entityType: r.entityType }));
}

/**
 * A proposed value as both ledgers will store it: coerced by the org's
 * definition (text trimmed, dates normalized). A `custom.<slug>` attribute is
 * registered as a field first. Agents cannot add deal stages.
 */
export async function normalizeProposal(ctx: MutationCtx, orgId: Id<"organizations">, entityType: EntityType, attribute: string, value: FactValue): Promise<{ ok: true; value: FactValue } | { ok: false; message: string }> {
  if (entityType === "opportunity") return normalizeDealProposal(ctx, orgId, attribute, value);
  const coerced = coerce(await partyDef(ctx, orgId, entityType, { [attribute]: value }), { [attribute]: value }, { mode: "update" });
  if (!coerced.ok) return { ok: false, message: coerced.errors.map((e) => e.message).join("; ") };
  return { ok: true, value: (coerced.values[0]?.value ?? null) as FactValue };
}

/** Mirror a proposed fact the gate just stored into its deal's, account's or contact's stream. */
export async function mirrorGateProposal(ctx: MutationCtx, factId: string, ownership: readonly OwnershipOverride[], cliTokenId?: Id<"cliTokens">) {
  const fact = await convexLedgerStore(ctx).getFact(factId);
  if (!fact) return null;
  const entity = await ctx.db.get(fact.entityId as Id<"canonEntities">);
  if (!entity) return null;
  const objects = convexObjectStore(ctx, undefined, { cliTokenId });
  if (entity.projectionTable === "deals") {
    const target = await dealOfEntity(ctx, fact.entityId);
    if (!target) return null;
    return mirrorProposal(dealStores(ctx, objects), { dealId: target.deal._id, orgId: target.deal.orgId, def: await dealDef(ctx, target.deal.orgId), fact, ownership });
  }
  if (!isPartyEntity(entity)) return null;
  return mirrorPartyProposal(partyStores(ctx, undefined, objects), { orgId: entity.orgId, object: entity.entityType, fact, ownership }, () => identitySeed(ctx, entity._id));
}

/** Apply the gate's decisions to each decided record's stream; a deal's row is re-projected. */
export async function mirrorDecidedFacts(ctx: MutationCtx, decided: readonly StoredFact[], decider: Decider, at: number) {
  await mirrorDealDecisions(ctx, decided, decider, at);
  const byEntity = new Map<string, StoredFact[]>();
  for (const f of decided) byEntity.set(f.entityId, [...(byEntity.get(f.entityId) ?? []), f]);
  for (const [entityId, facts] of byEntity) {
    const entity = await ctx.db.get(entityId as Id<"canonEntities">);
    if (!entity || !isPartyEntity(entity)) continue;
    await mirrorPartyDecisions(partyStores(ctx), {
      orgId: entity.orgId, object: entity.entityType, streamId: entity._id, now: at, decided: facts, decider,
    }, () => identitySeed(ctx, entity._id));
  }
}

const PARTY_PHASES = ["crmAccounts", "crmContacts", "entities"] as const;
type PartyPhase = (typeof PARTY_PHASES)[number];
const partyPhase = v.union(...PARTY_PHASES.map((p) => v.literal(p)));
const partyTotals = v.object({ records: v.number(), applied: v.number(), unchanged: v.number(), converted: v.number(), skipped: v.number() });
type PartyTotals = typeof partyTotals.type;

/** Has the stream any entries? A record-service promotion or a pre-CP2a gate target may have identity and no stream. */
async function hasEntries(ctx: QueryCtx, entityId: Id<"canonEntities">) {
  return (await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", entityId)).first()) !== null;
}

/**
 * CP2a backfill: give every worked account and contact its stream. Phase
 * `crmAccounts` and `crmContacts` record each CRM mirror row as its provider's
 * snapshot (converting the record's facts first); phase `entities` converts
 * every other account or contact that has facts. An entity with identity and
 * no facts (a TAM row a research run only looked at) is not worked and is
 * not visited. Idempotent: an unchanged snapshot appends nothing and a stream with
 * entries is not converted again, so a run cut short resumes from its cursor.
 * A page whose records' histories do not fit one transaction's conversion
 * budget is rerun from the record after the last one visited. A record whose
 * history no transaction can convert is counted as skipped and logged once.
 * Reschedules itself.
 */
export const backfillAccountContactLedger = internalMutation({
  args: {
    phase: v.optional(partyPhase), cursor: v.optional(v.union(v.string(), v.null())), batchSize: v.optional(v.number()), totals: v.optional(partyTotals),
    /** Phase `entities`: the entity the previous page ended in, so an entity split across pages is visited once. */
    lastEntity: v.optional(v.string()),
    /** A rerun of the page at `cursor`: the id of the last document it visited. */
    after: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<PartyTotals & { phase: PartyPhase; done: boolean }> => {
    const phase = args.phase ?? "crmAccounts";
    const totals = { ...(args.totals ?? { records: 0, applied: 0, unchanged: 0, converted: 0, skipped: 0 }) };
    const batchSize = Math.max(1, Math.min(args.batchSize ?? 25, 100));
    // Both budgets: conversions, and the facts a long-lived record's appended fields re-resolve from (as a CRM sync's are).
    const hasBudget = () => conversionBudgetFor(ctx).remaining > 0 && partySyncHasBudget(ctx);
    const oversized = (entityId: string): BackfillOutcome => {
      console.warn(`backfillAccountContactLedger: ${entityId} has more than ${PARTY_ATTRIBUTES_MAX} fact attributes or ${PARTY_CONVERSION_FACTS_MAX} facts; it stays in facts`);
      return "oversized";
    };
    let page: { isDone: boolean; continueCursor: string };
    let out: Awaited<ReturnType<typeof backfillPage>>;
    let lastEntity = args.lastEntity;
    if (phase !== "entities") {
      const rows = await ctx.db.query(phase).paginate({ cursor: args.cursor ?? null, numItems: batchSize });
      page = rows;
      out = await backfillPage<Doc<"crmAccounts"> | Doc<"crmContacts">>(rows.page, {
        key: (doc) => doc._id, after: args.after, hasBudget,
        visit: async (doc) => {
          const saved = phase === "crmAccounts" ? await saveCrmAccount(ctx, doc as Doc<"crmAccounts">) : await saveCrmContact(ctx, doc as Doc<"crmContacts">);
          if (!saved) return "skipped";
          if (saved.result.status === "deferred") return saved.result.oversized ? oversized(saved.entityId) : "deferred";
          return saved.result.status === "applied" ? "applied" : "unchanged";
        },
      });
    } else {
      // Entities with facts are exactly those with canonFieldState rows, which the index keeps together per entity.
      const rows = await ctx.db.query("canonFieldState").withIndex("by_entityId_attribute").paginate({ cursor: args.cursor ?? null, numItems: batchSize * 4 });
      page = rows;
      out = await backfillPage(rows.page, {
        key: (row) => row._id, after: args.after, hasBudget,
        visit: async (row) => {
          if (row.entityId === lastEntity) return "ignored";
          const entity = await ctx.db.get(row.entityId);
          let outcome: BackfillOutcome;
          if (!entity || !isPartyEntity(entity) || entity.mergedInto) outcome = "ignored";
          else if (await hasEntries(ctx, entity._id)) outcome = "skipped";
          else {
            const init = await ensurePartyStream(partyStores(ctx), { orgId: entity.orgId, object: entity.entityType, streamId: entity._id, now: Date.now() }, () => identitySeed(ctx, entity._id));
            if (init.status === "deferred" && !init.oversized) return "deferred";
            outcome = init.status === "deferred" ? oversized(entity._id) : "converted";
          }
          lastEntity = row.entityId;
          return outcome;
        },
      });
    }
    for (const k of Object.keys(out.counted) as (keyof PartyTotals)[]) totals[k] += out.counted[k];
    const entityArg = lastEntity ? { lastEntity } : {};
    if (out.stopped) {
      await ctx.scheduler.runAfter(0, internal.canon.backfillAccountContactLedger, {
        phase, cursor: args.cursor ?? null, batchSize, totals, ...entityArg, ...(out.resumeAfter !== undefined ? { after: out.resumeAfter } : {}),
      });
      return { ...totals, phase, done: false };
    }
    const next = PARTY_PHASES[PARTY_PHASES.indexOf(phase) + 1];
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.canon.backfillAccountContactLedger, { phase, cursor: page.continueCursor, batchSize, totals, ...entityArg });
    else if (next) await ctx.scheduler.runAfter(0, internal.canon.backfillAccountContactLedger, { phase: next, cursor: null, batchSize, totals });
    else console.log(`backfillAccountContactLedger done ${JSON.stringify(totals)}`);
    return { ...totals, phase, done: page.isDone && !next };
  },
});

type PartyCheck = {
  records: number;
  matched: number;
  /** Worked records (a CRM row, or facts) whose stream has no hot row yet. */
  noStream: number;
  /** Per field: records where another source wins over the CRM row's value. */
  overridden: Record<string, number>;
  mismatched: Array<{ phase: PartyPhase; id: string; label: string; mismatches: PartyMismatch[] }>;
};
const emptyCheck = (): PartyCheck => ({ records: 0, matched: 0, noStream: 0, overridden: {}, mismatched: [] });

/**
 * CP2a proof, one page of one phase. For a CRM mirror row: its record's
 * projection equals its canonFieldState, and the row equals the latest values
 * its own source record asserted in the stream. For another worked account or
 * contact: projection equals canonFieldState.
 */
export const checkAccountContactLedger = internalQuery({
  args: { phase: partyPhase, cursor: v.optional(v.union(v.string(), v.null())), batchSize: v.optional(v.number()), lastEntity: v.optional(v.string()) },
  handler: async (ctx, args): Promise<PartyCheck & { continueCursor: string; isDone: boolean; lastEntity?: string }> => {
    const numItems = Math.max(1, Math.min(args.batchSize ?? 100, 200));
    const out = emptyCheck();
    const defs = new Map<string, ResolvedObjectDef>();
    const defFor = async (orgId: Id<"organizations">, object: PartyObject) => {
      const key = `${orgId}:${object}`;
      let def = defs.get(key);
      if (!def) defs.set(key, (def = resolveObjectDef(STANDARD_OBJECTS[object], (await readPartyDef(ctx, orgId, object)).ext)));
      return def;
    };
    const check = async (orgId: Id<"organizations">, object: PartyObject, entityId: Id<"canonEntities">, id: string, label: string, crm?: { sourceRef: string; values: PartyValues }) => {
      const hot = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", entityId)).unique();
      const states = await ctx.db.query("canonFieldState").withIndex("by_entityId_attribute", (q) => q.eq("entityId", entityId)).take(PARTY_ATTRIBUTES_MAX);
      if (!hot) {
        out.noStream++;
        return;
      }
      out.records++;
      const def = await defFor(orgId, object);
      const state = asState(hot);
      const result = compareParty(def, object, state, project(def, state), new Map(states.map((s) => [s.attribute, s])), crm);
      for (const a of result.overridden) out.overridden[a] = (out.overridden[a] ?? 0) + 1;
      if (result.mismatches.length) out.mismatched.push({ phase: args.phase, id, label, mismatches: result.mismatches });
      else out.matched++;
    };
    const crmEntity = async (orgId: Id<"organizations">, provider: string, crmId: string) =>
      (await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", provider).eq("externalId", crmId)).first())?.entityId ?? null;

    if (args.phase === "entities") {
      // Accounts and contacts with facts, other than CRM rows' (checked with their row above).
      const page = await ctx.db.query("canonFieldState").withIndex("by_entityId_attribute").paginate({ cursor: args.cursor ?? null, numItems: numItems * 4 });
      let lastEntity = args.lastEntity;
      for (const row of page.page) {
        if (row.entityId === lastEntity) continue;
        lastEntity = row.entityId;
        const e = await ctx.db.get(row.entityId);
        if (!e || !isPartyEntity(e) || e.mergedInto || e.projectionTable === "crmAccounts" || e.projectionTable === "crmContacts") continue;
        await check(e.orgId, e.entityType, e._id, e._id, e.label ?? "");
      }
      return { ...out, continueCursor: page.continueCursor, isDone: page.isDone, ...(lastEntity ? { lastEntity } : {}) };
    }
    if (args.phase === "crmAccounts") {
      const page = await ctx.db.query("crmAccounts").paginate({ cursor: args.cursor ?? null, numItems });
      for (const row of page.page) {
        const entityId = await crmEntity(row.orgId, ID.crmAccount(row.provider), row.crmId);
        if (!entityId) { out.noStream++; continue; }
        await check(row.orgId, "account", entityId, row._id, row.name, { sourceRef: `${row.provider}:account:${row.crmId}`, values: crmAccountValues(row) });
      }
      return { ...out, continueCursor: page.continueCursor, isDone: page.isDone };
    }
    const page = await ctx.db.query("crmContacts").paginate({ cursor: args.cursor ?? null, numItems });
    for (const row of page.page) {
      const entityId = await crmEntity(row.orgId, ID.crmContact(row.provider), row.crmId);
      if (!entityId) { out.noStream++; continue; }
      const values = crmContactValues(row);
      await check(row.orgId, "contact", entityId, row._id, String(values.fullName ?? row.email ?? ""), { sourceRef: `${row.provider}:contact:${row.crmId}`, values });
    }
    return { ...out, continueCursor: page.continueCursor, isDone: page.isDone };
  },
});

/** Run checkAccountContactLedger over every phase and add the pages up. */
export const checkAllAccountContactLedgers = internalAction({
  args: { batchSize: v.optional(v.number()) },
  handler: async (ctx, args): Promise<PartyCheck> => {
    const total = emptyCheck();
    for (const phase of PARTY_PHASES) {
      let cursor: string | null = null;
      let lastEntity: string | undefined;
      for (;;) {
        const page: PartyCheck & { continueCursor: string; isDone: boolean; lastEntity?: string } = await ctx.runQuery(internal.canon.checkAccountContactLedger, {
          phase, cursor, batchSize: args.batchSize, ...(lastEntity ? { lastEntity } : {}),
        });
        lastEntity = page.lastEntity;
        total.records += page.records;
        total.matched += page.matched;
        total.noStream += page.noStream;
        for (const [a, n] of Object.entries(page.overridden)) total.overridden[a] = (total.overridden[a] ?? 0) + n;
        total.mismatched.push(...page.mismatched.slice(0, Math.max(0, 50 - total.mismatched.length)));
        if (page.isDone) break;
        cursor = page.continueCursor;
      }
    }
    return total;
  },
});

/** The next organization after `cursor`, for a run over every workspace. */
/**
 * What one oversizedHistoryPage may spend before it hands back where to resume: documents read, index queries run and
 * bytes read, each well inside Convex's per-query limits (4,096 reads, which counts every db.get and db.query, and
 * 16 MiB of data read). One entity's check reads at most PARTY_ATTRIBUTES_MAX + 1 field states and
 * PARTY_CONVERSION_FACTS_MAX + 1 facts in at most PARTY_ATTRIBUTES_MAX + 4 gets and queries, and stops reading facts once
 * they pass OVERSIZED_ENTITY_BYTES_MAX: a record whose conversion would read that much is oversized whatever its counts.
 * A page starts a new entity only under OVERSIZED_BYTES_BUDGET, so it ends under that plus one entity's cap plus one
 * attribute's FACTS_PER_ATTRIBUTE facts (a few KB each).
 */
const OVERSIZED_READ_BUDGET = 8_000;
const OVERSIZED_QUERY_BUDGET = 3_000;
const OVERSIZED_BYTES_BUDGET = 4 * 1024 * 1024;
const OVERSIZED_ENTITY_BYTES_MAX = 8 * 1024 * 1024;

const utf8 = new TextEncoder();
/** Approximate stored size of a document in UTF-8 bytes, as Convex's data-read limit counts it. */
function docBytes(doc: unknown) {
  return doc ? utf8.encode(JSON.stringify(doc)).byteLength : 0;
}

/**
 * One page of records:countOversizedHistories (docs/object-contract.md Appendix D, "Records with oversized histories"):
 * every company or person with facts and no ledger entries yet, checked the way ensurePartyStream would convert it, so
 * an edit of it would be deferred (more than PARTY_ATTRIBUTES_MAX fact attributes, or more than
 * PARTY_CONVERSION_FACTS_MAX facts as conversion reads them). Reads only. Walks canonFieldState's
 * `by_entityId_attribute` index one entity at a time, by key: the next entity is the first state after `lastEntity`, so a
 * resume never depends on a document still being there. Stops at either budget, answering `lastEntity`, the last
 * entity it finished.
 */
export const oversizedHistoryPage = internalQuery({
  args: { lastEntity: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const oversized: Array<{ orgId: string; entityId: string; object: string; attributes: number; facts: number; bytes?: number }> = [];
    let unconverted = 0;
    let reads = 0;
    let queries = 0;
    let bytes = 0;
    let lastEntity = a.lastEntity;
    while (reads <= OVERSIZED_READ_BUDGET && queries <= OVERSIZED_QUERY_BUDGET && bytes <= OVERSIZED_BYTES_BUDGET) {
      const after = lastEntity;
      queries++;
      const next = await ctx.db.query("canonFieldState")
        .withIndex("by_entityId_attribute", (q) => (after === undefined ? q : q.gt("entityId", after as Id<"canonEntities">)))
        .first();
      if (!next) return { oversized, unconverted, isDone: true };
      lastEntity = next.entityId;
      // Convex counts a db.get toward the same per-query limit as a db.query, so it is budgeted as one.
      queries++;
      const entity = await ctx.db.get(next.entityId);
      reads += 2;
      bytes += docBytes(next) + docBytes(entity);
      if (!entity || !isPartyEntity(entity) || entity.mergedInto) continue;
      queries++;
      const entry = await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", entity._id)).first();
      reads++;
      bytes += docBytes(entry);
      if (entry) continue;
      unconverted++;
      queries++;
      const attributes = await ctx.db.query("canonFieldState").withIndex("by_entityId_attribute", (q) => q.eq("entityId", entity._id)).take(PARTY_ATTRIBUTES_MAX + 1);
      reads += attributes.length;
      let entityBytes = attributes.reduce((sum, state) => sum + docBytes(state), 0);
      let facts = 0;
      let tooLarge = entityBytes > OVERSIZED_ENTITY_BYTES_MAX;
      if (!tooLarge && attributes.length <= PARTY_ATTRIBUTES_MAX) {
        for (const { attribute } of attributes) {
          const room = Math.min(FACTS_PER_ATTRIBUTE, PARTY_CONVERSION_FACTS_MAX + 1 - facts);
          queries++;
          const found = await ctx.db.query("facts").withIndex("by_entity_attribute_observedAt", (q) => q.eq("entityId", entity._id).eq("attribute", attribute)).order("desc").take(room);
          facts += found.length;
          entityBytes += found.reduce((sum, fact) => sum + docBytes(fact), 0);
          if (entityBytes > OVERSIZED_ENTITY_BYTES_MAX) {
            tooLarge = true;
            break;
          }
          if (facts > PARTY_CONVERSION_FACTS_MAX) break;
        }
      }
      reads += facts;
      bytes += entityBytes;
      if (tooLarge || attributes.length > PARTY_ATTRIBUTES_MAX || facts > PARTY_CONVERSION_FACTS_MAX) {
        oversized.push({ orgId: entity.orgId, entityId: entity._id, object: entity.entityType, attributes: attributes.length, facts, ...(tooLarge ? { bytes: entityBytes } : {}) });
      }
    }
    return { oversized, unconverted, isDone: false, lastEntity: lastEntity! };
  },
});

export const nextOrganization = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, a): Promise<{ orgId: Id<"organizations"> | null; cursor: string; done: boolean }> => {
    const page = await ctx.db.query("organizations").paginate({ cursor: a.cursor, numItems: 1 });
    return { orgId: page.page[0]?._id ?? null, cursor: page.continueCursor, done: page.isDone };
  },
});

/** A worked contact's register row as the emailStatus backfill and check read it (lib/canon/partyLedger.ts RegisterEmailStatus). */
const registerEmailStatus = v.object({ recordId: v.string(), streamId: v.string(), emailStatus: v.union(v.string(), v.null()), at: v.number() });

/**
 * One transaction's share of a page: at most this many rows, and no more rows once it has read this many ledger
 * entries. A contact with no hot row folds up to WRITE_FOLD_CAP entries to read and again to write, so a few cold
 * contacts fill it; the first row always runs.
 */
const EMAIL_STATUS_ROWS = 50;
const EMAIL_STATUS_ENTRY_READS = 4_000;

/**
 * The stream `row` names, read for the emailStatus backfill and check, or why it is skipped: a row read just before its
 * record was merged names the loser, whose status is not the survivor's.
 */
async function emailStatusStream(ctx: QueryCtx, orgId: Id<"organizations">, row: RegisterEmailStatus): Promise<{ streamId: string } | { skip: "merged" | "noStream" }> {
  const streamId = await registerStream(ctx, orgId, "contact", row.streamId);
  return !streamId ? { skip: "noStream" } : streamId !== row.streamId ? { skip: "merged" } : { streamId };
}

/**
 * docs/object-contract.md W4 step 2: copy each row's emailStatus onto its contact's stream (lib/canon/partyLedger.ts
 * copyRegisterEmailStatus). Rows past this transaction's budget come back to resubmit.
 */
export const copyRegisterEmailStatuses = internalMutation({
  args: { orgId: v.id("organizations"), rows: v.array(registerEmailStatus) },
  handler: async (ctx, a) => {
    const reads = { entries: 0 };
    const s = partyStores(ctx, reads);
    const outcomes: Array<{ recordId: string; outcome: EmailStatusOutcome }> = [];
    const { unprocessed } = await syncPartyBatch(a.rows, {
      hasBudget: () => outcomes.length < EMAIL_STATUS_ROWS && reads.entries < EMAIL_STATUS_ENTRY_READS,
      visit: async (row) => {
        const stream = await emailStatusStream(ctx, a.orgId, row);
        outcomes.push({ recordId: row.recordId, outcome: "skip" in stream ? stream.skip : await copyRegisterEmailStatus(s, { orgId: a.orgId, row, now: Date.now() }) });
      },
    });
    return { outcomes, unprocessed };
  },
});

/** Whether each worked contact's emailStatus is about the address it shows (lib/canon/partyLedger.ts staleEmailStatus). It reads only. */
export const staleEmailStatuses = internalQuery({
  args: { orgId: v.id("organizations"), rows: v.array(registerEmailStatus) },
  handler: async (ctx, a) => {
    const def = resolveObjectDef(STANDARD_OBJECTS.contact, (await readPartyDef(ctx, a.orgId, "contact")).ext);
    const reads = { entries: 0 };
    const reader = readStore(ctx, new Map(), reads);
    const outcomes: RowOutcome[] = [];
    const { unprocessed } = await syncPartyBatch(a.rows, {
      hasBudget: () => outcomes.length < EMAIL_STATUS_ROWS && reads.entries < EMAIL_STATUS_ENTRY_READS,
      visit: async (row) => {
        const stream = await emailStatusStream(ctx, a.orgId, row);
        outcomes.push({ recordId: row.recordId, outcome: "skip" in stream ? stream.skip : await staleEmailStatus(reader, def, stream.streamId) });
      },
    });
    return { outcomes, unprocessed };
  },
});

/** Clear the ones staleEmailStatuses finds, each judged again in this transaction (lib/canon/partyLedger.ts clearStaleEmailStatus). */
export const clearStaleEmailStatuses = internalMutation({
  args: { orgId: v.id("organizations"), rows: v.array(registerEmailStatus) },
  handler: async (ctx, a) => {
    const reads = { entries: 0 };
    const s = partyStores(ctx, reads);
    const outcomes: RowOutcome[] = [];
    const { unprocessed } = await syncPartyBatch(a.rows, {
      hasBudget: () => outcomes.length < EMAIL_STATUS_ROWS && reads.entries < EMAIL_STATUS_ENTRY_READS,
      visit: async (row) => {
        const stream = await emailStatusStream(ctx, a.orgId, row);
        outcomes.push({ recordId: row.recordId, outcome: "skip" in stream ? stream.skip : await clearStaleEmailStatus(s, { orgId: a.orgId, streamId: stream.streamId, now: Date.now() }) });
      },
    });
    return { outcomes, unprocessed };
  },
});

/** Each worked contact's folded emailStatus against its register row's (docs/object-contract.md W4, the narrow step's gate). */
export const compareRegisterEmailStatuses = internalQuery({
  args: { orgId: v.id("organizations"), rows: v.array(registerEmailStatus) },
  handler: async (ctx, a) => {
    const def = resolveObjectDef(STANDARD_OBJECTS.contact, (await readPartyDef(ctx, a.orgId, "contact")).ext);
    const reads = { entries: 0 };
    const reader = readStore(ctx, new Map(), reads);
    const outcomes: Array<{ recordId: string; verdict: EmailStatusVerdict | "merged" | "noStream" | "tooLong"; register: string | null; ledger: string | null; source: string | null }> = [];
    const { unprocessed } = await syncPartyBatch(a.rows, {
      hasBudget: () => outcomes.length < EMAIL_STATUS_ROWS && reads.entries < EMAIL_STATUS_ENTRY_READS,
      visit: async (row) => {
        const seen = { recordId: row.recordId, register: row.emailStatus, ledger: null, source: null };
        const stream = await emailStatusStream(ctx, a.orgId, row);
        const state = "skip" in stream ? stream.skip : await streamState(reader, stream.streamId);
        if (typeof state === "string" || !state) {
          outcomes.push({ ...seen, verdict: state ?? "noStream" });
          return;
        }
        outcomes.push({ ...seen, ...emailStatusVerdict(def, state, row.emailStatus) });
      },
    });
    return { outcomes, unprocessed };
  },
});
