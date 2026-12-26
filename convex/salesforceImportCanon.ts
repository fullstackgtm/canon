/**
 * The Canon side of the Salesforce import (CP11): what the import writes
 * into Canon's own tables rather than the record service. Each function is
 * one Convex transaction over a small batch the import action sends
 * (engine/src/sync/salesforceImport, `CanonSink`), and each converges:
 * re-sending a batch writes nothing new.
 *
 * Opportunities become deals keyed by their Salesforce id, through the deal
 * save path, so the ledger records them from source `salesforce` (which
 * validation rules let through, as for every CRM write). Sales processes
 * become pipelines. Leads become people (docs/salesforce-leads.md). Contact roles become `deal_contact` edges, and account
 * parents `account_parent` edges (the sync sends parent changes here too).
 */
import { holdWakes } from "./lib/heldWakes";
import { providerModifiedAt } from "./lib/canon/ledger";
import { v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { partyStores, readDealDef, registerTypedCustomFields, saveDealValues, survivorOf } from "./canon";
import { NOT_WRITTEN } from "./lib/syncUnchanged";
import { edgeStore } from "./associations";
import { ACTIVITY_TARGETS_MAX, applyEdgeCommand, seedDealRoles } from "./lib/objects/associations";
import { save } from "./lib/objects/write";
import { loadDef, registerIdOf } from "./objects";
import { mergedAwayEntity } from "./lib/mergedAway";
import { normalizeSfId } from "../engine/src/sync/salesforceImport/mapping.ts";
import { DEAL_ROLES, RegistryError, resolveObjectDef, STANDARD_OBJECTS, type OrgObjectExtension, type PicklistOption } from "./lib/objects/registry";
import { addField, updateField } from "./lib/objects/fieldBuilder";
import { crmEmail, logCrmEmails } from "./lib/crmEmails";
import { fromStored, toStored } from "./lib/objects/validators";
import { foldAll, project, type LedgerEntry } from "./lib/objects/fold";
import { FORECAST_CATEGORIES, planImportedPipelines, stageOf, type Pipeline } from "./lib/pipelines";
import { orgPipelines } from "./pipelines";
import { arrived, ownSalesforceEntry } from "./lib/crmEntryQueue";
import { crmConnection } from "./lib/crmHistory";
import type { DealValues } from "./lib/canon/dealLedger";
import { ID, normalizeEmail } from "./lib/canon/identity";
import { findRecordStream, promoteRecord, streamState, writeParty, type PartyStores, type RecordContactSnapshot } from "./lib/canon/partyLedger";
import { mergeableFields } from "./lib/canon/partyMerge";
import { isPersonFact, winningFact } from "./lib/canon/personHold";
import { checkUnique } from "./lib/objects/write";
import { couldBeSame, leadFill, leadRef, LEAD_CUSTOM } from "./lib/salesforceLeads";

/** Imported activities' external ids: one Salesforce id space for tasks, events, notes and documents. */
const ACTIVITY_PROVIDER = "salesforce:activity";

const forecastCategory = v.union(...FORECAST_CATEGORIES.map((c) => v.literal(c)));
const role = v.union(...DEAL_ROLES.map((r) => v.literal(r)));

const customValue = v.union(v.string(), v.number(), v.boolean(), v.array(v.string()), v.null());

export const dealImport = v.object({
  sfId: v.string(),
  name: v.string(),
  amount: v.optional(v.number()),
  currency: v.string(),
  closeDate: v.string(),
  stage: v.string(),
  stageName: v.optional(v.string()),
  forecastCategory,
  probability: v.number(),
  isClosed: v.boolean(),
  isWon: v.boolean(),
  dealType: v.union(v.literal("new_business"), v.literal("expansion"), v.literal("renewal"), v.literal("one_time")),
  revenueType: v.union(v.literal("one_time"), v.literal("recurring")),
  ownerSfId: v.optional(v.string()),
  memberId: v.optional(v.string()),
  accountSfId: v.optional(v.string()),
  createdAt: v.optional(v.number()),
  modifiedAt: v.optional(v.number()),
  nextStep: v.optional(v.string()),
  custom: v.optional(v.record(v.string(), customValue)),
  history: v.optional(v.array(v.object({ at: v.number(), values: v.record(v.string(), customValue) }))),
});

export const dealRoles = v.object({
  opportunitySfId: v.string(),
  roles: v.array(v.object({ roleSfId: v.string(), contactSfId: v.string(), role, createdAt: v.optional(v.number()) })),
});

export const processValidator = v.object({
  name: v.string(),
  recordTypeIds: v.array(v.string()),
  stages: v.array(v.object({ name: v.string(), probability: v.number(), forecastCategory })),
});

// Preserve the original mapping for undo. Resolve it only when a deal, edge or activity needs the current id.
function mergedParty(ctx: MutationCtx, row: Doc<"sfImportIds">) {
  if (!["Account", "Contact", "Lead"].includes(row.object)) return null;
  return mergedAwayEntity(ctx, row.orgId, row.object === "Account" ? "account" : "contact", row.canonId);
}

/**
 * The register ids of the accounts and people a batch names, by Salesforce id (salesforceImport.ts canonSinkFor). The
 * sync brings those in without remembering them here, and a mutation cannot ask the record service.
 */
const known = v.optional(v.record(v.string(), v.string()));
type Known = Readonly<Record<string, string>> | undefined;

/** The stream of the deal the sync or an import made of an opportunity. */
async function dealStreamOf(ctx: QueryCtx, orgId: Id<"organizations">, sfId: string): Promise<string | null> {
  const deal = await ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => q.eq("orgId", orgId).eq("crmId", sfId)).first();
  const stream = deal && await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId).eq("projectionId", deal._id)).first();
  return stream?._id ?? null;
}

/** A record the sync brings, so one that is not in Canon yet can still come. A lead is read before what is about it, and a case comes only from Import. */
const syncBrings = (sfId: string) => /^00[136]/.test(sfId);

async function canonIdOf(ctx: MutationCtx, orgId: Id<"organizations">, sfId: string, known?: Known): Promise<string | null> {
  const row = await ctx.db.query("sfImportIds").withIndex("by_orgId_and_sfId", (q) => q.eq("orgId", orgId).eq("sfId", sfId)).first();
  // The deal that carries the opportunity's id now, whatever was joined or taken apart since it was remembered (dealTwins.ts).
  const carries = sfId.startsWith("006") ? await dealStreamOf(ctx, orgId, sfId) : null;
  if (carries) return carries;
  if (!row) return known?.[sfId] ?? null;
  const deal = row.object === "Opportunity" ? ctx.db.normalizeId("canonEntities", row.canonId) : null;
  if (deal) return survivorOf(ctx, deal);
  let party = await mergedParty(ctx, row);
  if (!party) return row.canonId;
  const seen = new Set<string>();
  while (party.mergedInto) {
    if (seen.has(party._id)) return null;
    seen.add(party._id);
    party = await ctx.db.get(party.mergedInto);
    if (party?.orgId !== orgId) return null;
  }
  return registerIdOf(ctx, party, row.object === "Account" ? "account" : "contact");
}

async function rememberId(ctx: MutationCtx, orgId: Id<"organizations">, object: string, sfId: string, canonId: string) {
  const row = await ctx.db.query("sfImportIds").withIndex("by_orgId_and_sfId", (q) => q.eq("orgId", orgId).eq("sfId", sfId)).first();
  if (!row) await ctx.db.insert("sfImportIds", { orgId, sfId, object, canonId });
  else if (row.canonId !== canonId || row.object !== object) {
    if (await mergedParty(ctx, row)) return;
    await ctx.db.patch(row._id, { object, canonId });
  }
}

export const membersByEmail = internalQuery({
  args: { orgId: v.id("organizations"), emails: v.array(v.string()) },
  handler: async (ctx, args) => {
    const out: Array<{ email: string; memberId: string }> = [];
    for (const email of args.emails) {
      const user = await ctx.db.query("users").withIndex("by_orgId_email", (q) => q.eq("orgId", args.orgId).eq("email", email)).first();
      if (user) out.push({ email, memberId: user._id });
    }
    return out;
  },
});

export const rememberIds = internalMutation({
  args: { orgId: v.id("organizations"), object: v.string(), pairs: v.array(v.object({ sfId: v.string(), canonId: v.string() })) },
  handler: async (ctx, args) => {
    for (const p of args.pairs) await rememberId(ctx, args.orgId, args.object, p.sfId, p.canonId);
    return null;
  },
});

const CUSTOM_TYPES = ["text", "number", "currency", "date", "datetime", "checkbox", "picklist", "multipicklist", "emails", "phones", "links"] as const;
const optionsOf = (f: { type: string } & object): PicklistOption[] => ("options" in f && Array.isArray(f.options) ? (f.options as PicklistOption[]) : []);

const customFieldSpec = v.object({
  sfName: v.string(), label: v.string(),
  type: v.union(...CUSTOM_TYPES.map((t) => v.literal(t))),
  options: v.optional(v.array(v.string())),
  multiline: v.optional(v.literal(true)),
});

/**
 * Each Salesforce custom field as a custom field of the Canon object (CP7a's
 * builder rules), matched to an existing field by label, so a re-import adds
 * nothing. A matched picklist gains the Salesforce values it lacks. Returns
 * where each lands and its picklist values' Canon option values.
 */
export const prepareCustomFields = internalMutation({
  args: { orgId: v.id("organizations"), object: v.literal("deal"), specs: v.array(customFieldSpec) },
  handler: async (ctx, args) => {
    const row = await ctx.db.query("objectDefs").withIndex("by_orgId_apiName", (q) => q.eq("orgId", args.orgId).eq("apiName", args.object)).unique();
    let ext: OrgObjectExtension | undefined = row ? fromStored<OrgObjectExtension>(row) : undefined;
    const before = JSON.stringify(ext ?? null);
    const placements = [];
    for (const spec of args.specs) {
      let field = (ext?.customFields ?? []).find((f) => f.archivedAt === undefined && f.label.toLowerCase() === spec.label.toLowerCase());
      try {
        if (!field) {
          const added = addField(args.object, ext, { label: spec.label, type: spec.type, ...(spec.options ? { options: spec.options.map((label) => ({ label })) } : {}), ...(spec.multiline ? { multiline: true } : {}) });
          ext = added.ext;
          field = added.field;
        } else if (spec.options) {
          const current = optionsOf(field);
          const missing = spec.options.filter((label) => !current.some((o) => o.label === label));
          if (missing.length) {
            const fieldId = field.fieldId;
            ext = updateField(args.object, ext, fieldId, { options: [...current.map((o) => ({ value: o.value, label: o.label })), ...missing.map((label) => ({ label }))] });
            field = ext.customFields.find((f) => f.fieldId === fieldId)!;
          }
        }
      } catch (e) {
        // A label that clashes with a standard field, or past the field limit: the values stay in Salesforce, and the field is left out.
        if (e instanceof RegistryError) continue;
        throw e;
      }
      // A field an earlier import made keeps its type (a datetime imported as text before Canon had date-and-time fields).
      const type = (CUSTOM_TYPES as readonly string[]).includes(field.type) ? field.type as (typeof CUSTOM_TYPES)[number] : spec.type;
      placements.push({ sfName: spec.sfName, apiName: field.apiName, type, options: optionsOf(field).map((o) => ({ label: o.label, value: o.value })) });
    }
    if (ext && JSON.stringify(ext) !== before) {
      const doc = {
        registryVersion: ext.registryVersion, customFields: toStored(ext.customFields), updatedAt: Date.now(),
        ...(ext.picklistOptions ? { picklistOptions: toStored(ext.picklistOptions) } : {}),
      };
      if (row) await ctx.db.patch(row._id, doc);
      else await ctx.db.insert("objectDefs", { orgId: args.orgId, apiName: args.object, ...doc });
    }
    return placements;
  },
});

/** Store a pipeline per sales process (planImportedPipelines) and say where each stage lands. */
export const preparePipelines = internalMutation({
  args: { orgId: v.id("organizations"), processes: v.array(processValidator) },
  handler: async (ctx, args) => {
    const { row, ext } = await readDealDef(ctx, args.orgId);
    const field = resolveObjectDef(STANDARD_OBJECTS.deal, ext).byApiName.get("stage");
    const options = field && "options" in field ? field.options : [];
    const rows = await ctx.db.query("dealPipelines").withIndex("by_orgId", (q) => q.eq("orgId", args.orgId)).take(100);
    const stored = rows.map((r) => ({ id: r._id as string, name: r.name, stages: r.stages, createdAt: r.createdAt }));
    const plan = planImportedPipelines(options, stored, args.processes);
    if (plan.options.some((option, i) => option !== options[i])) {
      const picklistOptions = toStored({ ...ext?.picklistOptions, stage: plan.options });
      if (row) await ctx.db.patch(row._id, { picklistOptions, updatedAt: Date.now() });
      else await ctx.db.insert("objectDefs", { orgId: args.orgId, apiName: "deal", registryVersion: 0, customFields: [], picklistOptions, updatedAt: Date.now() });
    }
    let createdAt = Date.now();
    for (const w of plan.writes) {
      if (w.kind === "insert") await ctx.db.insert("dealPipelines", { orgId: args.orgId, name: w.name, stages: w.stages, createdAt: createdAt++ });
      else await ctx.db.patch(w.id as Id<"dealPipelines">, { stages: w.stages });
    }
    return plan.placements;
  },
});

/**
 * Opportunities as deals, by Salesforce id: a new one is inserted with its
 * Salesforce creation time, an existing one (an earlier import or sync) is
 * updated. The owner is the member the owner's email matched; an unmapped
 * owner leaves the deal's rep as it was and keeps the Salesforce owner id.
 */
export const upsertDeals = internalMutation({
  args: { hold: v.optional(v.boolean()), orgId: v.id("organizations"), instanceUrl: v.string(), deals: v.array(dealImport) },
  handler: async (ctx, args) => {
    if (args.hold) holdWakes(ctx);
    const now = Date.now();
    const connectedAt = (await crmConnection(ctx, args.orgId, "salesforce"))?.connectedAt ?? 0;
    const out = { created: 0, updated: 0, rejected: [] as Array<{ index: number; reason: string }> };
    for (const [index, d] of args.deals.entries()) {
      const memberId = d.memberId ? ctx.db.normalizeId("users", d.memberId) : null;
      const member = memberId ? await ctx.db.get(memberId) : null;
      const rep = member && member.orgId === args.orgId ? member._id : undefined;
      const companyId = d.accountSfId ? await canonIdOf(ctx, args.orgId, d.accountSfId) : null;
      const values: DealValues = {
        name: d.name, amount: d.amount ?? null, currency: d.currency, closeDate: d.closeDate, stage: d.stage, forecastCategory: d.forecastCategory,
        probability: d.probability, isClosed: d.isClosed, isWon: d.isWon, dealType: d.dealType, crmOwnerId: d.ownerSfId ?? null,
        // A cleared AccountId or NextStep clears Canon's; an account that did not import leaves the company as it was.
        ...(d.accountSfId === undefined ? { companyId: null } : companyId ? { companyId } : {}), nextStep: d.nextStep ?? null,
        // The owner and company reach the row through the ledger, which leaves a person's as they are (lib/canon/personHold.ts).
        ...(rep ? { ownerId: rep } : {}),
        ...d.custom,
      } as DealValues;
      const columns = {
        revenueType: d.revenueType, crmProvider: "salesforce", crmUrl: `${args.instanceUrl.replace(/\/$/, "")}/lightning/r/Opportunity/${d.sfId}/view`,
        closedAt: d.isClosed && Number.isFinite(Date.parse(d.closeDate)) ? Date.parse(d.closeDate) : undefined, lastSyncAt: now,
        ...(d.createdAt ? { createdAt: d.createdAt } : {}),
      };
      const source = { kind: "salesforce" as const, crmId: d.sfId, ...(d.modifiedAt ? { rawData: { SystemModstamp: d.modifiedAt } } : {}) };
      const existing = await ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", d.sfId)).first();
      let deal: Doc<"deals"> | null;
      // The row keeps the newest record read of it (salesforce.ts upsertDeal), with what a write to Salesforce compares (lib/crmDeals.ts saidIn).
      const old = existing !== null && existing.lastSyncAt !== NOT_WRITTEN && (existing.lastSyncAt ?? 0) >= connectedAt && (d.modifiedAt ?? -Infinity) < (providerModifiedAt(existing.rawData) ?? -Infinity);
      const raw = {
        ...(d.createdAt ? { CreatedDate: d.createdAt } : {}),
        ...(old || !d.stageName ? {} : { StageName: d.stageName, Amount: d.amount === undefined ? null : d.amount / 100, CloseDate: d.closeDate, ...(d.modifiedAt ? { SystemModstamp: d.modifiedAt } : {}) }),
      };
      const { closedAt, ...rest } = columns;
      // An existing deal's columns ride along with its values' write (lib/canon/dealLedger.ts writeDeal `columns`), so a
      // closed date follows the closed state a person may hold. A deal a sync prepared and never wrote is archived until
      // written (lib/syncUnchanged.ts NOT_WRITTEN): this write makes it live.
      const prepared = existing && existing.lastSyncAt === NOT_WRITTEN && existing.archivedAt !== undefined;
      if (existing) {
        deal = existing;
      } else {
        const dealId = await ctx.db.insert("deals", {
          orgId: args.orgId, crmId: d.sfId, name: d.name, amount: d.amount, currency: d.currency, closeDate: d.closeDate, dealType: d.dealType,
          stage: d.stage, forecastCategory: d.forecastCategory, probability: d.probability, isClosed: d.isClosed, isWon: d.isWon,
          crmOwnerId: d.ownerSfId, ...columns, rawData: raw, createdAt: d.createdAt ?? now, updatedAt: now,
        });
        deal = await ctx.db.get(dealId);
      }
      if (!deal) continue;
      // A new deal's history goes in first, so its record history reads in order; on an existing deal a re-import's points are already seen and change nothing.
      const history = async (first: boolean) => {
        for (const [k, point] of (d.history ?? []).entries()) {
          // Keep history points mirrored inline so one deal never queues past PARTY_MIRROR_FLUSH (50); wakes stay held.
          await saveDealValues(ctx, deal, { kind: "salesforce", crmId: d.sfId, history: true, rawData: { SystemModstamp: point.at } }, point.values as DealValues, {
            now: point.at, ...(first && k === 0 ? { creates: true as const } : {}),
          });
        }
      };
      if (!existing) await history(true);
      const saved = await saveDealValues(ctx, deal, source, values, {
        now, deferMirror: args.hold || undefined, ...(existing || d.history?.length ? {} : { creates: true as const }), ...(existing ? { columns: { ...rest, ...(old ? {} : { closedAt }), ...(Object.keys(raw).length ? { rawData: { ...existing.rawData, ...raw } } : {}), ...(prepared ? { archivedAt: undefined } : {}) } } : {}),
      });
      if (existing) await history(false);
      if (saved.result.status === "invalid") {
        out.rejected.push({ index, reason: saved.result.errors.map((e) => e.message).join("; ").slice(0, 300) });
        continue;
      }
      await rememberId(ctx, args.orgId, "Opportunity", d.sfId, saved.entityId);
      if (existing) out.updated++;
      else out.created++;
    }
    return out;
  },
});

/**
 * What Canon holds for these opportunities, for the spot check
 * (scripts/sf-spot-check.ts): each deal as the Deals page shows it, its
 * stage's label and pipeline, its owner's email, and its people's roles.
 */
export const dealsForSpotCheck = internalQuery({
  args: { orgId: v.id("organizations"), sfIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const pipelines = await orgPipelines(ctx, args.orgId);
    const out = [];
    for (const sfId of args.sfIds.slice(0, 100)) {
      const deal = await ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", sfId)).first();
      if (!deal) { out.push({ sfId, found: false as const }); continue; }
      const owner = deal.primaryRepId ? await ctx.db.get(deal.primaryRepId) : null;
      const placed = deal.stage ? stageOf(pipelines, deal.stage) : null;
      const stream = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", args.orgId).eq("projectionId", deal._id)).first();
      const edges = stream
        ? await ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", args.orgId).eq("association", "deal_contact").eq("fromId", stream._id)).take(200)
        : [];
      out.push({
        sfId, found: true as const,
        deal: {
          name: deal.name, amount: deal.amount ?? null, currency: deal.currency, closeDate: deal.closeDate, stageLabel: placed?.stage.label ?? deal.stage ?? null,
          pipeline: placed?.pipeline.name ?? null, probability: deal.probability ?? null, forecastCategory: deal.forecastCategory ?? null, isClosed: deal.isClosed,
          isWon: deal.isWon, ownerEmail: owner?.email ?? null, crmOwnerId: deal.crmOwnerId ?? null, companyId: deal.companyId ?? null, createdAt: deal.createdAt,
          streamCreatedAt: stream ? (await ctx.db.query("recordRows").withIndex("by_orgId_streamId", q => q.eq("orgId", args.orgId).eq("streamId", stream._id)).unique())?.createdAt ?? null : null,
        },
        roles: edges.filter((e) => e.active).map((e) => ({ contactId: e.toId, label: e.label ?? null })),
        ...(stream ? await dealLedgerView(ctx, args.orgId, stream._id, sfId, pipelines) : { custom: {}, stageHistory: [] }),
      });
    }
    return out;
  },
});

const leadImport = v.object({
  sfId: v.string(), fullName: v.string(), title: v.optional(v.string()), email: v.optional(v.string()), phone: v.optional(v.string()), mobile: v.optional(v.string()),
  company: v.optional(v.string()), domain: v.optional(v.string()), status: v.optional(v.string()), source: v.optional(v.string()),
  ownerSfId: v.optional(v.string()), memberId: v.optional(v.string()),
  createdAt: v.optional(v.number()), activeAt: v.optional(v.number()), modifiedAt: v.optional(v.number()), unread: v.optional(v.array(v.string())),
  converted: v.optional(v.object({ contactSfId: v.optional(v.string()), opportunity: v.boolean() })),
});

/** A register row as the action read it: its stream, or the row a stream starts from. */
const registerRow = v.object({
  recordId: v.string(), stream: v.optional(v.string()),
  snapshot: v.optional(v.object({
    id: v.string(), fullName: v.string(), updatedAt: v.number(), email: v.optional(v.string()), title: v.optional(v.string()),
    linkedinUrl: v.optional(v.string()), emailStatus: v.optional(v.string()),
  })),
  /** What the row says that no stream may know yet: a file or a TAM list can have put it there. */
  holds: v.object({ at: v.number(), phone: v.optional(v.string()), ownerId: v.optional(v.string()), lifecycleStage: v.optional(v.string()), leadStatus: v.optional(v.string()) }),
});

/** The person a Salesforce id names on the ledger, and the register row an import remembered for it. */
async function personOf(ctx: QueryCtx, orgId: Id<"organizations">, provider: string, externalId: string) {
  const named = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", provider).eq("externalId", externalId)).first();
  return named ? survivorOf(ctx, named.entityId) : null;
}
const rememberedRow = async (ctx: QueryCtx, orgId: Id<"organizations">, sfId: string) =>
  (await ctx.db.query("sfImportIds").withIndex("by_orgId_and_sfId", (q) => q.eq("orgId", orgId).eq("sfId", sfId)).first())?.canonId ?? null;

/**
 * What the register must be read for before upsertLeads can place these leads: the rows an import made, the emails no
 * stream holds, and the streams a lead is put on for the first time (`stream`, by its email, and `contactStream`).
 */
export const leadsToPlace = internalQuery({
  args: { orgId: v.id("organizations"), leads: v.array(v.object({ sfId: v.string(), email: v.optional(v.string()), contactSfId: v.optional(v.string()), converted: v.boolean() })) },
  handler: async (ctx, { orgId, leads }) => Promise.all(leads.map(async (l) => {
    const placed = await personOf(ctx, orgId, ID.salesforceLead, l.sfId);
    const row = placed ? null : await rememberedRow(ctx, orgId, l.sfId);
    const address = !placed && !row && !l.converted && l.email ? normalizeEmail(l.email) : null;
    const stream = address ? await personOf(ctx, orgId, ID.email, address) : null;
    const contact = l.contactSfId ? await personOf(ctx, orgId, ID.crmContact("salesforce"), l.contactSfId) : null;
    const contactRow = l.contactSfId && !contact ? await rememberedRow(ctx, orgId, l.contactSfId) : null;
    return { sfId: l.sfId, row, email: stream ? null : address, contactRow, stream, contactStream: contact === placed ? null : contact };
  })),
});

/** The stream of a register row, started from the row where nobody has worked it. Null for a history too large to move here. */
async function streamOfRow(ctx: MutationCtx, s: PartyStores, orgId: Id<"organizations">, row: typeof registerRow.type, now: number): Promise<Id<"canonEntities"> | null> {
  const stream = (row.stream ? ctx.db.normalizeId("canonEntities", row.stream) : null) ?? await findRecordStream(s, orgId, "contact", row.recordId) as Id<"canonEntities"> | null;
  if (stream) return survivorOf(ctx, stream);
  const { entityId, init } = await promoteRecord(s, { orgId, object: "contact", recordId: row.recordId, now, ...(row.snapshot ? { snapshot: row.snapshot as RecordContactSnapshot } : {}) });
  return init.status === "deferred" ? null : entityId as Id<"canonEntities">;
}

/**
 * Put what a person's register row says on their stream, where the stream says nothing: a lead only fills in, and can
 * only tell from the ledger what is empty.
 */
async function settleRow(s: PartyStores, orgId: Id<"organizations">, def: Awaited<ReturnType<typeof registerTypedCustomFields>>, stream: Id<"canonEntities">, row: typeof registerRow.type, now: number) {
  const state = await streamState(s.objects, stream);
  if (!state || state === "tooLong" || state.lifecycle.status !== "active") return;
  const { at, ...holds } = row.holds;
  const values = Object.fromEntries(Object.entries(holds).filter(([f, value]) => value && !winningFact(state.fields[def.byApiName.get(f)?.fieldId ?? f]?.candidates ?? [])));
  if (!Object.keys(values).length) return;
  await writeParty(s, { orgId, object: "contact", streamId: stream, now, values, partial: true, seed: async () => null, source: { kind: "import", ref: `register:contact:${row.recordId}`, actorId: "record-service", validFrom: at } });
}

/**
 * Leads as people (docs/salesforce-leads.md). Each row is its lead, the register row it may be (`row`, by an earlier
 * import or, with `byEmail`, its email) and its contact's (`contact`). A converted lead that is another person than its
 * contact comes back in `join`: the action merges the two and sends the row again. `apart`: someone said they are two.
 */
export const upsertLeads = internalMutation({
  args: {
    hold: v.optional(v.boolean()), orgId: v.id("organizations"), openSince: v.optional(v.number()), since: v.optional(v.number()),
    rows: v.array(v.object({ lead: leadImport, row: v.optional(registerRow), byEmail: v.optional(v.boolean()), contact: v.optional(registerRow), apart: v.optional(v.boolean()) })),
  },
  handler: async (ctx, { orgId, rows, ...args }) => {
    if (args.hold) holdWakes(ctx);
    const s = partyStores(ctx);
    const def = await registerTypedCustomFields(ctx, orgId, "contact",
      Object.fromEntries(Object.values(LEAD_CUSTOM).map((f) => [f.field, ""])), Object.fromEntries(Object.values(LEAD_CUSTOM).map((f) => [f.field, f.label])));
    const emailField = def.byApiName.get("email")!.fieldId;
    const out = {
      created: 0, updated: 0, converted: 0, passed: 0,
      /** Leads Canon had not seen that existed before this read of changes: what was logged on them comes with the next read of everything. */
      missed: 0,
      rejected: [] as Array<{ index: number; reason: string }>,
      join: [] as Array<{ index: number; lead: string; contact: string; picks: string[] }>,
      /** The people these leads are, by index. */
      people: [] as Array<{ index: number; stream: Id<"canonEntities"> }>,
    };
    for (const [index, { lead: sent, ...at }] of rows.entries()) {
      const now = Date.now();
      const reject = (reason: string) => void out.rejected.push({ index, reason: reason.slice(0, 300) });
      const memberId = sent.memberId ? ctx.db.normalizeId("users", sent.memberId) : null;
      const lead = { ...sent, memberId: memberId && (await ctx.db.get(memberId))?.orgId === orgId ? memberId as string : undefined };
      const link = (stream: string, provider: string, id: string) => s.objects.addExternalId(orgId, stream, provider, id);
      const named = await personOf(ctx, orgId, ID.salesforceLead, lead.sfId);
      const legacy = (await rememberedRow(ctx, orgId, lead.sfId)) !== null;
      let person = named ?? (at.row && !at.byEmail ? await streamOfRow(ctx, s, orgId, at.row, now) : null);
      if (!person && at.row && !at.byEmail) { reject(`${lead.fullName} has too much history in Canon to update`); continue; }
      let isNew = false;

      if (lead.converted) {
        const { contactSfId } = lead.converted;
        const contact = contactSfId ? await personOf(ctx, orgId, ID.crmContact("salesforce"), contactSfId) ?? (at.contact ? await streamOfRow(ctx, s, orgId, at.contact, now) : null) : null;
        if (at.contact && !contact) { out.missed++; reject(`${lead.fullName} was converted, and their contact has too much history in Canon to join now`); continue; }
        if (!person && !contact) { reject(`${lead.fullName} was converted in Salesforce, and their contact is not in Canon`); continue; }
        if (contact && at.contact && person !== contact) await settleRow(s, orgId, def, contact, at.contact, now);
        if (person && contact && person !== contact && !at.apart) {
          const [mine, theirs] = await Promise.all([person, contact].map((id) => streamState(s.objects, id)));
          if (mine === "tooLong" || theirs === "tooLong" || !mine || !theirs) { reject(`${lead.fullName} has too much history in Canon to join with their contact`); continue; }
          out.join.push({
            index, lead: person, contact,
            picks: mergeableFields(def).filter((f) => {
              const [a, b] = [mine, theirs].map((state) => winningFact(state.fields[f.fieldId]?.candidates ?? []));
              if (!a || (a.value === null && !isPersonFact(a))) return false;
              // What someone typed or cleared on the lead, or looked up for it, goes with them where the contact has nothing better.
              return isPersonFact(a) ? !(b && isPersonFact(b)) : a.sourceKind === "enrichment" && !b;
            }).map((f) => f.apiName),
          });
          continue;
        }
        person ??= contact!;
        // The contact the sync has not brought yet lands on the person the lead is.
        const crm = ID.crmContact("salesforce");
        if (contactSfId && !contact && !(await s.objects.externalIdsOf(person, 50)).some((x) => x.provider === crm)) await link(person, crm, contactSfId);
      } else if (!person) {
        if (args.openSince !== undefined && Math.max(lead.createdAt ?? 0, lead.activeAt ?? 0) < args.openSince) { out.passed++; continue; }
        const byEmail = lead.email ? await personOf(ctx, orgId, ID.email, normalizeEmail(lead.email)) ?? (at.row ? await streamOfRow(ctx, s, orgId, at.row, now) : null) : null;
        if (at.row && !byEmail) { out.missed++; reject(`${lead.email} is someone in Canon with too much history to update now, so ${lead.fullName} was left out`); continue; }
        if (byEmail) {
          const state = await streamState(s.objects, byEmail);
          const name = state && state !== "tooLong" ? winningFact(state.fields.fullName?.candidates ?? [])?.value : (await ctx.db.get(byEmail))?.label;
          if (typeof name === "string" && !couldBeSame(name, lead.fullName)) { reject(`${lead.email} is ${name}'s address in Canon, so ${lead.fullName} was left out`); continue; }
        }
        isNew = byEmail === null;
        // Filed as a CRM's person: no register row yet, and none of its own in the mirror.
        person = byEmail ?? await s.facts.createEntity({ orgId, entityType: "contact", projectionTable: "crmContacts", projectionId: leadRef(lead.sfId), label: lead.fullName }) as Id<"canonEntities">;
        if (args.since !== undefined && (lead.createdAt ?? 0) < args.since) out.missed++;
      }

      if (!named && !isNew && at.row) await settleRow(s, orgId, def, person, at.row, now);
      const state = await streamState(s.objects, person);
      if (state === "tooLong") { reject(`${lead.fullName} has too much history in Canon to update`); continue; }
      if (state && state.lifecycle.status !== "active") { reject(`${lead.fullName} was archived in Canon`); continue; }
      if (!named) await link(person, ID.salesforceLead, lead.sfId);
      const crmContact = (await s.objects.externalIdsOf(person, 50)).some((x) => x.provider === ID.crmContact("salesforce") || x.provider === ID.crmContact("hubspot"));
      const { values, undated } = leadFill(def, state, lead, { legacy, crmContact });
      // An address another person holds is theirs, and would refuse everything else the lead says.
      if (typeof values.email === "string" && (await checkUnique(s.objects, { orgId, def }, [{ fieldId: emailField, value: values.email }], person)).length) delete values.email;
      if (Object.keys(values).length) {
        const saved = await writeParty(s, {
          orgId, object: "contact", streamId: person, now, values, partial: true, seed: async () => null, ...(args.hold ? { deferMirror: true as const } : {}),
          source: { kind: "import", ref: leadRef(lead.sfId), actorId: "salesforce", ...(lead.modifiedAt !== undefined ? { validFrom: lead.modifiedAt } : {}) },
          // A CRM's later blank hides what the lead said before, so it is said again.
          ...(undated.length ? { validFromOf: Object.fromEntries(undated.map((f) => [f, now])), reassert: true as const } : {}),
        });
        if (saved.result.status === "invalid") {
          reject(`${lead.fullName}: ${saved.result.errors.map((e) => e.message).join("; ")}`);
          continue;
        }
      }
      if (lead.converted) out.converted++;
      else if (isNew) out.created++;
      else out.updated++;
      out.people.push({ index, stream: person });
    }
    return out;
  },
});

/** The register rows the projector made of these people, so a write or a role's sight of one that names the row finds the person. */
export const rowsOfLeads = internalMutation({
  args: { orgId: v.id("organizations"), rows: v.array(v.object({ stream: v.id("canonEntities"), recordId: v.string() })) },
  handler: async (ctx, { orgId, rows }): Promise<null> => {
    for (const { stream, recordId } of rows) if (!(await personOf(ctx, orgId, ID.recordContact, recordId))) await ctx.db.insert("canonExternalIds", { orgId, entityId: stream, provider: ID.recordContact, externalId: recordId });
    return null;
  },
});

export const activityImport = v.object({
  sfId: v.string(),
  object: v.union(v.literal("task"), v.literal("call"), v.literal("meeting"), v.literal("note")),
  values: v.record(v.string(), v.union(v.string(), v.number(), v.null())),
  ownerSfId: v.optional(v.string()),
  targetSfIds: v.array(v.string()),
  createdAt: v.optional(v.number()),
  modifiedAt: v.optional(v.number()),
});

type Store = ReturnType<typeof edgeStore>;
type ActivityObject = "task" | "call" | "meeting" | "note";
const asSalesforce = (sfId: string) => ({ source: { kind: "salesforce" as const, ref: `salesforce:${sfId}` }, actor: { kind: "integration" as const, id: "salesforce" } });

/**
 * Where a Salesforce activity lives. A call someone plans is an open task and becomes a call once it is made, under
 * the same Salesforce id, while a Canon record keeps its object: so the second of the two gets a stream and an
 * external id of its own, and `other` is the one it stops being.
 */
async function activityStream(ctx: MutationCtx, store: Store, orgId: Id<"organizations">, object: ActivityObject, sfId: string) {
  const find = (provider: string) => store.findByExternalId(orgId, provider, sfId);
  const typed = (o: string) => `${ACTIVITY_PROVIDER}:${o}`;
  const first = await find(ACTIVITY_PROVIDER);
  const firstIs = first && (await ctx.db.get(first as Id<"canonEntities">))?.entityType as ActivityObject | undefined;
  if (first && firstIs && firstIs !== object) return { provider: typed(object), existing: await find(typed(object)), other: { id: first, object: firstIs } };
  const swap = object === "task" ? "call" as const : object === "call" ? "task" as const : null;
  const second = first && swap ? await find(typed(swap)) : null;
  return { provider: ACTIVITY_PROVIDER, existing: first, other: second && swap ? { id: second, object: swap } : null };
}

/** The Canon object a target id names: a register id carries its prefix; a deal's is a stream id. */
const lookupFor = (id: string) => (id.startsWith("acc_") ? "accountId" : id.startsWith("con_") ? "contactId" : "dealId");

/**
 * Tasks, calls, meetings and notes by Salesforce id (CP11b): a new one is
 * created dated when Salesforce created it, a known one updated through the
 * write rule. Its first company, person and deal fill the activity's lookups,
 * as a logged activity's do (activityTargets.ts), and every target Canon has
 * gets an `activity_target` edge. A target that did not import is left out.
 */
export const upsertActivities = internalMutation({
  args: { hold: v.optional(v.boolean()), orgId: v.id("organizations"), rows: v.array(activityImport), known },
  handler: async (ctx, args) => {
    if (args.hold) holdWakes(ctx);
    const store = edgeStore(ctx);
    const out = { created: 0, updated: 0, missing: 0, rejected: [] as Array<{ index: number; reason: string }> };
    const defs = new Map<string, Awaited<ReturnType<typeof loadDef>>>();
    const defOf = async (object: ActivityObject) => {
      const def = defs.get(object) ?? (await loadDef(ctx, args.orgId, object));
      defs.set(object, def);
      return def;
    };
    const organization = (await crmConnection(ctx, args.orgId, "salesforce"))?.externalOrgId;
    for (const [index, a] of args.rows.entries()) {
      // Canon wrote it there: the entry is here already, and stays as it is here, deleted ones too.
      const own = await ownSalesforceEntry(ctx, args.orgId, organization, a.sfId, a.values[a.object === "note" ? "body" : a.object === "task" ? "description" : "notes"]);
      if (own) {
        if (own !== "known" && own.state !== "written") await arrived(ctx, store, own, a.sfId);
        continue;
      }
      const def = await defOf(a.object);
      const targets: string[] = [];
      for (const sfId of a.targetSfIds) {
        const id = await canonIdOf(ctx, args.orgId, sfId, args.known);
        if (id && !targets.includes(id)) targets.push(id);
        if (!id && syncBrings(sfId)) out.missing++;
      }
      // Every lookup is asserted, null when Salesforce no longer names one, so a re-import that moved the activity clears it.
      const lookups: Record<string, string | null> = { accountId: null, contactId: null, dealId: null };
      for (const id of [...targets].reverse()) lookups[lookupFor(id)] = id;
      const values: Record<string, unknown> = { ...a.values, ...lookups };
      const ownerId = typeof values.ownerId === "string" ? ctx.db.normalizeId("users", values.ownerId) : null;
      const owner = ownerId ? await ctx.db.get(ownerId) : null;
      if (owner?.orgId !== args.orgId) values.ownerId = null;
      const now = Date.now();
      const saveCtx = { orgId: args.orgId, def, ...asSalesforce(a.sfId), now };
      // One store for the saves and the edges: it caches the shard heads its appends bump.
      const { provider, existing, other } = await activityStream(ctx, store, args.orgId, a.object, a.sfId);
      // A call, meeting or note on nothing Canon has would show on no timeline. A task still shows in its owner's work.
      if (!existing && !targets.length && a.targetSfIds.length && a.object !== "task") {
        // The task it was is done, and is all Canon has of the call.
        if (other?.object === "task") await save(store, { ...saveCtx, def: await defOf("task") }, { op: "update", streamId: other.id, values: { status: "completed" } });
        out.rejected.push({ index, reason: "None of the records it is about are in Canon" });
        continue;
      }
      const otherCtx = other && { ...saveCtx, def: await defOf(other.object) };
      const swapped = other && otherCtx ? (await save(store, otherCtx, { op: "delete", streamId: other.id })).status === "applied" : false;
      if (swapped && existing) await save(store, saveCtx, { op: "restore", streamId: existing });
      const result = await save(store, saveCtx, existing
        ? { op: "update", streamId: existing, values, ...(a.modifiedAt ? { validFrom: a.modifiedAt } : {}) }
        : { op: "create", values, externalId: { provider, externalId: a.sfId }, ...(a.createdAt ? { createdAt: a.createdAt } : {}), ...(a.modifiedAt ? { validFrom: a.modifiedAt } : {}) });
      if (result.status === "invalid" || result.status === "conflict") {
        // What it was stays when what it becomes is refused.
        if (swapped && existing) await save(store, saveCtx, { op: "delete", streamId: existing });
        if (swapped && other && otherCtx) await save(store, otherCtx, { op: "restore", streamId: other.id });
        out.rejected.push({ index, reason: result.status === "invalid" ? result.errors.map((e) => `${e.field}: ${e.message}`).join("; ").slice(0, 300) : "version conflict" });
        continue;
      }
      const kept = targets.slice(0, ACTIVITY_TARGETS_MAX);
      const edgeCtx = { orgId: args.orgId, source: saveCtx.source, actor: saveCtx.actor, now, ...(a.createdAt ? { createdAt: a.createdAt } : {}) };
      if (kept.length) {
        const edges = await applyEdgeCommand(store, edgeCtx, { op: "target", activityId: result.streamId, toIds: kept });
        if (edges.status === "invalid") { out.rejected.push({ index, reason: edges.message }); continue; }
      }
      await applyEdgeCommand(store, edgeCtx, { op: "keepOnly", association: "activity_target", fromId: result.streamId, toIds: kept });
      await rememberId(ctx, args.orgId, a.object, a.sfId, result.streamId);
      if (existing) out.updated++;
      else out.created++;
    }
    return out;
  },
});

/**
 * Emails Salesforce logged as completed tasks, on the timelines of the people they were with (lib/crmEmails.ts). One
 * with nobody in Canon is refused, and stays a task. A task an earlier import made of a logged one goes.
 */
export const logEmails = internalMutation({
  args: { hold: v.optional(v.boolean()), orgId: v.id("organizations"), rows: v.array(v.object({ ...crmEmail.omit("contactIds").fields, targetSfIds: v.array(v.string()) })), known },
  handler: async (ctx, args) => {
    if (args.hold) holdWakes(ctx);
    const store = edgeStore(ctx);
    const out = { logged: 0, rejected: [] as Array<{ index: number; reason: string }> };
    for (const [index, { targetSfIds, ...email }] of args.rows.entries()) {
      const contactIds: string[] = [];
      for (const sfId of targetSfIds) {
        const id = await canonIdOf(ctx, args.orgId, sfId, args.known);
        if (id?.startsWith("con_")) contactIds.push(id);
      }
      if (!contactIds.length) {
        out.rejected.push({ index, reason: "This email has no person in Canon to log it on" });
        continue;
      }
      out.logged += await logCrmEmails(ctx, args.orgId, "salesforce", [{ ...email, contactIds }]);
      const task = await store.findByExternalId(args.orgId, ACTIVITY_PROVIDER, email.id);
      if (task) await save(store, { orgId: args.orgId, def: await loadDef(ctx, args.orgId, "task"), ...asSalesforce(email.id), now: Date.now() }, { op: "delete", streamId: task });
    }
    return out;
  },
});

/** What Canon holds for these imported activities, for the spot check: each one's object, values, created time and targets. */
export const activitiesForSpotCheck = internalQuery({
  args: { orgId: v.id("organizations"), sfIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const out = [];
    const organization = (await crmConnection(ctx, args.orgId, "salesforce"))?.externalOrgId;
    for (const sfId of args.sfIds.slice(0, 100)) {
      // An entry of Canon's own, which the import leaves alone.
      if (await ownSalesforceEntry(ctx, args.orgId, organization, sfId, null)) { out.push({ sfId, found: false as const, own: true }); continue; }
      const ext = await ctx.db.query("canonExternalIds")
        .withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", args.orgId).eq("provider", ACTIVITY_PROVIDER).eq("externalId", sfId)).first();
      const entity = ext ? await ctx.db.get(ext.entityId) : null;
      if (!entity) { out.push({ sfId, found: false as const }); continue; }
      const entries = await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", entity._id)).take(200);
      const state = foldAll(entries.map((e) => ({ streamId: e.streamId, version: e.version, observedAt: e.observedAt, source: e.source, actor: e.actor, body: fromStored<LedgerEntry["body"]>(e.body) })));
      const row = state ? project(await loadDef(ctx, args.orgId, entity.entityType), state) : null;
      const edges = await ctx.db.query("associations")
        .withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", args.orgId).eq("association", "activity_target").eq("fromId", entity._id)).take(20);
      const owner = typeof row?.values.ownerId === "string" ? await ctx.db.get(row.values.ownerId as Id<"users">) : null;
      out.push({
        sfId, found: true as const, object: entity.entityType, values: row?.values ?? {}, createdAt: row?.createdAt ?? null, ownerEmail: owner?.email ?? null,
        targets: edges.filter((e) => e.active).map((e) => e.toId),
      });
    }
    return out;
  },
});

/**
 * A deal's custom field values as their labels show (a picklist's option
 * label), and its imported stage history as (time, stage label), oldest first.
 */
async function dealLedgerView(ctx: QueryCtx, orgId: Id<"organizations">, streamId: Id<"canonEntities">, sfId: string, pipelines: Pipeline[]) {
  const entries = (await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", streamId)).take(1000))
    .map((e): LedgerEntry => ({ streamId: e.streamId, version: e.version, observedAt: e.observedAt, source: e.source, actor: e.actor, body: fromStored<LedgerEntry["body"]>(e.body) }));
  const def = await loadDef(ctx, orgId, "deal");
  const state = foldAll(entries);
  const values = state ? project(def, state).values : {};
  const custom: Record<string, unknown> = {};
  for (const f of def.fields) {
    if (!f.apiName.startsWith("custom.")) continue;
    const value = values[f.fieldId] ?? null;
    const label = (v: unknown) => ("options" in f ? f.options.find((o) => o.value === v)?.label ?? v : v);
    custom[f.label] = Array.isArray(value) ? value.map(label) : label(value);
  }
  const stageHistory: Array<{ at: number; stage: string }> = [];
  for (const e of entries) {
    if (e.source.ref !== `salesforce:history:${sfId}` || e.body.kind !== "assert") continue;
    for (const a of e.body.assertions) {
      if (a.fieldId === "stage" && typeof a.value === "string") stageHistory.push({ at: a.validFrom ?? e.observedAt, stage: stageOf(pipelines, a.value)?.stage.label ?? a.value });
    }
  }
  return { custom, stageHistory: stageHistory.sort((x, y) => x.at - y.at) };
}

/**
 * Each account's Salesforce parent as its `account_parent` edge, written by the record pages' parent rule
 * (one parent, no cycles) as Salesforce. An account or parent Canon does not have is skipped: the import links
 * it when the other end lands. The edge writer's CRM rule decides the rest (EdgeWriter.crm): a parent a
 * person set or cleared in Canon stays, and what Salesforce says instead is kept as a disagreement; a cleared
 * ParentId removes only an edge that Salesforce account made (several Salesforce accounts can be one Canon company,
 * a shared domain, and one of them having no parent says nothing about the others'). Called by the import and the
 * sync.
 */
export const setAccountParents = internalMutation({
  args: { hold: v.optional(v.boolean()), orgId: v.id("organizations"), links: v.array(v.object({ sfId: v.string(), parentSfId: v.union(v.string(), v.null()) })) },
  handler: async (ctx, args) => {
    if (args.hold) holdWakes(ctx);
    const store = edgeStore(ctx);
    const out = { applied: 0, rejected: [] as Array<{ sfId: string; reason: string }> };
    for (const l of args.links) {
      const accountId = await canonIdOf(ctx, args.orgId, normalizeSfId(l.sfId) ?? l.sfId);
      if (!accountId) continue;
      const parentSfId = l.parentSfId === null ? null : normalizeSfId(l.parentSfId) ?? l.parentSfId;
      const parentId = parentSfId === null ? null : await canonIdOf(ctx, args.orgId, parentSfId);
      if (parentSfId !== null && !parentId) continue;
      if (parentId === accountId) {
        out.rejected.push({ sfId: l.sfId, reason: `Parent ${parentSfId} not linked: it is the same company in Canon` });
        continue;
      }
      const edgeCtx = { orgId: args.orgId, source: { kind: "salesforce" as const, ref: `salesforce:${l.sfId}` }, actor: { kind: "integration" as const, id: "salesforce" }, now: Date.now() };
      const result = await applyEdgeCommand(store, edgeCtx, { op: "setParent", accountId, parentId });
      if (result.status === "invalid") out.rejected.push({ sfId: l.sfId, reason: `Parent ${parentSfId} not linked: ${result.message}` });
      else if (result.status === "applied") out.applied++;
    }
    return out;
  },
});

/**
 * Contact roles as `deal_contact` edges, each created dated when Salesforce created the role, through the edge
 * writer's CRM rule (EdgeWriter.crm): a role or a removal a person made in Canon stays, and Salesforce's is kept as a
 * disagreement for the deal page.
 */
export const setDealRoles = internalMutation({
  args: { hold: v.optional(v.boolean()), orgId: v.id("organizations"), deals: v.array(dealRoles), known },
  handler: async (ctx, args) => {
    if (args.hold) holdWakes(ctx);
    const store = edgeStore(ctx);
    const out = { applied: 0, missing: 0, rejected: [] as Array<{ sfId: string; reason: string }> };
    for (const d of args.deals) {
      const streamId = await canonIdOf(ctx, args.orgId, d.opportunitySfId);
      const deal = await ctx.db.query("deals").withIndex("by_orgId_crmId", (q) => q.eq("orgId", args.orgId).eq("crmId", d.opportunitySfId)).first();
      if (!streamId || !deal) {
        for (const r of d.roles) out.rejected.push({ sfId: r.roleSfId, reason: `Opportunity ${d.opportunitySfId} was not imported` });
        out.missing += d.roles.length;
        continue;
      }
      const legacy = await ctx.db.query("dealContacts").withIndex("by_dealId", (q) => q.eq("dealId", deal._id)).take(50);
      await seedDealRoles(store, args.orgId, streamId, legacy.map((r) => ({ contactId: r.contactId, role: r.slot, reason: r.reason ?? null, setBy: r.setBy, at: r.updatedAt })));
      const wanted: string[] = [];
      for (const r of d.roles) {
        const contactId = await canonIdOf(ctx, args.orgId, r.contactSfId, args.known);
        if (!contactId) {
          out.missing++;
          out.rejected.push({ sfId: r.roleSfId, reason: `Contact ${r.contactSfId} was not imported` });
          continue;
        }
        wanted.push(contactId);
        const edgeCtx = { orgId: args.orgId, source: { kind: "salesforce" as const, ref: `salesforce:${r.roleSfId}` }, actor: { kind: "integration" as const, id: "salesforce" }, now: Date.now(), ...(r.createdAt ? { createdAt: r.createdAt } : {}) };
        const result = await applyEdgeCommand(store, edgeCtx, { op: "setRole", dealId: streamId, contactId, role: r.role });
        if (result.status === "invalid") out.rejected.push({ sfId: r.roleSfId, reason: result.message });
        else out.applied++;
      }
      // A role Salesforce no longer has leaves the deal; people Canon put on it, or put back, stay (EdgeWriter.crm).
      const removedCtx = { orgId: args.orgId, source: { kind: "salesforce" as const, ref: `salesforce:${d.opportunitySfId}` }, actor: { kind: "integration" as const, id: "salesforce" }, now: Date.now() };
      await applyEdgeCommand(store, removedCtx, { op: "keepOnly", association: "deal_contact", fromId: streamId, toIds: wanted });
    }
    return out;
  },
});
