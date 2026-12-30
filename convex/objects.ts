import { chargeHeldCredits } from "./credits";
import { CREDIT_RATES, MICRO } from "./lib/creditPacks";
/**
 * The object layer's Convex API (docs/cp0-object-layer.md) for the objects
 * the ledger serves so far: lead, task, note, call, meeting, offering and product. Every save goes
 * through `save` in lib/objects/write.ts inside one mutation.
 */
import { can, refusal } from "./lib/capabilities";
import { copyChanged } from "./lib/calendar/copies";
import { syncPlanned } from "./lib/calendar/links";
import { meetingState } from "./lib/meetings";
import { ConvexError, v, type Infer } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { api, internal } from "./_generated/api";
import { agentAttribution, agentClientOf, pairedAttribution, currentMemberInOrg, getCurrentUser, memberInOrg, requireUser, userBelongsToOrg } from "./lib";
import { accessFor, dealVisible, entitySight, principalAccess, recordVisible, requireWriteAccess, roleIn, sightJudge, wordsAdmitted, workspaceMembers } from "./permissions";
import { metadataFields } from "./lib/metadataFields";
import { admitThenRead, meetingWordsSeen, visibleIds } from "./lib/scopedRecordClient";
import { linkFields, MEETING_WORDS, mayWithholdWords, meetingKey, touchesWords, withoutWords, type MeetingSays } from "./lib/meetingWords";
import { mayWriteField, canReadDealMoney, canSeeRecord, hiddenFields, may, ownerScope, refuseLockedWrite, requireRowAccess, withoutHidden, type Access, type RecordOp } from "./lib/access";
import { orgObjectDefs, scheduleNudge, shardHeads } from "./ledgerFeed";
import { scheduleDealHistory } from "./dealHistory";
import { scheduleWebhookFanout } from "./recordWebhooks";
import { activeManualRules, runManualRuleOnRecord } from "./automations";
import { isAutomationObject } from "../modules/kernel/automation";
import { scheduleAutomationFanout } from "./lib/automationWake";
import { scheduleModuleFeed } from "./lib/modules/jobs";
import { wakesHeld } from "./lib/heldWakes";
import { importRecorder } from "./lib/importReceipts";
import { checkOf, employmentOf } from "./employmentChecks";
import { commitNightlyEmail, nightlyTarget } from "./nightlyEmails";
import { automationRefPrefix, MAX_METHOD_CREDITS, validMethodCredits, type AutomationMark } from "./lib/automations";
import { admitCaller, callerClient, callerOf, clientFor, EMAIL_LOOKUP_CREDIT_CAP, PHONE_LOOKUP_CREDIT_CAP, findEmailAs, findPhoneAs, handedOverFor, principalClient, registerRowOf, requireCaller, rowRefusal, writeDeferred, type ActionCaller } from "./records";
import { peopleColumnRows } from "./lib/peopleFilterClient";
import { normalizeDomain, type RecordClient } from "./lib/recordClient";
import { compileTextSearch, mergeTextHits, type TextHit } from "./lib/objects/textSearch";
import { saidInCalls } from "./lib/calls/transcriptSearch";
import { departmentValue, isCustomField, isRegisterObject, ListRequestError, listRowOf, REGISTER_COLUMNS, type ListResponse, type ListRow, type ProjectedThrough, type SearchResponse } from "./lib/objects/listSpec";
import { AGENT_SOURCES } from "./lib/canon/gate";
import { BULK_MAX, groupsFromCurrencyLeaves, countOnlyGroups, type GroupsResponse } from "./lib/objects/views";
import { DEAL_READ_ONLY, describeObject, EDITABLE_OBJECTS, isGenericObject, LEAD_READ_ONLY, LINE_INPUT_FIELDS } from "./lib/objects/describe";
import { activityReportDef } from "./lib/objects/reportSpec";
import { ACTIVITY_OBJECT, isCustomObjectName } from "../modules/kernel/reportLanguage";
import type { EntryBody, FoldState, LedgerEntry } from "./lib/objects/fold";
import { bodyWithoutHidden, handoverPendingMessage, isHandedOver, outwardBody } from "./lib/objects/registerKept";
import { project, titleOf } from "./lib/objects/fold";
import { CUSTOM_FIELD_API_NAME, indexObjectDef, isLedgerObjectName, plainObjectDef, STANDARD_OBJECTS, type DealRole, type ResolvedObjectDef } from "./lib/objects/registry";
import { archivedObjectNames, loadOrgObject } from "./lib/objects/orgDefs";
import * as objectValidators from "./lib/objects/validators";
import { listFilter } from "../modules/kernel/reportValidators";
import { fromStored, toStored } from "./lib/objects/validators";
import { checkRecordEditIn, orgOwnership, partyStores, partySyncHasBudget, registerStream, saveDealLifecycle, saveRecordEditIn, saveRecordLifecycleIn, survivorOf } from "./canon";
import { findRecordStream, lookupDenied, isLedgerEditField, isRegisterKept, isStandardEditField, ledgerEditValues, ledgerOwnerRow, standing, type RecordPatch, type RegisterRead } from "./lib/canon/partyLedger";
import { ID, normalizeEmail } from "./lib/canon/identity";
import { mergedAway, mergedAwayEntity, mergedAwayMessage } from "./lib/mergedAway";
import { markOnboardingStep } from "./onboarding";
import { createDealAsUser, saveDealEdit } from "./deals";
import { overContactRow, showsNewAddress, type FactValue } from "./lib/canon/policy";
import { coerce } from "./lib/objects/registry";
import { readIcps } from "./lib/icpsInterface";
import { LEDGER_OBJECTS, materialize, save, saveBatch, shardOf, type ObjectReader, type ObjectStore, type SaveCommand, type SaveContext, type SaveResult } from "./lib/objects/write";
import { currentLines, parentDeal } from "./lib/objects/lineItemRecords";
import { lineProblem, lineTotal, MAX_DEAL_LINES, orderedProducts } from "./lib/objects/lineItems";
import { dueOf, tellNewOwner } from "./lib/dueTasks";
import { createOnce, createdOrProposed } from "./lib/idempotency";
import { requestCompanyFill } from "./lib/companyFillWake";
import { isEntryKind } from "./lib/crmEntries";
import { notAllTheirs } from "./lib/crmEntryQueue";
import { admitRegisterIds, referenceErrors } from "./lib/recordReferences";
import { admitManualRuleMethod, listProblems, admitMethod, admitRecord, apiSourceMethod, callableMethodOf, describeApiMethod, describeRuleMethod, JOB_KINDS, methodOf, methodsOf, parseApiMethodName, parseRuleMethodName, type JobMethodKey, type Method, type MethodCaller, type MethodKey, type MethodObject, type MethodRecord, type MethodResult } from "./lib/objects/methods";
import { admitApiRun, enabledSources, runApiAutomationJob, runApiMethod, runApiMethodOnMany, sourceOfMethod } from "./apiSources";
import { isRecordRef, refsIn, valueProblems, type ObjectValidator } from "../modules/kernel/schema";
import { targetObjectOf, type ActivityObject } from "./lib/activities";
import { ACTIVITY_TARGETS_MAX } from "./lib/objects/associations";
import { changeDealPeople, dealOfStream } from "./dealCommittee";
import { activitiesForRecord, logAsCaller } from "./activityTargets";
import { fillFromResearch } from "./offerings";
import { changeAs, type EdgeChange } from "./associations";
import { mergeAs, undoAs } from "./recordMerges";
import { linkedinKey } from "./lib/objects/duplicates";
import { replaceLines, amountFromLines, type InputLine } from "./dealLineItems";
import { peopleCapCredits, readRun, startPeopleAs } from "./companyPeople";
import { keptPerson } from "./lib/tam/companyPeopleValidator";
import { stateRunOf, stateSummaryValidator } from "./lib/plays/state";
import { handingOver } from "./lib/accountHandovers";
import { rehearsalCtx, rehearseArg, rehearsed } from "./lib/rehearsal";

/** Entries `get` folds for a record with no hot row. */
export const GET_FOLD_CAP = 1000;
/** Entries `hotRows` folds per id with no hot row; past it the row is returned marked incomplete. */
const HOT_ROWS_FOLD_CAP = 50;
const MAX_HOT_ROWS = 100;
const MAX_IMPORT_BATCH = 100;
/**
 * Ledger entries one import batch may read before it stops and hands back the
 * rest. Convex allows 32,000 documents read per transaction; each record also
 * reads a handful of index rows, so this leaves room for them.
 */
const IMPORT_ENTRY_READ_BUDGET = 16_000;
/** Ledger entries one query of several records may fold before the caller asks again for the rest: well inside the 16 MiB a query may read. */
const READ_MANY_ENTRY_BUDGET = 1_000;
const MAX_HISTORY_PAGE = 100;


/**
 * A custom object is checked against the org's registry in `loadDef`; the arg is a plain string because the set of
 * objects differs per org.
 */
const objectValidator = v.string();
function requireGeneric(object: string) {
  if (!isGenericObject(object)) throw new ConvexError(`${object} records are not written here`);
}
function refuseConversionFields(object: string, values: Record<string, unknown> | undefined) {
  if (object === "lead" && values && LEAD_READ_ONLY.some((f) => Object.hasOwn(values, f))) throw new ConvexError("Convert a lead to set these fields");
}
const editableValidator = v.string();
function requireEditable(object: string) {
  if (!(EDITABLE_OBJECTS as readonly string[]).includes(object) && !isCustomObjectName(object)) throw new ConvexError(`${object} records are not written here`);
}
/** Objects whose stream entity carries another name (the `facts` ledger's), and its record page objects. */
const VIEWABLE_ENTITY_TYPES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(LEDGER_OBJECTS.map((o) => [o, o])),
  opportunity: "deal",
};
const inputValues = v.record(v.string(), objectValidators.fieldValue);
const userSource = v.union(v.literal("user"), ...AGENT_SOURCES.map((k) => v.literal(k)));

const writeError = v.array(v.object({ field: v.string(), message: v.string(), rule: v.optional(v.string()), retryable: v.optional(v.boolean()) }));

const saveResult = v.union(
  v.object({ status: v.union(v.literal("applied"), v.literal("proposed")), streamId: v.string(), version: v.number(), shard: v.number(), seq: v.number() }),
  v.object({ status: v.literal("unchanged"), streamId: v.string(), version: v.number() }),
  v.object({ status: v.literal("conflict"), streamId: v.string(), version: v.number(), expectedVersion: v.number() }),
  // `retryable`: a unique value another record holds (lib/objects/write.ts), refused for now rather than for good.
  v.object({ status: v.literal("invalid"), errors: writeError }),
);

/** A company's or person's write answer (writeParty): `id` is its register id (acc_…, con_…), the id callers name it by. */
const accountWriteResult = v.union(
  v.object({ status: v.literal("applied"), id: v.string(), streamId: v.string(), version: v.number(), shard: v.number(), seq: v.number() }),
  v.object({ status: v.literal("unchanged"), id: v.string(), streamId: v.string(), version: v.number() }),
  v.object({ status: v.literal("conflict"), id: v.string(), streamId: v.string(), version: v.number(), expectedVersion: v.number() }),
);
type AccountWriteResult = Infer<typeof accountWriteResult> | Extract<SaveResult, { status: "invalid" }>;
const writeResult = v.union(saveResult, accountWriteResult);

/**
 * A company's or person's write that came without the register row it must be judged by (registerRowNeeded): objects.write
 * reads none, and objects.writeScoped reads it first. Nothing was written.
 */
const rowRequired = (object: Party) =>
  new ConvexError(`Save this ${object === "account" ? "company" : "person"} with objects.writeScoped, which reads its register row first; nothing was written`);

/**
 * A lookup's verdict alone on a person nobody worked, judged in the writing transaction: the register keeps it, so
 * records.ts writeLookup sends it there (and only then, so a person promoted while the provider ran is written here).
 */
export const KEPT_BY_REGISTER = "kept_by_register";
const keptByRegister = () => new ConvexError({ code: KEPT_BY_REGISTER, message: "A lookup's verdict on a person nobody worked is kept by the register, not the ledger; nothing was written" });

/**
 * Why a handed-over field (lib/objects/registerKept.ts, a contact's emailStatus) is not saved: the record service's
 * projector does not own it yet (`handedOver` false: a service older than HANDOVER_CONTRACT, mid-release or an old
 * self-host), or the caller could not ask (`handedOver` undefined: objects.write, a mutation, cannot call the service).
 * The ledger alone would hold the value then, and the register row the lists read would never show it.
 */
export function handoverRefusal(object: string, fields: readonly string[], handedOver: boolean | undefined): string | null {
  const handed = fields.filter((field) => isHandedOver(object, field));
  if (!handed.length || handedOver === true) return null;
  return handedOver === undefined
    ? `Save ${handed.join(", ")} with objects.writeScoped, which asks the record service whether it owns the field; nothing was written`
    : handoverPendingMessage(handed);
}

/**
 * The fields of a company's or person's patch nobody edits (docs/object-contract.md W6), each named: a person's triage
 * `status`, which only the register keeps, among them. Checked before any record is read, so every record answers alike.
 */
export function partyFieldErrors(object: Party, fields: readonly string[]): Array<{ field: string; message: string }> {
  return fields.filter((field) => !isLedgerEditField(object, field)).map((field) => ({
    field,
    message: object === "contact" && field === "status" ? "A person's status is not edited; set leadStatus instead" : `${field} is not edited here`,
  }));
}

const recordView = v.object({
  streamId: v.id("canonEntities"),
  object: v.string(),
  version: v.number(),
  title: v.string(),
  values: v.record(v.string(), objectValidators.fieldValue),
  meta: v.record(v.string(), objectValidators.fieldMeta),
  lifecycle: objectValidators.lifecycle,
  createdAt: v.number(),
  updatedAt: v.number(),
  /** False when the record was folded from its stream because it has no hot row. */
  hot: v.boolean(),
  /** False when the stream was longer than the read's fold cap: the values are as of `version`, not current. */
  complete: v.boolean(),
  /** A meeting without its words (lib/meetingWords.ts). From a query, `objects.read` may still have them. */
  withheld: v.optional(v.literal(true)),
});

/** An object's definition for the org: a standard object with its custom fields, or one of the org's own objects. */
export async function loadDef(ctx: QueryCtx, orgId: Id<"organizations">, object: string): Promise<ResolvedObjectDef> {
  const def = await loadOrgObject(ctx, orgId, object);
  if (!def) throw new ConvexError(`Unknown object ${object}`);
  return def;
}

export const asEntry = (e: Doc<"ledgerEntries">): LedgerEntry => ({
  streamId: e.streamId, version: e.version, observedAt: e.observedAt, source: e.source, actor: e.actor, body: fromStored<LedgerEntry["body"]>(e.body),
});

export const asState = (row: Doc<"recordRows">): FoldState => ({
  streamId: row.streamId, version: row.version, createdAt: row.createdAt, updatedAt: row.updatedAt, lifecycle: row.lifecycle,
  fields: fromStored<FoldState["fields"]>(row.fields),
  watermarks: fromStored<FoldState["watermarks"]>(row.watermarks ?? []),
});

type MergeRows = { orgId: Id<"organizations">; rows: Map<string, { state: FoldState; object: string }> };

/** `reads.entries` counts ledger entries read, so a batch can stop before Convex's read limit. */
export function readStore(ctx: QueryCtx, hotRowIds = new Map<string, Id<"recordRows">>(), reads = { entries: 0 }, merge?: MergeRows): ObjectReader {
  return {
    async getStream(streamId) {
      const cached = merge?.rows.get(streamId);
      if (cached && merge) return { orgId: merge.orgId, object: cached.object };
      const entity = await ctx.db.get(streamId as Id<"canonEntities">);
      // Deal entities predate the registry and keep the `facts` ledger's name for them.
      return entity ? { orgId: entity.orgId, object: entity.entityType === "opportunity" ? "deal" : entity.entityType } : null;
    },
    async getHotRow(streamId) {
      const cached = merge?.rows.get(streamId);
      if (cached) return cached.state;
      const id = streamId as Id<"canonEntities">;
      const orgId = merge?.orgId ?? (await ctx.db.get(id))?.orgId;
      if (!orgId) return null;
      const row = await ctx.db.query("recordRows")
        .withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", id))
        .unique();
      if (!row) return null;
      hotRowIds.set(streamId, row._id);
      const state = asState(row);
      merge?.rows.set(streamId, { state, object: row.object });
      return state;
    },
    async readEntries(streamId, afterVersion, limit) {
      const rows = await ctx.db.query("ledgerEntries")
        .withIndex("by_streamId_version", (q) => q.eq("streamId", streamId as Id<"canonEntities">).gt("version", afterVersion))
        .take(limit);
      reads.entries += rows.length;
      return rows.map(asEntry);
    },
  };
}

/**
 * A record's name for a refusal that says who holds a value: its hot row's title, else its entity's label. Null unless
 * the signed-in caller sees the record, so a refusal never names a record hidden from them; a write with no caller (a
 * sync, a scheduled import) names no one.
 */
export async function recordLabel(ctx: QueryCtx, streamId: string): Promise<string | null> {
  const id = ctx.db.normalizeId("canonEntities", streamId);
  const entity = id && (await ctx.db.get(id));
  if (!entity) return null;
  const caller = await currentMemberInOrg(ctx, entity.orgId);
  // A company or person whose owner only the record service knows reads as not seen here (permissions.ts entitySight).
  const sight = caller ? await entitySight(ctx, [await accessFor(ctx, caller)], entity) : null;
  if (!sight || !("seen" in sight) || !sight.seen) return null;
  const row = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", entity.orgId).eq("streamId", entity._id)).unique();
  return row?.title || entity.label || null;
}

// A bulk mutation can construct several stores. Resolve its caller once across all of them.
const writers = new WeakMap<MutationCtx, ReturnType<typeof agentAttribution>>();
function sessionWriter(ctx: MutationCtx) {
  if (!ctx.auth) return null;
  let pending = writers.get(ctx);
  if (!pending) {
    pending = agentAttribution(ctx);
    writers.set(ctx, pending);
  }
  return pending;
}

/** Attribute this entry to its writer. A rule, a replay or a different member's work never inherits the caller. */
async function entryVia(ctx: MutationCtx, orgId: string, entry: LedgerEntry, cliTokenId?: Id<"cliTokens">) {
  if (entry.actor.kind !== "user" || entry.source.ref.startsWith("automation:")) return;
  const writer = cliTokenId ? await pairedAttribution(ctx, cliTokenId) : await sessionWriter(ctx);
  if (writer && writer.userId === entry.actor.id && writer.orgId === orgId) return writer.via;
}

type ArchiveMeta = Pick<Doc<"ledgerEntries">, "via" | "redactedAt">;
export function convexObjectStore(ctx: MutationCtx, reads = { entries: 0 }, options: {
  mergeOrgId?: Id<"organizations">;
  archiveMeta?: (streamId: string, version: number) => ArchiveMeta;
  cliTokenId?: Id<"cliTokens">;
} = {}): ObjectStore {
  const merge: MergeRows | undefined = options.mergeOrgId ? { orgId: options.mergeOrgId, rows: new Map() } : undefined;
  const hotRowIds = new Map<string, Id<"recordRows">>();
  const heads = new Map<number, { _id: Id<"ledgerShardHeads">; seq: number }>();
  /** The person who wrote each task's newest entry, until its row is written. */
  const taskWriters = new Map<string, string>();
  const org = (id: string) => id as Id<"organizations">;
  const store: ObjectStore = {
    ...readStore(ctx, hotRowIds, reads, merge),
    async createStream(orgId, object, label) {
      const id = await ctx.db.insert("canonEntities", {
        orgId: org(orgId), entityType: object, projectionTable: "recordRows", projectionId: "", createdAt: Date.now(),
        ...(label ? { label: label.slice(0, 200) } : {}),
      });
      await ctx.db.patch(id, { projectionId: id });
      return id;
    },
    async findByExternalId(orgId, provider, externalId) {
      const row = await ctx.db.query("canonExternalIds")
        .withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", org(orgId)).eq("provider", provider).eq("externalId", externalId))
        .first();
      return row?.entityId ?? null;
    },
    async addExternalId(orgId, streamId, provider, externalId) {
      await ctx.db.insert("canonExternalIds", { orgId: org(orgId), entityId: streamId as Id<"canonEntities">, provider, externalId });
    },
    labelOf: (streamId) => recordLabel(ctx, streamId),
    async removeExternalId(orgId, streamId, provider, externalId) {
      const row = await ctx.db.query("canonExternalIds")
        .withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", org(orgId)).eq("provider", provider).eq("externalId", externalId))
        .first();
      if (row && row.entityId === streamId) await ctx.db.delete(row._id);
    },
    async externalIdsOf(streamId, limit) {
      const rows = await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", streamId as Id<"canonEntities">)).take(limit);
      return rows.map((r) => ({ provider: r.provider, externalId: r.externalId }));
    },
    async nextSeq(orgId, shard) {
      let head = heads.get(shard);
      if (!head) {
        const row = await ctx.db.query("ledgerShardHeads").withIndex("by_orgId_shard", (q) => q.eq("orgId", org(orgId)).eq("shard", shard)).unique();
        head = row ? { _id: row._id, seq: row.seq } : { _id: await ctx.db.insert("ledgerShardHeads", { orgId: org(orgId), shard, seq: 0 }), seq: 0 };
      }
      head = { ...head, seq: head.seq + 1 };
      heads.set(shard, head);
      await ctx.db.patch(head._id, { seq: head.seq });
      return head.seq;
    },
    async appendEntry(orgId, e, replay) {
      const meta = replay ? options.archiveMeta?.(e.streamId, e.version) : { via: await entryVia(ctx, orgId, e, options.cliTokenId) };
      await ctx.db.insert("ledgerEntries", {
        orgId: org(orgId), streamId: e.streamId as Id<"canonEntities">, object: e.object, shard: e.shard, seq: e.seq,
        version: e.version, observedAt: e.observedAt, source: e.source, actor: e.actor, body: toStored(e.body),
        ...meta,
      });
      if (e.object === "task" && !replay && e.actor.kind === "user" && e.source.kind !== "import" && !e.source.ref.startsWith("automation:")) taskWriters.set(e.streamId, e.actor.id);
      // A CRM sync holds these and wakes the readers itself (lib/heldWakes.ts).
      if (wakesHeld(ctx)) return;
      if (e.object === "account" && !replay && e.body.kind === "assert" && namesWebsite(e.source, e.body.assertions)) {
        // An import's actor is the member who ran it (lib/objects/csvImport.ts writeImportRow).
        await requestCompanyFill(ctx, org(orgId), { userId: ("id" in e.actor && ctx.db.normalizeId("users", e.actor.id)) || undefined });
      }
      await scheduleNudge(ctx, org(orgId));
      await scheduleWebhookFanout(ctx, org(orgId));
      await scheduleAutomationFanout(ctx, org(orgId));
      await scheduleModuleFeed(ctx, org(orgId));
      if (e.object === "deal") await scheduleDealHistory(ctx, org(orgId));
    },
    async putHotRow(orgId, def, state, row, now) {
      const doc = {
        orgId: org(orgId), streamId: state.streamId as Id<"canonEntities">, object: def.apiName, version: state.version,
        registryVersion: def.registryVersion, title: titleOf(def, row), values: toStored(row.values), meta: row.meta,
        lifecycle: state.lifecycle, fields: toStored(state.fields), watermarks: toStored(state.watermarks), createdAt: state.createdAt, updatedAt: state.updatedAt,
        lastReadAt: now,
        ...(def.apiName === "lineItem" ? { parentStreamId: row.values.dealId as Id<"canonEntities"> } : {}),
        ...(def.apiName === "task" ? { due: dueOf({ lifecycle: state.lifecycle, values: row.values }) } : {}),
      };
      merge?.rows.set(state.streamId, { state, object: def.apiName });
      const existing = hotRowIds.get(state.streamId);
      const writer = taskWriters.get(state.streamId);
      if (writer) {
        taskWriters.delete(state.streamId);
        await tellNewOwner(ctx, org(orgId), writer, existing ? await ctx.db.get(existing) : null, doc);
      }
      if (existing) await ctx.db.replace(existing, doc);
      else hotRowIds.set(state.streamId, await ctx.db.insert("recordRows", doc));
      if (def.apiName === "meeting") await copyChanged(ctx, org(orgId), state.streamId);
    },
    async addProposal(orgId, p) {
      await ctx.db.insert("proposalQueue", { orgId: org(orgId), streamId: p.streamId as Id<"canonEntities">, object: p.object, fieldId: p.fieldId, factId: p.factId, observedAt: p.observedAt });
    },
    async removeProposal(orgId, factId) {
      const row = await ctx.db.query("proposalQueue").withIndex("by_orgId_factId", (q) => q.eq("orgId", org(orgId)).eq("factId", factId)).first();
      if (row) await ctx.db.delete(row._id);
    },
    async survivorOf(streamId) {
      const id = ctx.db.normalizeId("canonEntities", streamId);
      return (id && (await ctx.db.get(id))?.mergedInto) ?? null;
    },
  };
  // A spreadsheet import keeps what it changes, so it can be taken back (lib/importReceipts.ts).
  return importRecorder(ctx)?.watch(store) ?? store;
}

/** An account given a website it can be looked up by. A row's own copy, which starts its stream, brings nothing new. */
const namesWebsite = (source: { ref: string }, assertions: ReadonlyArray<{ fieldId: string; value: unknown }>) =>
  !source.ref.startsWith("record:") && assertions.some((x) => x.fieldId === "domain" && x.value);

type Caller = Doc<"users">;

/** `automation`: a rule saves as its creator (convex/automations.ts), under its own source record. */
type SaveOpts = {
  sourceKind?: "user" | (typeof AGENT_SOURCES)[number]; evidence?: string; evidenceByField?: Readonly<Record<string, string>>; confidence?: number; automation?: AutomationMark; intake?: { formKey: string }; moduleProposal?: { module: string; plan: Id<"patchPlans"> };
  /** The caller names the write's users and lookups (lib/recordReferences.ts): checked, with these companies and people an action admitted. */
  references?: ReadonlySet<string>;
  access?: Access;
  /** The person makes this change themselves. Without it, an entry they logged is no longer written to the CRM (lib/crmEntryQueue.ts). */
  byHand?: boolean;
};

async function userSaveContext(ctx: MutationCtx, user: Caller, object: string, opts: SaveOpts = {}): Promise<SaveContext> {
  const kind = opts.sourceKind ?? "user";
  const prefix = opts.intake ? `intake:@canon/inbound:${opts.intake.formKey}:` : opts.moduleProposal ? `module:${opts.moduleProposal.module}:plan:${opts.moduleProposal.plan}:` : opts.automation ? automationRefPrefix(opts.automation) : "";
  const def = await loadDef(ctx, user.orgId, object);
  if (def.archivedAt !== undefined) throw new ConvexError(`${def.pluralLabel} is archived; restore it in Customization, Data model to change its records`);
  return {
    orgId: user.orgId,
    def,
    // One source record per user: the write rule compares a user's save with that user's last value.
    source: { kind, ref: prefix + (kind === "user" ? `user:${user._id}` : `${kind}:user:${user._id}`) },
    actor: { kind: "user", id: user._id },
    now: Date.now(),
    ...(opts.evidence !== undefined ? { evidence: opts.evidence.slice(0, 4000) } : {}),
    ...(opts.evidenceByField ? { evidenceByField: opts.evidenceByField } : {}),
    ...(opts.confidence !== undefined ? { confidence: Math.min(1, Math.max(0, opts.confidence)) } : {}),
  };
}

export async function saveAsCaller(ctx: MutationCtx, user: Caller, object: string, cmd: SaveCommand, opts: SaveOpts = {}): Promise<SaveResult> {
  if (opts.references && (cmd.op === "create" || cmd.op === "update")) {
    const errors = await callerReferenceErrors(ctx, user, opts.references, await loadDef(ctx, user.orgId, object), cmd.values, opts.access);
    if (errors.length) return { status: "invalid", errors };
  }
  if (object === "lineItem") {
    const existing = cmd.op !== "create" ? await view(ctx, user.orgId, cmd.streamId as Id<"canonEntities">, GET_FOLD_CAP, new Map()) : null;
    const parent = cmd.op === "create" ? cmd.values.dealId : existing?.values.dealId;
    const deal = typeof parent === "string" ? ctx.db.normalizeId("canonEntities", parent) : null;
    if (!deal) throw new ConvexError("Line item or deal not found");
    return (await saveDealLinesAsCaller(ctx, user, deal, [cmd], opts))[0];
  }
  const result = await save(convexObjectStore(ctx), await userSaveContext(ctx, user, object, opts), cmd);
  if (!opts.byHand && cmd.op !== "create" && "streamId" in cmd && isEntryKind(object) && result.status === "applied") await notAllTheirs(ctx, cmd.streamId);
  if (object === "meeting" && result.status === "applied" && (cmd.op === "update" || cmd.op === "delete")) {
    const values = cmd.op === "update" ? cmd.values : {};
    await syncPlanned(ctx, user.orgId, cmd.streamId, { deleted: cmd.op === "delete", startAt: values.startAt, ...(typeof values.contactId === "string" && values.contactId ? { named: { contactId: values.contactId, plan: await planOf(ctx, user.orgId, cmd.streamId) } } : {}) });
  }
  return result;
}

/** Whose meeting this is and when, while it is ahead of them. */
async function planOf(ctx: QueryCtx, orgId: Id<"organizations">, meetingId: string) {
  const streamId = ctx.db.normalizeId("canonEntities", meetingId);
  const record = streamId && await view(ctx, orgId, streamId, GET_FOLD_CAP, new Map());
  const ownerUserId = record && typeof record.values.ownerId === "string" ? ctx.db.normalizeId("users", record.values.ownerId) : null;
  return record && ownerUserId && typeof record.values.startAt === "number" && meetingState(record, Date.now()) === "ahead" ? { ownerUserId, startAt: record.values.startAt } : null;
}

/** referenceErrors for `user` in their workspace. */
export async function callerReferenceErrors(ctx: QueryCtx, user: Caller, admitted: ReadonlySet<string>, def: ResolvedObjectDef, values: Record<string, unknown>, access?: Access) {
  return referenceErrors(ctx, { orgId: user.orgId, access: access ?? await accessFor(ctx, user), admitted }, def, values);
}

/** One transaction for single-record edits and whole-list replacement; validate the final set, never an intermediate total. */
export async function saveDealLinesAsCaller(ctx: MutationCtx, user: Caller, dealId: Id<"canonEntities">, commands: readonly SaveCommand[], opts: SaveOpts = {}): Promise<SaveResult[]> {
  if (opts.sourceKind && opts.sourceKind !== "user") throw new ConvexError("Line-item proposals are not available yet");
  const access = opts.access ?? await requireWriteAccess(ctx, user);
  if (!can(user, "deals.write") || !may(access, "deal", "edit") || !may(access, "lineItem", "read")) throw new ConvexError("Your role cannot change deal line items");
  const deal = await parentDeal(ctx, user.orgId, access, dealId);
  if (!deal) throw new ConvexError("Deal not found");
  if (commands.length > MAX_DEAL_LINES * 2) throw new ConvexError("Too many line-item changes");
  const store = convexObjectStore(ctx);
  const context = await userSaveContext(ctx, user, "lineItem", opts);
  const seen = new Set<string>();
  const results: SaveResult[] = [];
  for (const cmd of commands) {
    if (cmd.op !== "create" && cmd.op !== "update" && cmd.op !== "delete" && cmd.op !== "restore") throw new ConvexError("This line-item operation is not available");
    const op = cmd.op === "create" ? "create" : cmd.op === "update" ? "edit" : "delete";
    if (!may(access, "lineItem", op)) throw new ConvexError(`Your role cannot ${op} line items`);
    const existing = cmd.op === "create" ? null : await view(ctx, user.orgId, cmd.streamId as Id<"canonEntities">, GET_FOLD_CAP, new Map());
    if (cmd.op !== "create") {
      if (!existing || existing.object !== "lineItem" || !existing.complete || existing.values.dealId !== dealId) throw new ConvexError("Line item not found");
      if (seen.has(cmd.streamId)) throw new ConvexError("Change each line item once");
      seen.add(cmd.streamId);
      if (cmd.expectedVersion === undefined || !Number.isSafeInteger(cmd.expectedVersion) || cmd.expectedVersion < 0) throw new ConvexError("A line-item change needs its expectedVersion");
    }
    let normalized = cmd;
    if (cmd.op === "create" || cmd.op === "update" || cmd.op === "restore") {
      const input = cmd.op === "create" || cmd.op === "update" ? cmd.values : {};
      if (Object.keys(input).some((field) => !LINE_INPUT_FIELDS.includes(field))) throw new ConvexError("Only product, quantity, prices and position are edited here");
      refuseLockedWrite(access, "lineItem", Object.keys(input));
      const values = { ...existing?.values, ...input };
      if (values.dealId !== dealId) throw new ConvexError("A line item cannot move to another deal");
      const problem = lineProblem({ quantity: values.quantity as number, unitPrice: values.unitPrice as number | null, totalPrice: values.totalPrice as number });
      if (problem) throw new ConvexError(problem);
      if (values.position != null && (!Number.isSafeInteger(values.position) || Number(values.position) < 0)) throw new ConvexError("Position must be a nonnegative integer");
      // A saved name is a snapshot: quantity edits do not rename existing lines after a catalog change.
      if (!existing || values.productId !== existing.values.productId || cmd.op === "restore") {
        const productId = typeof values.productId === "string" ? ctx.db.normalizeId("canonEntities", values.productId) : null;
        const product = productId ? await view(ctx, user.orgId, productId, GET_FOLD_CAP, new Map()) : null;
        if (!may(access, "product", "read") || hiddenFields(access, "product").includes("name") || !product || product.object !== "product" || !product.complete || product.lifecycle.status !== "active" || product.values.active === false) throw new ConvexError("Choose an active product in this workspace");
        if (cmd.op === "create" || cmd.op === "update") {
          refuseLockedWrite(access, "lineItem", ["name", "source"]);
          normalized = { ...cmd, values: { ...input, name: String(product.values.name ?? product.title), source: "manual" } };
        }
      }
    }
    const result = await save(store, context, normalized);
    // A structured conflict is safe for a single command; a replacement must roll every earlier write back.
    if (result.status !== "applied" && result.status !== "unchanged") {
      if (commands.length === 1) return [result];
      throw new ConvexError("Line items changed or could not be saved");
    }
    results.push(result);
  }
  const rows = await currentLines(ctx, user.orgId, dealId);
  lineTotal(rows.map((row) => ({ totalPrice: row.values.totalPrice as number })));
  await ctx.db.patch(deal._id, { lineItemProducts: rows.length ? orderedProducts(rows.map((row) => ({ id: row.streamId, name: String(row.values.name ?? ""), position: Number(row.values.position ?? 0) }))) : undefined });
  return results;
}

/** The version a stream is at: its hot row's, which is written with every entry, else its last entry's. 0 for one with no entries. */
export async function streamVersion(ctx: QueryCtx, orgId: Id<"organizations">, streamId: Id<"canonEntities">): Promise<number> {
  const hot = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).unique();
  return hot?.version ?? (await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", streamId)).order("desc").first())?.version ?? 0;
}

/**
 * A person's edit of a deal from a list or record page: the deal's own writer
 * appends to its stream, mirrors `facts` and patches the `deals` row. Like the
 * Deals page, only admins and managers edit deals. A stage sets its
 * pipeline's probability and forecast category, and the category sets closed
 * and won (lib/pipelines.ts withStageOutcome). `expectedVersion` is checked against the
 * stream's version, as `save` checks it.
 */
export async function saveDealAsCaller(
  ctx: MutationCtx, user: Caller, streamId: Id<"canonEntities"> | undefined, values: Record<string, unknown>, expectedVersion?: number, automation?: AutomationMark, references?: ReadonlySet<string>, access?: Access,
  /** The person does it there and then, so an admin may have it written to their CRM (lib/crmDealQueue.ts). */
  byHand?: true,
): Promise<SaveResult> {
  if (!can(user, "deals.write")) throw new ConvexError(refusal("deals.write"));
  if (streamId === undefined) {
    const { name, closeDate, stage, amount, currency, dealType, ownerId, companyId, nextStep, description } = values;
    const owner = typeof ownerId === "string" ? ctx.db.normalizeId("users", ownerId) : null;
    if (typeof ownerId === "string" && !owner) throw new ConvexError("That owner is not in this workspace");
    const made = await createDealAsUser(ctx, user, {
      name: typeof name === "string" ? name : "",
      closeDate: typeof closeDate === "string" ? closeDate : "",
      stage: typeof stage === "string" ? stage : "",
      ...(typeof amount === "number" ? { amount } : {}),
      ...(typeof currency === "string" ? { currency } : {}),
      ...(typeof dealType === "string" ? { dealType } : {}),
      ...(owner ? { primaryRepId: owner } : {}),
      ...(typeof companyId === "string" ? { companyId } : {}),
      custom: Object.fromEntries(Object.entries(values).filter(([key]) => key.startsWith("custom."))),
    }, { admitted: references ?? new Set(), access, automation, initial: {
      ...(typeof nextStep === "string" ? { nextStep } : {}),
      ...(typeof description === "string" ? { description } : {}),
    } });
    if (made.result.status !== "applied") throw new ConvexError("Could not create the deal");
    return made.result;
  }
  const entity = await ctx.db.get(streamId);
  const dealId = entity && entity.orgId === user.orgId && entity.projectionTable === "deals" ? ctx.db.normalizeId("deals", entity.projectionId) : null;
  const deal = dealId ? await ctx.db.get(dealId) : null;
  if (!deal) return { status: "invalid", errors: [{ field: "streamId", message: "Deal not found" }] };
  if (expectedVersion !== undefined) {
    const version = await streamVersion(ctx, user.orgId, streamId);
    if (version !== expectedVersion) return { status: "conflict", streamId, version, expectedVersion };
  }
  const def = await loadDef(ctx, user.orgId, "deal");
  const readOnly = Object.keys(values).filter((k) => (DEAL_READ_ONLY as readonly string[]).includes(k));
  if (readOnly.length) return { status: "invalid", errors: readOnly.map((field) => ({ field, message: `${def.byApiName.get(field)?.label ?? field} is not edited here` })) };
  const coerced = coerce(def, values, { mode: "update" });
  if (!coerced.ok) return { status: "invalid", errors: coerced.errors };
  const unnamed = references ? await callerReferenceErrors(ctx, user, references, def, values) : [];
  if (unnamed.length) return { status: "invalid", errors: unnamed };
  const edited: Record<string, FactValue> = Object.fromEntries(coerced.values.map((c) => [def.byFieldId.get(c.fieldId)!.apiName, c.value as FactValue]));
  // The owner is a member of this workspace, as New deal requires.
  if (typeof edited.ownerId === "string") {
    const ownerKey = ctx.db.normalizeId("users", edited.ownerId);
    const owner = ownerKey ? await ctx.db.get(ownerKey) : null;
    if (!owner || !await userBelongsToOrg(ctx, owner, user.orgId)) return { status: "invalid", errors: [{ field: "ownerId", message: "That owner is not in this workspace" }] };
  }
  if (Object.hasOwn(edited, "splitAllocations")) {
    if (expectedVersion === undefined || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new ConvexError("A credit split edit needs its expectedVersion");
    const splits = edited.splitAllocations;
    if (Array.isArray(splits)) for (const split of splits) {
      const id = ctx.db.normalizeId("users", split.userId);
      const member = id ? await ctx.db.get(id) : null;
      if (!member || member.isHidden || !(await roleIn(ctx, member, user.orgId))) return { status: "invalid", errors: [{ field: "splitAllocations", message: "Choose active members of this workspace for credit splits" }] };
    }
  }
  const { result, rejected } = await saveDealEdit(ctx, deal, { kind: "user", userId: user._id, ...(automation ? { automation } : {}), ...(byHand ? { byHand } : {}) }, edited);
  if (rejected.length && result.status !== "applied") return { status: "invalid", errors: rejected };
  if (result.status !== "deferred") return result;
  // Written to `facts` only: this deal's history waits for a later transaction to convert. Nothing for the projector to pass.
  const after = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", user.orgId).eq("streamId", streamId)).unique();
  return { status: "applied", streamId, version: after?.version ?? 0, shard: shardOf(streamId), seq: 0 };
}

/**
 * Create a record (no `streamId`) or change its fields. An agent-class
 * `sourceKind` lands the values as proposals for review.
 */
const writeArgs = {
  object: editableValidator,
  streamId: v.optional(v.id("canonEntities")),
  values: inputValues,
  expectedVersion: v.optional(v.number()),
  sourceKind: v.optional(userSource),
  evidence: v.optional(v.string()),
  confidence: v.optional(v.number()),
  /** A create's Idempotency-Key (lib/idempotency.ts), or a company's or person's edit. */
  idempotencyKey: v.optional(v.string()),
  /** A company's or person's register id (acc_…, con_…) or stream id. */
  id: v.optional(v.string()),
};
type WriteArgs = { object: string; streamId?: Id<"canonEntities">; id?: string; values: Record<string, unknown>; expectedVersion?: number; sourceKind?: SaveOpts["sourceKind"]; evidence?: string; confidence?: number; idempotencyKey?: string };

/**
 * What only Convex's own callers pass a person's edit (records.findEmail, records.findPhone, objects.writeScoped,
 * records.editRecord): `found`, the provider call a lookup's answer came from; `handedOver`, whether the record
 * service's projector owns the handed-over fields (lib/objects/registerKept.ts HANDOVER_CONTRACT), which a mutation
 * cannot ask it; `row`, the register row the action read (lib/canon/partyLedger.ts RegisterRead) when the write needs it
 * (registerRowNeeded); `expect`, values the record must still hold (an approved proposal); and `evidence`, why the person
 * made the edit (records.editRecord only: writeArgs' `evidence` is an agent's, for ledger objects).
 */
const automationMarkArg = v.object({ ruleId: v.string(), depth: v.number() });
type PartyWriteOpts = { automation?: AutomationMark; found?: { provider: string; callId: Id<"providerCalls"> }; handedOver?: boolean; row?: RegisterRead; expect?: Record<string, string | null>; evidence?: string };
/** A write writeParty took to `facts` only (an oversized history): the action sends the register row its fields (records.ts writeDeferred). */
type DeferredWrite = { status: "deferred"; id: string; streamId: string; key: string };
const deferredWrite = v.object({ status: v.literal("deferred"), id: v.string(), streamId: v.string(), key: v.string() });
const { registerRead } = objectValidators;
const partyWriteOpts = {
  found: v.optional(v.object({ provider: v.string(), callId: v.id("providerCalls") })),
  handedOver: v.optional(v.boolean()),
  row: v.optional(registerRead),
  expect: v.optional(v.record(v.string(), v.union(v.string(), v.null()))),
};
const partyOpts = ({ found, handedOver, row, expect, evidence }: PartyWriteOpts): PartyWriteOpts => ({
  ...(found ? { found } : {}), ...(handedOver !== undefined ? { handedOver } : {}), ...(row ? { row } : {}),
  ...(expect ? { expect } : {}), ...(evidence !== undefined ? { evidence } : {}),
});

type Party = "account" | "contact";
const PARTY_NOUN: Record<Party, string> = { account: "companies", contact: "people" };
const isParty = (object: string): object is Party => object === "account" || object === "contact";

/**
 * Who writes a company or person: the member, and their access, by which the write checks their role, the row, the
 * fields they may change and the records the values name. Null access: the caller checked what it needed itself (lead
 * conversion, on the records it creates), so none of that is checked here.
 */
type PartyWriter = { personal?: boolean; orgId: Id<"organizations">; userId: Id<"users">; access: Access | null };

/**
 * The register id a company or person id names (a register id or a stream id), and its stream when that stream has
 * entries (`streamId` null when it has none yet). Null when a stream id names no register row of this org's `object`.
 */
async function partyStream(ctx: MutationCtx, orgId: Id<"organizations">, object: Party, id: string): Promise<{ streamId: string | null; recordId: string } | null> {
  const named = ctx.db.normalizeId("canonEntities", id);
  if (!named) return { streamId: await findRecordStream(partyStores(ctx), orgId, object, id), recordId: id };
  const first = await ctx.db.get(named);
  if (!first || first.orgId !== orgId) return null;
  const streamId = await survivorOf(ctx, named);
  const entity = await ctx.db.get(streamId);
  if (!entity || entity.orgId !== orgId || entity.entityType !== object) return null;
  const recordId = await registerIdOf(ctx, entity, object);
  if (!recordId) return null;
  return { streamId: (await hasLedgerEntries(ctx, streamId)) ? streamId : null, recordId };
}

/** The register id of a company's or person's stream: the `record:<object>` id it took, else the register row it was created from. */
export async function registerIdOf(ctx: QueryCtx, entity: Doc<"canonEntities">, object: Party): Promise<string | null> {
  const provider = object === "account" ? ID.recordAccount : ID.recordContact;
  const ids = await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", entity._id)).take(50);
  const table = object === "account" ? "recordAccounts" : "recordContacts";
  return ids.find((x) => x.provider === provider)?.externalId ?? (entity.projectionTable === table ? entity.projectionId : null);
}

const hasLedgerEntries = async (ctx: QueryCtx, streamId: Id<"canonEntities">) =>
  (await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", streamId)).first()) !== null;

/**
 * The register row a company's or person's write must be judged by, when Convex alone cannot (docs/object-contract.md
 * W5, W6): the record has no ledger entries yet, so its stream starts from the row, or its stream never resolved an
 * owner and the caller's role sees only some records, so the row's owner judges them. Answers the register id to read,
 * whether the write named the record by it or by its stream id, else null: nothing to read, or a stream id that is none
 * of this workspace's records (the write answers "not found" for it). A record merged away is judged by its own stream
 * (refuseMergedAway), never by its survivor's. `access` null: no role is checked.
 */
async function registerRowNeeded(ctx: QueryCtx, orgId: Id<"organizations">, access: Access | null, object: Party, id: string): Promise<string | null> {
  let recordId = id;
  let streamId: Id<"canonEntities"> | null;
  const named = ctx.db.normalizeId("canonEntities", id);
  if (named) {
    const entity = await ctx.db.get(named);
    if (!entity || entity.orgId !== orgId) return null;
    const own = entity.mergedInto ? entity : await ctx.db.get(await survivorOf(ctx, named));
    if (!own || own.orgId !== orgId || own.entityType !== object) return null;
    const registered = await registerIdOf(ctx, own, object);
    if (!registered) return null;
    recordId = registered;
    streamId = own._id;
  } else {
    const found = await registerStreamOf(ctx, orgId, object, id);
    streamId = found && ((await ctx.db.get(found))?.mergedInto ? found : await survivorOf(ctx, found));
  }
  if (!streamId || !(await hasLedgerEntries(ctx, streamId))) return recordId;
  if (!access || ownerScope(access, object, true) === null) return null;
  const record = await view(ctx, orgId, streamId, GET_FOLD_CAP, new Map(), true);
  return !record?.complete || !record.meta.ownerId?.factId ? recordId : null;
}

/**
 * A write naming a company or person that was merged into another (lib/mergedAway.ts): the caller is judged on the named
 * record itself, by its own stream's owner, else the register row the action read, so a hidden one answers "not found"
 * as a missing one does; then it is refused, before anything is written. Its survivor is never touched through it.
 */
async function refuseMergedAway(ctx: QueryCtx, orgId: Id<"organizations">, access: Access | null, object: Party, id: string, op: "edit" | "delete", row?: { ownerId?: string } | null) {
  const gone = await mergedAwayEntity(ctx, orgId, object, id);
  if (!gone) return;
  if (access) {
    const own = await view(ctx, orgId, gone._id, GET_FOLD_CAP, new Map(), true);
    const ledgerOwner = own?.meta.ownerId?.factId ? { ...(own.values.ownerId ? { ownerId: String(own.values.ownerId) } : {}) } : null;
    const owner = ledgerOwner ?? (row ? (row.ownerId ? { ownerId: row.ownerId } : {}) : ownerScope(access, object, true) === null ? {} : null);
    if (!owner) throw new ConvexError(`${object === "account" ? "Account" : "Contact"} not found`);
    requireRowAccess(access, object, op, owner);
  }
  const ids = await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", gone._id)).take(50);
  const provider = object === "account" ? ID.recordAccount : ID.recordContact;
  throw new ConvexError(mergedAwayMessage(ctx.db.normalizeId("canonEntities", id) ? ids.find((x) => x.provider === provider)?.externalId ?? gone.projectionId : id));
}

/**
 * A person's edit of a company or person in this one transaction (docs/object-contract.md W1 to W6): the only way a
 * person's edit of one is written. The projector writes the values back to the register row; with no record service,
 * the fake client lays the stream over the row it reads (records.ts convexFakeStore). A row nobody has worked is
 * promoted by the edit: its stream starts from the row the action read (`row.snapshot`, lib/canon/partyLedger.ts
 * promotingSeed), then takes the edit, both here. A row the register links to a stream the record's id does not name
 * yet (a person a CRM sync created) is written on that stream (`row.stream`).
 *
 * Refused before the record is looked at, so a missing, a hidden and a hidden and merged record answer alike: a field
 * nobody edits (partyFieldErrors, a person's triage `status` among them), a handed-over field the record service's
 * projector does not own yet (handoverRefusal), and, through objects.write, which reads no register row, any write by a
 * role that sees only some records. Then a record merged away is refused (refuseMergedAway), and the caller is judged by
 * the record's owner: its stream's, else the row's. A write that needs the row and came without it (registerRowNeeded)
 * is refused (rowRequired), and so is a lookup's verdict alone on a person nobody worked, which the register keeps
 * (records.ts writeLookup). A history too large to convert in one transaction takes the edit into `facts` only and
 * answers `deferred` (`rowChecked` callers only), so the action writes the register row directly (records.ts
 * writeDeferred). A handed-over field is dated after every value the stream holds for it (handedOverDates).
 */
async function writeParty(
  ctx: MutationCtx, who: PartyWriter, object: Party, args: WriteArgs, admitted: ReadonlySet<string>, opts: PartyWriteOpts = {}, rowChecked = false,
): Promise<AccountWriteResult | DeferredWrite> {
  const { orgId, userId, access } = who;
  const id = args.id ?? args.streamId;
  if (!id) throw new ConvexError(`Add ${PARTY_NOUN[object]} with records.upsert`);
  if (args.sourceKind && args.sourceKind !== "user") throw new ConvexError("source applies to ledger objects, not companies and people");
  const patch = args.values as RecordPatch;
  const fields = Object.keys(patch);
  if (access) {
    requireRowAccess(access, object, "edit", null);
    refuseLockedWrite(access, object, fields);
    // objects.write reads no register row, so it cannot judge such a role on a record whose owner only the row knows,
    // and any answer it gave about one would tell a record the caller may not see from one that does not exist.
    if (!rowChecked && ownerScope(access, object, true) !== null) throw new ConvexError(`Your role edits ${PARTY_NOUN[object]} through objects.writeScoped`);
  }
  const unknown = partyFieldErrors(object, fields);
  if (unknown.length) return { status: "invalid", errors: unknown };
  const handover = handoverRefusal(object, fields, opts.handedOver);
  if (handover) throw new ConvexError(handover);
  await refuseMergedAway(ctx, orgId, access, object, id, "edit", opts.row ?? null);
  const resolved = await partyStream(ctx, orgId, object, id);
  // A stream id that is none of this workspace's answers as a hidden record does (requireRowAccess), so the two can't be told apart.
  if (!resolved && ctx.db.normalizeId("canonEntities", id)) throw new ConvexError(`${object === "account" ? "Account" : "Contact"} not found`);
  const registerId = resolved?.recordId ?? id;
  const { row } = opts;
  // The stream Convex names the record by, else the one the register row links it to.
  const linked = resolved?.streamId ?? (row?.stream ? (await registerStream(ctx, orgId, object, row.stream)) ?? null : null);
  const stores = partyStores(ctx);
  const now = linked ? await standing(stores, orgId, object, linked) : null;
  if (access) {
    // The owner the caller is judged by: the stream's, else the register row's as the action read it. A role that sees
    // every record is judged the same whoever owns one. Judged before anything that depends on the record, so a record
    // the caller may not see answers as one that does not exist, whatever the patch.
    const owner = ledgerOwnerRow(now) ?? (row ? (row.ownerId ? { ownerId: row.ownerId } : {}) : ownerScope(access, object, true) === null ? {} : null);
    if (!owner) throw rowRequired(object);
    requireRowAccess(access, object, "edit", owner);
  }
  if (!now) {
    // A record with no entries yet: the write promotes it, starting its stream from the row. A lookup's verdict alone
    // (a miss) promotes nothing: the register keeps it (docs/object-contract.md W4, R3).
    const promotes = !opts.found || args.expectedVersion !== undefined || fields.some((field) => isLedgerEditField(object, field) && !isHandedOver(object, field));
    if (!promotes) throw keptByRegister();
    if (!linked && !row?.snapshot) throw rowRequired(object);
  }
  const key = args.idempotencyKey ?? `objects.write:${userId}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  // A row with no stream starts from the row the action read; a linked one is found by its stream.
  const edit = { orgId, object, recordId: registerId, idempotencyKey: key, ...(linked ? { streamId: linked } : { snapshot: row!.snapshot! }) };
  const checked = await checkRecordEditIn(ctx, {
    ...edit, patch, ...(access ? { references: { userId, admitted: [...admitted] } } : {}), ...(opts.found ? { found: true } : {}),
  });
  const errors = [...(checked.unnamed ?? []), ...checked.refused];
  if (errors.length) return { status: "invalid", errors };
  const { result, rejected, entityId } = await saveRecordEditIn(ctx, {
    ...edit, userId, personal: who.personal, patch: checked.patch, ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
    ...(opts.found ? { found: opts.found } : {}), ...(opts.automation ? { automation: opts.automation } : {}), ...(opts.expect ? { expect: opts.expect } : {}), ...(opts.evidence !== undefined ? { evidence: opts.evidence } : {}),
  });
  if (result.status === "deferred") {
    // A history too large to convert here (docs/object-contract.md Appendix D): the edit went to `facts` only. objects.write
    // cannot send the register row the rest, so it undoes that; a field `facts` could not take fails the edit whole.
    if (!rowChecked) throw new ConvexError(`This ${object === "account" ? "company" : "person"}'s history is too large to edit here; save it with objects.writeScoped. Nothing was written.`);
    if (rejected.length) throw new ConvexError(`Not saved: ${rejected.map((e) => e.message).join("; ")}`);
    return { status: "deferred", id: registerId, streamId: entityId, key };
  }
  if (result.status === "invalid") return { status: "invalid", errors: result.errors };
  if (rejected.length || result.status === "proposed") throw new ConvexError(`Not saved: ${rejected.map((e) => e.message).join("; ") || result.status}`);
  if (result.status === "conflict") return { status: "conflict", id: registerId, streamId: entityId, version: result.version, expectedVersion: result.expectedVersion };
  if (object === "account" && ("status" in patch || "ownerId" in patch)) await markOnboardingStep(ctx, orgId, "triage_tam");
  return result.status === "applied"
    ? { status: "applied", id: registerId, streamId: entityId, version: result.version, shard: result.shard, seq: result.seq }
    : { status: "unchanged", id: registerId, streamId: entityId, version: result.version };
}

export async function writeAs(ctx: MutationCtx, args: WriteArgs, admitted: ReadonlySet<string>, party: PartyWriteOpts = {}, rowChecked = false): Promise<SaveResult | AccountWriteResult | DeferredWrite> {
  if (isParty(args.object)) {
    const user = await requireUser(ctx);
    const access = await requireWriteAccess(ctx, user);
    return writeParty(ctx, { orgId: user.orgId, userId: user._id, access, personal: !!ctx.auth && !(await agentClientOf(ctx)) }, args.object, args, admitted, party, rowChecked);
  }
  if (Object.keys(partyOpts(party)).length) throw new ConvexError("found, handedOver, row and expect apply to companies and people");
  if (args.id !== undefined) throw new ConvexError("id names a company or person; pass streamId");
  const user = await requireUser(ctx);
  requireEditable(args.object);
  if (args.streamId && args.idempotencyKey !== undefined) throw new ConvexError("idempotencyKey applies to creates");
  refuseConversionFields(args.object, args.values);
  const access = await requireWriteAccess(ctx, user);
  await requireWritable(ctx, user, access, args.object, args.streamId ? "edit" : "create", args.streamId, args.values);
  if (args.streamId) await refuseUnreadWords(ctx, user.orgId, access, args.object, args.streamId, args.values, admitted);
  if (args.object === "deal") {
    if (!args.streamId) throw new ConvexError("Create deals with deals.create");
    if (args.sourceKind && args.sourceKind !== "user") throw new ConvexError("Agents propose deal values through the fact gate");
    return saveDealAsCaller(ctx, user, args.streamId, args.values, args.expectedVersion, undefined, admitted, undefined, true);
  }
  const opts: SaveOpts = { ...args, references: admitted, byHand: true };
  if (args.streamId) {
    const cmd: SaveCommand = { op: "update", streamId: args.streamId, values: args.values, ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}) };
    return saveAsCaller(ctx, user, args.object, cmd, opts);
  }
  const { idempotencyKey, ...request } = args;
  return createOnce(ctx, { orgId: user.orgId, userId: user._id }, idempotencyKey, { op: "objects.write", ...request },
    () => saveAsCaller(ctx, user, args.object, { op: "create", values: args.values }, opts), createdOrProposed);
}

/**
 * A write judged by Convex alone: it reads no register row, so a company or person nobody has worked, and any company
 * or person written by a role that sees only some of them, is refused. The record page, the API and the MCP tools call
 * writeScoped, which reads the row first when the write needs it.
 */
export const write = mutation({
  args: writeArgs,
  returns: writeResult,
  handler: async (ctx, args) => {
    const out = await writeAs(ctx, args, new Set());
    if (out.status === "deferred") throw new ConvexError("objects.write cannot answer a deferred write");
    return out;
  },
});

/** objects.write for objects.writeScoped and the lookups: references admitted, and the register row read when registerRowNeeded named it. */
export const writeAdmitted = internalMutation({
  args: { ...writeArgs, ...partyWriteOpts, admitted: v.array(v.string()) },
  returns: v.union(writeResult, deferredWrite),
  handler: (ctx, { admitted, found, handedOver, row, expect, ...args }) => writeAs(ctx, args, new Set(admitted), partyOpts({ found, handedOver, row, expect }), true),
});

const partyObjectArg = v.union(v.literal("account"), v.literal("contact"));
const partyWriteResult = v.union(accountWriteResult, v.object({ status: v.literal("invalid"), errors: writeError }), deferredWrite);

/** A member's access in a workspace, for a write an action makes for them: refused when they are no longer one. */
async function memberAccess(ctx: QueryCtx, orgId: Id<"organizations">, userId: Id<"users">): Promise<Access> {
  const access = (await principalAccess(ctx, orgId, [userId]))?.[0];
  if (!access) throw new ConvexError("You are no longer a member of this workspace");
  return access;
}

/**
 * A company's or person's edit an action makes for a member (records.editRecord): a bulk edit, an approved proposal,
 * research's enrichment, a lead conversion. Their access is read here, in the transaction that writes, so it is
 * their role and the record's owner as they stand now. `unchecked`: the action checked what it needed itself (lead
 * conversion, on the records it creates), so no role, row, field or reference check runs.
 */
export const writeFor = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), object: partyObjectArg, id: v.string(), values: inputValues,
    idempotencyKey: v.string(), expectedVersion: v.optional(v.number()), admitted: v.array(v.string()), unchecked: v.optional(v.boolean()),
    evidence: v.optional(v.string()), automation: v.optional(automationMarkArg), nightly: v.optional(nightlyTarget()), ...partyWriteOpts,
  },
  returns: partyWriteResult,
  handler: async (ctx, { orgId, userId, unchecked, admitted, found, handedOver, row, expect, evidence, automation, nightly, ...args }) => {
    const access = await memberAccess(ctx, orgId, userId);
    if (nightly) {
      if (args.object !== "contact" || typeof args.values.email !== "string") throw new ConvexError("Missing email.");
      await commitNightlyEmail(ctx, orgId, userId, args.id, nightly, args.values.email, args.idempotencyKey);
    }
    const result = await writeParty(ctx, { orgId, userId, access: unchecked ? null : access }, args.object, args, new Set(admitted), { ...partyOpts({ found, handedOver, row, expect, evidence }), ...(automation ? { automation } : {}) }, true);
    if (nightly) {
      const saved = result.status === "applied" && await view(ctx, orgId, result.streamId as Id<"canonEntities">, GET_FOLD_CAP, new Map(), true);
      if (!saved || !saved.complete || saved.values.email !== args.values.email || saved.values.emailStatus !== "valid" || typeof args.values.email !== "string") {
        throw new ConvexError("The verified email could not be saved.");
      }
    }
    return result;
  },
});

/** A job change transfers the profile only if both edits still apply and both resolve as intended. */
export const transferJobProfile = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), ref: v.string(), callId: v.id("providerCalls"),
    from: v.string(), to: v.string(), oldRow: registerRead, newRow: registerRead, profile: v.string(), note: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const { orgId, userId } = a;
    const who = { orgId, userId, access: await memberAccess(ctx, orgId, userId) };
    await transferJobProfileIn(ctx, who, a);
    return null;
  },
});

export async function transferJobProfileIn(ctx: MutationCtx, who: PartyWriter, a: {
  ref: string; from: string; to: string; oldRow: RegisterRead; newRow: RegisterRead; profile: string; note: string;
} & ({ callId: Id<"providerCalls"> } | { departure: string; handedOver?: boolean })) {
  const { orgId, userId } = who;
  const handedOver = "departure" in a ? a.handedOver : undefined;
  const key = linkedinKey(a.profile, "contact");
  if (!key) throw new ConvexError("This contact needs a valid LinkedIn profile.");
  const transfer = `job-transfer:${key}:${a.ref}`;
  const old = await writeParty(ctx, who, "contact", {
    object: "contact", id: a.from, values: { linkedinUrl: null, ...("departure" in a ? { "custom.job_change": a.departure } : {}) }, idempotencyKey: transfer,
  }, new Set(), { row: a.oldRow, expect: { linkedinUrl: a.profile }, handedOver }, true);
  if (old.status !== "applied") throw new ConvexError("The previous contact changed. The profile was not moved.");
  const next = await writeParty(ctx, who, "contact", {
    object: "contact", id: a.to, values: { linkedinUrl: a.profile, "custom.job_change": a.note }, idempotencyKey: `${a.ref}:joined`,
  }, new Set(), { row: a.newRow, expect: { linkedinUrl: null }, handedOver,
      found: "callId" in a ? { provider: "leadmagic", callId: a.callId } : undefined }, true);
  const stores = partyStores(ctx);
  if (next.status !== "applied" || old.streamId === next.streamId ||
      (await standing(stores, orgId, "contact", old.streamId))?.values.linkedinUrl !== null ||
      (await standing(stores, orgId, "contact", next.streamId))?.values.linkedinUrl !== a.profile) {
    throw new ConvexError("The profile could not move. Both contacts kept their original profiles.");
  }
  // A later fill releases the clear. Retire earlier copies of this profile, or a higher-ranked
  // CRM or import candidate would then win over the new profile.
  const field = (await stores.objects.getHotRow(old.streamId))?.fields.linkedinUrl;
  if (field) {
    const candidates = field.candidates.filter((c) => typeof c.value !== "string" || linkedinKey(c.value, "contact") !== key);
    if (candidates.length !== field.candidates.length) {
      const def = await stores.defWith(orgId, "contact", {});
      const fieldId = def.byApiName.get("linkedinUrl")!.fieldId;
      const retired = await save(stores.objects, {
        orgId, def, now: Date.now(), actor: { kind: "user", id: userId }, source: { kind: "import", ref: transfer },
      }, { op: "revert", streamId: old.streamId, mergeId: transfer, fields: [{ fieldId, fold: { ...field, candidates } }] });
      if (retired.status !== "applied") throw new ConvexError("The previous contact changed. The profile was not moved.");
    }
  }
}

/**
 * For each id, the register row its write must read first (registerRowNeeded, null for none), in one query for a whole
 * selection, and the member's access as it stands now (null when `unchecked`): the one access an action's edit uses for
 * the references it admits, as objects.writeFor reads it again in the transaction.
 */
export const rowsNeeded = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), object: partyObjectArg, ids: v.array(v.string()), unchecked: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ needs: Array<string | null>; access: Access | null }> => {
    const access = args.unchecked ? null : await memberAccess(ctx, args.orgId, args.userId);
    const needs: Array<string | null> = [];
    for (const id of args.ids) needs.push(await registerRowNeeded(ctx, args.orgId, access, args.object, id));
    return { needs, access };
  },
});

/**
 * What objects.writeScoped reads before it writes, in one query: the caller (records.callerContext), and for a company
 * or person the register row the write must read first (registerRowNeeded), so a worked record's write makes no more
 * calls than it did before W5.
 */
export const writeTarget = internalQuery({
  args: { object: partyObjectArg, id: v.string() },
  handler: async (ctx, args): Promise<{ caller: ActionCaller | null; rowId: string | null }> => {
    const caller = await callerOf(ctx);
    if (!caller) return { caller, rowId: null };
    return { caller, rowId: await registerRowNeeded(ctx, caller.orgId as Id<"organizations">, caller.access, args.object, args.id) };
  },
});

/**
 * Archive or restore a company or person (records.bulkRegister) in one transaction: a `lifecycle` entry on its stream,
 * a row nobody worked promoted first from `row` (lib/canon/partyLedger.ts writeRecordLifecycle). The member's role and
 * the record's owner are read here, as they stand when it writes: the stream's owner, else the register row's.
 */
export const lifecycleFor = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), object: partyObjectArg, id: v.string(), op: v.union(v.literal("delete"), v.literal("restore")),
    row: v.optional(registerRead), expectedVersion: v.optional(v.number()),
  },
  handler: async (ctx, a): Promise<{ status: string; message?: string; version?: number; expectedVersion?: number }> => {
    const access = await memberAccess(ctx, a.orgId, a.userId);
    requireRowAccess(access, a.object, "delete", null);
    await refuseMergedAway(ctx, a.orgId, access, a.object, a.id, "delete", a.row ?? null);
    const resolved = await partyStream(ctx, a.orgId, a.object, a.id);
    // A stream id that is none of this workspace's answers as a hidden record does (requireRowAccess), so the two can't be told apart.
    if (!resolved) throw new ConvexError(`${a.object === "account" ? "Account" : "Contact"} not found`);
    const linked = resolved.streamId ?? (a.row?.stream ? (await registerStream(ctx, a.orgId, a.object, a.row.stream)) ?? null : null);
    const now = linked ? await standing(partyStores(ctx), a.orgId, a.object, linked) : null;
    const owner = ledgerOwnerRow(now) ?? (a.row ? (a.row.ownerId ? { ownerId: a.row.ownerId } : {}) : ownerScope(access, a.object, true) === null ? {} : null);
    // Judged before the row's absence is: a record the member may not see answers "not found" whatever it is.
    if (!owner) throw rowRequired(a.object);
    requireRowAccess(access, a.object, "delete", owner);
    if (!linked && !a.row?.snapshot) throw rowRequired(a.object);
    return saveRecordLifecycleIn(ctx, {
      orgId: a.orgId, userId: a.userId, object: a.object, recordId: resolved.recordId, op: a.op,
      ...(linked ? { streamId: linked } : { snapshot: a.row!.snapshot! }), ...(a.expectedVersion !== undefined ? { expectedVersion: a.expectedVersion } : {}),
    });
  },
});

/**
 * objects.write with the companies and people its values name admitted through the caller's scoped client, and a
 * company's or person's register row read first when the write must be judged by it (writeTarget). What needs no
 * record is refused before the row is read: whatever the record, a caller refused there is refused alike, so the read
 * never tells them whether an id they may not see exists or was worked.
 */
export const writeScoped = action({
  args: writeArgs,
  returns: writeResult,
  handler: async (ctx, args): Promise<SaveResult | AccountWriteResult> => {
    const id = args.id ?? args.streamId;
    // A company or person: the caller and the register row the write needs read, in one query.
    const target = isParty(args.object) && id ? await ctx.runQuery(internal.objects.writeTarget, { object: args.object, id }) : null;
    return writeAsCaller(ctx, target ? admitCaller(target.caller) : await requireCaller(ctx), args, target);
  },
});

/** writeScoped once its caller is known. `target`: the company or person it edits, with the register row to read first. */
async function writeAsCaller(ctx: ActionCtx, caller: ActionCaller, args: WriteArgs & { values: Infer<typeof inputValues> }, target: { rowId: string | null } | null): Promise<SaveResult | AccountWriteResult> {
  const fields = Object.keys(args.values);
  let handedOver: boolean | undefined;
  if (target) {
    const object = args.object as Party;
    if (args.sourceKind && args.sourceKind !== "user") throw new ConvexError("source applies to ledger objects, not companies and people");
    requireRowAccess(caller.access, object, "edit", null);
    refuseLockedWrite(caller.access, object, fields);
    const unknown = partyFieldErrors(object, fields);
    if (unknown.length) return { status: "invalid", errors: unknown };
    handedOver = await handedOverFor(clientFor(ctx), object, fields);
    const handover = handoverRefusal(object, fields, handedOver);
    if (handover) throw new ConvexError(handover);
  }
  const client = callerClient(ctx, caller);
  const admitted = [...await admitRegisterIds(client, caller.orgId, args.values), ...await admitWords(client, caller.orgId, args.object, args.streamId ? [args.streamId] : [], fields)];
  // Read whole: the mutation judges the caller by it.
  const row = target?.rowId ? await registerRowOf(clientFor(ctx), caller.orgId, args.object as Party, target.rowId) : undefined;
  const id = args.id ?? args.streamId;
  const saved = await handingOver(ctx, caller, { object: args.object, ids: id ? [id] : [], values: args.values, tell: true });
  const wrote = await ctx.runMutation(internal.objects.writeAdmitted, { ...args, admitted, ...(handedOver !== undefined ? { handedOver } : {}), ...(row ? { row } : {}) });
  const out = wrote.status === "deferred" ? await writeDeferred(ctx, { orgId: caller.orgId, userId: caller.userId }, args.object as Party, wrote, args.values as RecordPatch) : wrote;
  if (id && out.status === "applied") await saved([id]);
  return out;
}

/** `id` names the record a `record` method runs on, `ids` the records a `records` method runs on; an `object` method takes neither. */
const callArgs = { object: v.string(), id: v.optional(v.string()), ids: v.optional(v.array(v.string())), method: v.string(), args: v.optional(v.record(v.string(), v.any())), idempotencyKey: v.optional(v.string()) };
type CallRequest = { object: string; id?: string; ids?: string[]; method: string; args?: Record<string, unknown>; idempotencyKey?: string };
type Invalid = Extract<MethodResult, { status: "invalid" }>;
const errorList = v.array(v.object({ field: v.optional(v.string()), message: v.string() }));
const invalidResult = v.object({ status: v.literal("invalid"), id: v.optional(v.string()), errors: errorList });
const jobKind = v.union(...JOB_KINDS.map((kind) => v.literal(kind)));
const methodResult = v.union(
  v.object({ status: v.union(v.literal("applied"), v.literal("unchanged")), id: v.optional(v.string()), version: v.optional(v.number()), created: v.optional(v.object({ object: v.string(), id: v.string() })), value: v.optional(v.any()) }),
  invalidResult,
  v.object({ status: v.literal("conflict"), id: v.optional(v.string()), version: v.optional(v.number()), errors: errorList, value: v.optional(v.any()) }),
  v.object({ status: v.literal("started"), id: v.string(), job: v.object({ id: v.string(), kind: jobKind }) }),
  v.object({ status: v.literal("done"), id: v.optional(v.string()), value: v.any() }),
);

function requireMethod(object: string, name: string): Method {
  const method = methodOf(object, name);
  if (!method) throw new ConvexError(`${object} has no method ${name}; objects.describe lists its methods`);
  return method;
}

const REF_OBJECT = { companies: "account", people: "contact" } as const;
const stringsIn = (value: unknown): string[] =>
  typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(stringsIn) : value && typeof value === "object" ? Object.values(value).flatMap(stringsIn) : [];
type CallableMethod = NonNullable<ReturnType<typeof callableMethodOf>>;
const argsDecl = (method: CallableMethod): ObjectValidator => method.decl.args ?? { type: "object", value: {} };

/** The records a call runs on: its `id`, or its `ids`; none for a method on the object. */
const targetsOf = (call: CallRequest) => (call.id !== undefined ? [call.id] : call.ids ?? []);

/** Refuse a call whose `id` or `ids` do not fit its method's target. */
function requireTarget(method: CallableMethod, call: CallRequest) {
  const { target } = method.decl;
  if (target === "record" && (call.id === undefined || call.ids !== undefined)) throw new ConvexError(`${method.key} runs on one record: pass its id`);
  if (target === "records" && (call.id !== undefined || !call.ids?.length)) throw new ConvexError(`${method.key} runs on several records: pass their ids`);
  if (target === "object" && (call.id !== undefined || call.ids !== undefined)) throw new ConvexError(`${method.key} runs on the object: pass no id`);
}

/** The company and person ids a call names: its targets, its declared refs, and its field `values` (trimmed, as admitRegisterIds reads them). */
const registerIdsOf = (method: CallableMethod, call: CallRequest) => [
  ...targetsOf(call),
  ...refsIn(call.args ?? {}, argsDecl(method)).filter((r) => isRecordRef(r.ref.to)).map((r) => r.id),
  ...stringsIn(call.args?.values),
].map((id) => id.trim()).filter((id) => /^(acc|con)_/.test(id));

async function seenDeals(ctx: QueryCtx, user: Caller, access: Access, ids: readonly string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  for (const id of new Set(ids)) {
    const deal = await dealOfStream(ctx, user.orgId, id);
    if (deal && dealVisible(access, deal)) seen.add(id);
  }
  return seen;
}

/**
 * The member admitMethod judges: in a "view as" preview, the member previewed, so `describe` answers as their role
 * would. A member who left the workspace holds no capabilities.
 */
export async function methodMember(ctx: QueryCtx, user: Caller & { capabilities?: readonly string[] }, access: Access): Promise<MethodCaller["member"]> {
  if (!access.preview) return user;
  return (await memberInOrg(ctx, access.preview.asUserId as Id<"users">, user.orgId)) ?? { role: access.role, capabilities: [] };
}

export async function partyRegisterId(ctx: QueryCtx, orgId: Id<"organizations">, object: "account" | "contact", id: string): Promise<string | null> {
  if (targetObjectOf(id) === object) return id;
  const named = ctx.db.normalizeId("canonEntities", id);
  if (!named) return null;
  const entity = await ctx.db.get(named);
  if (!entity || entity.orgId !== orgId || entity.entityType !== object) return null;
  const ids = await ctx.db.query("canonExternalIds").withIndex("by_entityId", (q) => q.eq("entityId", named)).take(50);
  const provider = object === "account" ? ID.recordAccount : ID.recordContact;
  const expectedTable = object === "account" ? "recordAccounts" : "recordContacts";
  return ids.find((x) => x.provider === provider)?.externalId ?? (entity.projectionTable === expectedTable ? entity.projectionId : null);
}

/** Resolve a company's or person's stream id to its public register id (docs/object-contract.md, D6). */
export const resolvePartyTarget = internalQuery({
  args: { object: v.union(v.literal("account"), v.literal("contact")), id: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { object, id }) => {
    const user = await getCurrentUser(ctx);
    return user ? partyRegisterId(ctx, user.orgId, object, id) : null;
  },
});

export async function partyOwnerOf(ctx: QueryCtx, orgId: Id<"organizations">, object: "account" | "contact", id: string): Promise<string | null> {
  const streamId = await registerStreamOf(ctx, orgId, object, id);
  if (!streamId) return null;
  const record = await view(ctx, orgId, streamId, GET_FOLD_CAP, new Map(), true);
  return record?.complete && typeof record.values.ownerId === "string" ? record.values.ownerId : null;
}

/**
 * A lead's or a custom object's record by its stream id, as activityTargets.logAs reads a target: one of that object
 * in the workspace, which the caller sees. A custom object's must also be active.
 */
async function ledgerRecordOf(ctx: QueryCtx, user: Caller, access: Access, object: string, id: string, admitted: ReadonlySet<string>): Promise<MethodRecord | null> {
  const streamId = ctx.db.normalizeId("canonEntities", id);
  const entity = streamId ? await ctx.db.get(streamId) : null;
  if (!entity || entity.orgId !== user.orgId || entity.entityType !== object) return null;
  if (isCustomObjectName(object)) {
    const row = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", user.orgId).eq("streamId", entity._id)).unique();
    if (row?.lifecycle.status !== "active") return null;
  }
  return { seen: await sightJudge(ctx, [access], admitted).entity(entity), ownerId: null };
}

const RECORD_OF: Record<MethodObject, (ctx: QueryCtx, user: Caller, access: Access, id: string, admitted: ReadonlySet<string>, object: string, needOwner: boolean) => Promise<MethodRecord | null>> = {
  deal: async (ctx, user, access, id) => {
    const deal = await dealOfStream(ctx, user.orgId, id);
    return deal && { seen: dealVisible(access, deal), ownerId: deal.primaryRepId ?? null };
  },
  account: async (ctx, user, _access, id, admitted, _object, needOwner) => (targetObjectOf(id) === "account" && admitted.has(id) ? { seen: true, ownerId: needOwner ? await partyOwnerOf(ctx, user.orgId, "account", id) : null } : null),
  contact: async (ctx, user, _access, id, admitted, _object, needOwner) => (targetObjectOf(id) === "contact" && admitted.has(id) ? { seen: true, ownerId: needOwner ? await partyOwnerOf(ctx, user.orgId, "contact", id) : null } : null),
  lead: (ctx, user, access, id, admitted) => ledgerRecordOf(ctx, user, access, "lead", id, admitted),
  offering: (ctx, user, access, id, admitted) => ledgerRecordOf(ctx, user, access, "offering", id, admitted),
  custom: async (ctx, user, access, id, admitted, object) => {
    const def = await loadOrgObject(ctx, user.orgId, object);
    return def && def.archivedAt === undefined ? ledgerRecordOf(ctx, user, access, object, id, admitted) : null;
  },
};

type Run = CallRequest & { args: Record<string, unknown> };
type AutomationMethodScope = { access: Access; automation: AutomationMark };
type Handler = (ctx: MutationCtx, user: Caller, call: Run, admitted: ReadonlySet<string>, scope?: AutomationMethodScope) => Promise<MethodResult>;

/** The record a `record` method runs on: requireTarget has checked the call names one. */
const recordOf = (call: CallRequest): string => {
  if (call.id === undefined) throw new ConvexError(`${call.object}.${call.method} runs on one record: pass its id`);
  return call.id;
};
const NO_KEY = "idempotencyKey applies to a method that creates a record";

const dealPeople = (op: "setRole" | "removeFromDeal"): Handler => async (ctx, user, call, _admitted, scope) => {
  if (call.idempotencyKey !== undefined) throw new ConvexError(NO_KEY);
  const { args } = call;
  const id = recordOf(call);
  const contactId = String(args.contactId);
  const result = await changeDealPeople(ctx, user.orgId, user._id, id, op === "setRole"
    ? { op, contactId, role: args.role as DealRole, ...(typeof args.reason === "string" && args.reason ? { reason: args.reason } : {}) }
    : { op, contactId }, undefined, scope?.access);
  return result.status === "invalid" ? { status: "invalid", id, errors: [{ message: result.message }] } : { status: result.status, id };
};

const logActivity: Handler = async (ctx, user, call, admitted, scope) => {
  const { object, args, idempotencyKey } = call;
  const id = recordOf(call);
  const kind = args.kind as ActivityObject;
  const also = (key: string, target: string) => ((args[key] as string[] | undefined) ?? []).map((otherId) => ({ object: target, id: otherId }));
  const targets = [{ object, id }, ...also("accounts", "account"), ...also("contacts", "contact"), ...also("deals", "deal")];
  if (new Set(targets.map((t) => t.id)).size > ACTIVITY_TARGETS_MAX) return { status: "invalid", id, errors: [{ message: `An activity can be about at most ${ACTIVITY_TARGETS_MAX} records` }] };
  const result = await logAsCaller(ctx, user, { object: kind, values: args.values as Record<string, unknown>, targets, ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) }, admitted, scope);
  if (result.status === "invalid") return { status: "invalid", id, errors: result.errors.map(({ field, message }) => ({ field, message })) };
  if (result.status !== "applied") throw new ConvexError(`Logging the activity answered ${result.status}`);
  return { status: "applied", id, created: { object: kind, id: result.streamId } };
};

/** The stream ids a line-item method names, normalized; null when one names no record. */
function lineIds(ctx: MutationCtx, ids: readonly unknown[]): Array<Id<"canonEntities">> | null {
  const out = ids.map((id) => (typeof id === "string" ? ctx.db.normalizeId("canonEntities", id) : null));
  return out.every((id) => id !== null) ? out as Array<Id<"canonEntities">> : null;
}
type LineVersionArg = { id: string; version: number };
const linesConflict = (id: string, stale: { message: string; current: LineVersionArg[] }): MethodResult => ({ status: "conflict", id, errors: [{ message: stale.message }], value: { expected: stale.current } });

const replaceLineItems: Handler = async (ctx, user, call, _admitted, scope) => {
  if (call.idempotencyKey !== undefined) throw new ConvexError(NO_KEY);
  const id = recordOf(call);
  const expected = call.args.expected as LineVersionArg[];
  const lines = call.args.lines as Array<Omit<InputLine, "id" | "productId"> & { id?: string; productId: string }>;
  const deal = lineIds(ctx, [id]);
  const named = lineIds(ctx, [...expected.map((l) => l.id), ...lines.flatMap((l) => (l.id === undefined ? [] : [l.id])), ...lines.map((l) => l.productId)]);
  if (!deal || !named) return { status: "invalid", id, errors: [{ message: "A line item or product id names no record" }] };
  const input = lines.map((l): InputLine => ({
    ...(l.id !== undefined ? { id: l.id as Id<"canonEntities"> } : {}), ...(l.version !== undefined ? { version: l.version } : {}),
    productId: l.productId as Id<"canonEntities">, quantity: l.quantity, unitPrice: l.unitPrice, totalPrice: l.totalPrice,
  }));
  const stale = await replaceLines(ctx, user, deal[0], expected, input, scope);
  if (stale) return linesConflict(id, stale);
  // The versions the next change of these lines must name.
  const now = await currentLines(ctx, user.orgId, deal[0]);
  return { status: "applied", id, value: { expected: now.map((l) => ({ id: l.streamId, version: l.version })) } };
};

const applyLineItemsAmount: Handler = async (ctx, user, call, _admitted, scope) => {
  if (call.idempotencyKey !== undefined) throw new ConvexError(NO_KEY);
  const id = recordOf(call);
  const expected = call.args.expected as LineVersionArg[];
  const deal = lineIds(ctx, [id]);
  if (!deal || !lineIds(ctx, expected.map((l) => l.id))) return { status: "invalid", id, errors: [{ message: "A line item id names no record" }] };
  const result = await amountFromLines(ctx, user, deal[0], Number(call.args.expectedVersion), expected, scope);
  if ("message" in result) return linesConflict(id, result);
  switch (result.status) {
    case "conflict": return { status: "conflict", id, version: result.version, errors: [{ field: "expectedVersion", message: `The deal changed: it is at version ${result.version}, not ${result.expectedVersion}` }] };
    case "invalid": return { status: "invalid", id, errors: result.errors.map(({ field, message }) => ({ field, message })) };
    case "applied": case "unchanged": return { status: result.status, id, version: result.version };
    case "proposed": throw new ConvexError("Setting the amount answered proposed");
  }
};

/** A method run in an action, as the caller callScoped admitted. */
type AutomationJobPrincipal = { orgId: Id<"organizations">; userId: Id<"users">; mark: AutomationMark; maxCredits?: number };
type Runner = (ctx: ActionCtx, call: Run, caller: ActionCaller, automation?: AutomationJobPrincipal) => Promise<MethodResult>;
const party = (call: Run) => call.object as Party;

/**
 * The methods that run in an action after admitAction admits them: each job, and each read or write whose function is
 * an action. Every other method runs in one mutation, in callAs.
 */
type InAction = JobMethodKey | "deal.roles" | "account.dealRoles" | "account.findPeopleStatus" | "account.findBuyersCheck" | "account.findBuyers" | "contact.reach" | "contact.findWays" | `${Exclude<MethodObject, "offering">}.activities`
  | `${Party}.${"related" | "duplicates" | "previewMerge" | "dismissDuplicates" | "merge" | "undoMerge"}`
  | `deal.${"duplicates" | "dismissDuplicates" | "merge" | "undoMerge"}`
  | "contact.setAutomaticMerges" | "contact.linkAccount" | "contact.unlinkAccount" | "contact.makePrimaryAccount" | "account.setParent";
const related: Runner = async (ctx, call) => ({ status: "done", id: recordOf(call), value: await ctx.runAction(api.associations.related, { object: party(call), id: recordOf(call) }) });
const duplicates: Runner = async (ctx, call) => ({ status: "done", value: await ctx.runAction(api.duplicates.list, { object: party(call) }) });
const previewMerge: Runner = async (ctx, call) => ({ status: "done", value: await ctx.runAction(api.recordMerges.preview, { object: party(call), ids: call.ids ?? [] }) });
const dismissDuplicates: Runner = async (ctx, call) => {
  await ctx.runAction(api.duplicates.dismiss, { object: party(call), ids: call.ids ?? [] });
  return { status: "applied" };
};

/**
 * A change to links between people and companies, through the action's own helper (associations.changeAs): both ends
 * read again as the caller sees them, and an answer at commit. An invalid change answers invalid, as setRole does.
 */
const edges = (command: (id: string, args: Record<string, unknown>) => EdgeChange): Runner => async (ctx, call, caller) => {
  const id = recordOf(call);
  const result = await changeAs(ctx, caller, command(id, call.args));
  return result.status === "invalid" ? { status: "invalid", id, errors: [{ message: result.message }] } : { status: result.status, id };
};
const personCompany = (op: "link" | "unlink" | "makePrimary") => edges((id, args) =>
  ({ op, fromId: id, toId: String(args.accountId), ...(op === "link" && args.primary === true ? { primary: true } : {}) }) as EdgeChange);

/** A merge into the record the call names, by recordMerges' own helper; its answer carries the mergeId undoMerge takes. */
const merge: Runner = async (ctx, call, caller) => {
  const id = recordOf(call);
  const value = await mergeAs(ctx, caller, { object: party(call), survivorId: id, loserIds: call.args.loserIds as string[], picks: (call.args.picks ?? {}) as Record<string, string> });
  return { status: "applied", id, value };
};
/** Undo a merge into the record the call names: a merge into another record reads as missing, as one the caller cannot see does. */
const undoMerge: Runner = async (ctx, call, caller) => {
  const id = recordOf(call);
  const mergeId = String(call.args.mergeId);
  const into: { object: string; survivorId: string } | null = await ctx.runQuery(internal.recordMerges.survivorOf, { orgId: caller.orgId as Id<"organizations">, mergeId });
  if (!into || into.object !== call.object || into.survivorId !== id) throw new ConvexError("Merge not found");
  return { status: "applied", id, value: await undoAs(ctx, caller, mergeId) };
};
const activities: Runner = async (ctx, call, caller) => ({ status: "done", id: recordOf(call), value: await activitiesForRecord(ctx, caller, call.object, recordOf(call)) });

const METHOD_HANDLERS: Record<Exclude<MethodKey, InAction>, Handler> = {
  "deal.setRole": dealPeople("setRole"),
  "deal.removeRole": dealPeople("removeFromDeal"),
  "deal.replaceLineItems": replaceLineItems,
  "deal.applyLineItemsAmount": applyLineItemsAmount,
  "account.logActivity": logActivity,
  "contact.logActivity": logActivity,
  "deal.logActivity": logActivity,
  "lead.logActivity": logActivity,
  "custom.logActivity": logActivity,
  "offering.fillFromResearch": async (ctx, user, call) => {
    if (call.idempotencyKey !== undefined) throw new ConvexError(NO_KEY);
    return fillFromResearch(ctx, user);
  },
};

const ACTION_RUNNERS: Record<InAction, Runner> = {
  "account.findPeople": async (ctx, call, caller, automation) => {
    const id = recordOf(call);
    const cap = peopleCapCredits();
    if (!(typeof call.args.maxCredits === "number" && call.args.maxCredits >= cap)) return { status: "invalid", id, errors: [{ field: "maxCredits", message: `Finding people reserves up to ${cap} credits: show the person that, and pass maxCredits of at least ${cap} once they agree` }] };
    const args = { accountId: id, ...(typeof call.args.icpId === "string" ? { icpId: call.args.icpId } : {}) };
    const runId: Id<"companyPeopleRuns"> = automation
      ? await startPeopleAs(ctx, caller, args, { orgId: automation.orgId, userId: automation.userId, maxCredits: call.args.maxCredits })
      : await ctx.runAction(api.companyPeople.start, args);
    return { status: "started", id, job: { id: runId, kind: "companyPeople" } };
  },
  "deal.regenerateState": async (ctx, call, _caller, automation) => {
    const id = recordOf(call);
    const out: { started: boolean; connected: boolean } = automation
      ? await ctx.runAction(internal.dealStateActions.regenerateFor, { orgId: automation.orgId, userId: automation.userId, streamId: id })
      : await ctx.runAction(api.dealStateActions.regenerate, { streamId: id });
    if (automation) {
      if (!out.connected) throw new ConvexError("The rule's approver needs to connect ChatGPT to regenerate deal state");
      return { status: "done", id, value: out };
    }
    return out.connected ? { status: "started", id, job: { id, kind: "dealState" } } : { status: "done", id, value: out };
  },
  "offering.refreshFromWebsite": (ctx, call, caller, automation) => ctx.runAction(internal.marketActions.refreshOffering, {
    id: recordOf(call),
    orgId: caller.orgId as Id<"organizations">,
    userId: caller.userId as Id<"users">,
    overwrite: call.args.overwrite === true,
    ...(automation ? { automation: automation.mark } : {}),
  }),
  "contact.findEmail": async (ctx, call, caller, automation) => {
    const args = { accountId: String(call.args.accountId), contactId: recordOf(call) };
    if (automation && !validMethodCredits(automation.maxCredits)) throw new ConvexError("The lookup needs an approved credit cap");
    const value = automation
      ? await findEmailAs(ctx, caller, args, { maxCredits: automation.maxCredits!, mark: automation.mark })
      : await ctx.runAction(api.records.findEmail, args);
    return { status: "done", id: args.contactId, value };
  },
  "contact.findPhone": async (ctx, call, caller, automation) => {
    const args = { accountId: String(call.args.accountId), contactId: recordOf(call) };
    if (automation && !validMethodCredits(automation.maxCredits)) throw new ConvexError("The lookup needs an approved credit cap");
    const value = automation
      ? await findPhoneAs(ctx, caller, args, { maxCredits: automation.maxCredits!, mark: automation.mark })
      : await ctx.runAction(api.records.findPhone, args);
    return { status: "done", id: args.contactId, value };
  },
  "contact.reach": async (ctx, call) => ({ status: "done", id: recordOf(call), value: await ctx.runAction(api.reach.forPerson, { contactId: recordOf(call) }) }),
  "contact.findWays": async (ctx, call) => ({ status: "applied", value: await ctx.runAction(api.reach.look, { contactIds: call.ids ?? [] }) }),
  "deal.roles": async (ctx, call) => ({ status: "done", id: recordOf(call), value: await ctx.runAction(api.dealCommittee.forDeal, { streamId: recordOf(call) }) }),
  "account.findPeopleStatus": async (ctx, call) => ({ status: "done", id: recordOf(call), value: await ctx.runAction(api.companyPeople.read, { accountId: recordOf(call) }) }),
  "account.findBuyersCheck": async (ctx, call) => ({ status: "done", value: await ctx.runAction(api.addRecords.chosenAccounts, { accountIds: call.ids ?? [] }) }),
  "account.findBuyers": async (ctx, call) => {
    const { levels = [], departments = [], titles = [], icpId } = call.args as { levels?: string[]; departments?: string[]; titles?: string[]; icpId?: string };
    const named = levels.length + departments.length + titles.length > 0;
    if (named && icpId) return { status: "invalid", errors: [{ field: "icpId", message: "Name the roles to find or an ICP, not both" }] };
    const value = await ctx.runAction(api.addRecords.startBuyers, { accountIds: call.ids ?? [], ...(named ? { persona: { levels, departments, titles } } : icpId ? { icpKey: icpId } : {}) });
    return { status: "applied", value };
  },
  "account.dealRoles": async (ctx, call) => ({
    status: "done", id: recordOf(call),
    value: await ctx.runAction(api.dealCommittee.forCompany, {
      companyId: recordOf(call), ...(typeof call.args.domain === "string" ? { domain: call.args.domain } : {}), ...(typeof call.args.stream === "string" ? { stream: call.args.stream } : {}),
    }),
  }),
  "account.related": related,
  "contact.related": related,
  "account.duplicates": duplicates,
  "contact.duplicates": duplicates,
  "contact.setAutomaticMerges": async (ctx, call) => {
    await ctx.runMutation(api.nightlyMerges.setEnabled, { enabled: call.args.enabled as boolean });
    return { status: "applied" };
  },
  "account.previewMerge": previewMerge,
  "contact.previewMerge": previewMerge,
  "account.dismissDuplicates": dismissDuplicates,
  "contact.dismissDuplicates": dismissDuplicates,
  "contact.linkAccount": personCompany("link"),
  "contact.unlinkAccount": personCompany("unlink"),
  "contact.makePrimaryAccount": personCompany("makePrimary"),
  "account.setParent": edges((id, args) => ({ op: "setParent", accountId: id, parentId: typeof args.parentId === "string" ? args.parentId : null })),
  "account.merge": merge,
  "contact.merge": merge,
  "account.undoMerge": undoMerge,
  "contact.undoMerge": undoMerge,
  "deal.duplicates": async (ctx) => ({ status: "done", value: await ctx.runAction(api.dealTwins.list, {}) }),
  "deal.dismissDuplicates": async (ctx, call) => {
    const [own, twin] = call.ids ?? [];
    await ctx.runAction(api.dealTwins.dismiss, { pairs: [{ own, twin }] });
    return { status: "applied" };
  },
  "deal.merge": async (ctx, call) => {
    const id = recordOf(call), [twin, ...more] = call.args.loserIds as string[];
    if (more.length) return { status: "invalid", id, errors: [{ field: "loserIds", message: "Name one deal: the CRM's copy of this one" }] };
    const { joined: [done], failed } = await ctx.runAction(api.dealTwins.join, { pairs: [{ own: id, twin }] });
    return done ? { status: "applied", id, value: { mergeId: done.mergeId, survivorId: id } } : { status: "invalid", id, errors: failed.map((f) => ({ message: f.reason })) };
  },
  "deal.undoMerge": undoMerge,
  "account.activities": activities,
  "contact.activities": activities,
  "deal.activities": activities,
  "lead.activities": activities,
  "custom.activities": activities,
};
const inAction = (method: Method) => Object.hasOwn(ACTION_RUNNERS, method.key);

/** What a rule can call, before it has a record id. */
export function automationMethodProblem(method: Method, args: Record<string, unknown> = {}): string | null {
  const { decl } = method;
  if (decl.target !== "record" || decl.kind !== "write" || decl.agent !== "allowed") return "Automations can call only agent-allowed write methods on one record";
  if (decl.latency === "job" && inAction(method)) return null;
  if (inAction(method) || isParty(method.object) || method.key === "deal.setRole") return `${method.key} requires an action or register admission and cannot run in an automation step`;
  const call = { object: method.object, method: method.name, args };
  if (registerIdsOf(method, call).length || refsIn(args, argsDecl(method)).some(({ ref }) => isRecordRef(ref.to))) {
    return `${method.key} cannot name companies or people in an automation step`;
  }
  return null;
}

export function automationMethodArgs(method: Method) {
  const declared = argsDecl(method);
  if (method.key === "account.findPeople") {
    return { ...declared, value: { ...declared.value, maxCredits: { ...declared.value.maxCredits!, optional: true } } };
  }
  if (method.of === "contact" && method.decl.latency === "job") {
    return { ...declared, value: { ...declared.value, accountId: { ...declared.value.accountId!, optional: true } } };
  }
  return declared;
}

export function automationMethodCost(method: Method, maxCredits?: number): string | null {
  if (method.decl.latency !== "job" || !method.decl.cost) return null;
  const cap = method.decl.automationCredits && maxCredits !== undefined ? ` (up to ${maxCredits} credits per run)` : "";
  const budget = method.key === "contact.findEmail" ? ` Automation uses Canon’s hosted lookup and needs a cap of at least ${EMAIL_LOOKUP_CREDIT_CAP} credits before searching.`
    : method.key === "contact.findPhone" ? ` Automation needs a cap of at least ${PHONE_LOOKUP_CREDIT_CAP} credits before searching.`
    : method.key === "account.findPeople" ? ` The current reservation is ${peopleCapCredits()} credits.` : "";
  return `${method.decl.label}${cap}. ${method.decl.cost}${budget}`;
}

export function checkAutomationMethod(object: string, name: string, args: Record<string, unknown>, caller: MethodCaller, maxCredits?: number): Method {
  const method = requireMethod(object, name);
  const problem = automationMethodProblem(method, args) ?? admitMethod(caller, method);
  if (problem) throw new ConvexError(problem);
  if (method.decl.automationCredits) {
    if (!validMethodCredits(maxCredits)) throw new ConvexError(`Set maxCredits to a whole number from 1 to ${MAX_METHOD_CREDITS}. ${method.decl.cost}`);
    if (method.key === "account.findPeople" && args.maxCredits !== undefined && (!Number.isInteger(args.maxCredits) || Number(args.maxCredits) < 1 || Number(args.maxCredits) > maxCredits)) {
      throw new ConvexError(`args.maxCredits must be a positive whole number within the step's maxCredits. ${method.decl.cost}`);
    }
  } else if (maxCredits !== undefined) throw new ConvexError("This method does not use a workspace credit cap");
  const errors = valueProblems(args, automationMethodArgs(method), "args", (ref, id) =>
    ref.to === "deals" ? Boolean(id.trim()) : method.decl.latency === "job" && ref.to === "companies" && targetObjectOf(id) === "account");
  if (errors.length) throw new ConvexError(errors.join("; "));
  return method;
}

export async function requireAutomationJobRecord(ctx: QueryCtx, user: Caller, access: Access, method: Pick<Method, "object" | "of" | "decl"> & Partial<Method>, streamId: Id<"canonEntities">): Promise<string> {
  if (!(await recordVisibleTo(ctx, access, user.orgId, streamId))) throw new ConvexError("Record not found");
  const caller = { access, member: user, agent: "automation" };
  const { object } = method;
  const register = isParty(object);
  const id = register ? await partyRegisterId(ctx, user.orgId, object, streamId) : streamId;
  if (!id) throw new ConvexError("Record not found");
  // The ledger sight above admits this stream. Register jobs also check the live scoped register before they run.
  const denied = admitRecord(caller, method, await RECORD_OF[method.of](ctx, user, access, id, new Set(register ? [id] : []), method.object, method.decl.access.row === "owner"));
  if (denied) throw new ConvexError(denied);
  return id;
}

/** Run the same admission and handler as objects.call, with the rule approver's current access. */
export async function callAutomationMethod(ctx: MutationCtx, user: Caller, scope: AutomationMethodScope, call: CallRequest): Promise<MethodResult> {
  checkAutomationMethod(call.object, call.method, call.args ?? {}, { access: scope.access, member: user, agent: "automation" });
  return callAs(ctx, call, null, { user, scope });
}

type Admitted = { user: Caller; method: Method; args: Record<string, unknown>; seen: ReadonlySet<string> };

const methodCaller = async (ctx: QueryCtx, user: Caller, access: Access): Promise<MethodCaller> => ({ access, member: await methodMember(ctx, user, access), agent: await agentClientOf(ctx) });

/** admitMethod before callScoped reads anything: a role the method refuses is refused without a record read. */
export const admitRole = internalQuery({
  args: { object: v.string(), method: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { object, method }): Promise<string | null> => {
    const user = await requireUser(ctx);
    const access = await accessFor(ctx, user);
    if (parseRuleMethodName(method) !== null) return admitManualRuleMethod({ access }, object);
    if (parseApiMethodName(method) !== null) {
      // An API source's method is its own declaration (lib/objects/methods.ts apiSourceMethod): its fields must be writable.
      const source = await sourceOfMethod(ctx, user.orgId, object, method);
      if (!source) throw new ConvexError(`${object} has no method ${method}; objects.describe lists its methods`);
      return admitMethod(await methodCaller(ctx, user, access), { object, decl: apiSourceMethod(source) });
    }
    return admitMethod(await methodCaller(ctx, user, access), requireMethod(object, method));
  },
});

async function admitCall(ctx: QueryCtx, call: CallRequest, admitted: ReadonlySet<string> | null, as?: { user: Caller; scope: Pick<AutomationMethodScope, "access"> }): Promise<Admitted | Invalid> {
  const user = as?.user ?? await requireUser(ctx);
  const method = requireMethod(call.object, call.method);
  requireTarget(method, call);
  if (admitted === null && registerIdsOf(method, call).length) throw new ConvexError("This call names a company or person: run it with objects.callScoped");
  const access = as?.scope.access ?? await accessFor(ctx, user);
  const caller = as ? { access, member: user, agent: "automation" } : await methodCaller(ctx, user, access);
  const seen = admitted ?? new Set<string>();
  let refused = admitMethod(caller, method);
  // Each record the method runs on must pass, one it does not see reading as missing; a method on the object has none.
  for (const id of targetsOf(call)) refused ??= admitRecord(caller, method, await RECORD_OF[method.of](ctx, user, access, id, seen, method.object, method.decl.access.row === "owner"));
  if (refused) throw new ConvexError(refused);
  // A company or person merged a moment ago still lists in the register: a method on it never runs on its survivor.
  if (method.of === "account" || method.of === "contact") {
    const gone = await mergedAway(ctx, user.orgId, method.of, targetsOf(call));
    if (gone.length) throw new ConvexError(mergedAwayMessage(gone[0]!));
  }
  const args = call.args ?? {};
  const deals = await seenDeals(ctx, user, access, refsIn(args, argsDecl(method)).filter((r) => r.ref.to === "deals").map((r) => r.id));
  const problems = valueProblems(args, argsDecl(method), "args", (ref, id) => ref.to === "deals" ? deals.has(id) : isRecordRef(ref.to) && targetObjectOf(id) === REF_OBJECT[ref.to] && seen.has(id));
  if (problems.length) return { status: "invalid", ...(call.id !== undefined ? { id: call.id } : {}), errors: problems.map((message) => ({ message })) };
  return { user, method, args, seen };
}

async function callAs(ctx: MutationCtx, call: CallRequest, admitted: ReadonlySet<string> | null, as?: { user: Caller; scope: AutomationMethodScope }): Promise<MethodResult> {
  const method = callableMethodOf(call.object, call.method) ?? requireMethod(call.object, call.method);
  if ("ruleId" in method) {
    requireTarget(method, call);
    if (call.idempotencyKey !== undefined) throw new ConvexError(`${method.key} takes no idempotencyKey`);
    const problems = valueProblems(call.args ?? {}, argsDecl(method), "args", () => false);
    if (problems.length) return { status: "invalid", id: call.id!, errors: problems.map((message) => ({ message })) };
    const { publicId, started } = await runManualRuleOnRecord(ctx, method.ruleId, call.id!, { object: call.object, admitted });
    return "refused" in started
      ? { status: "invalid", id: publicId, errors: [{ message: started.refused }] }
      : { status: "started", id: publicId, job: { id: started.runId, kind: "automationRun" } };
  }
  if ("apiSourceId" in method || inAction(method)) throw new ConvexError(`${method.key} runs in an action: call it with objects.callScoped`);
  const run = await admitCall(ctx, call, admitted, as);
  if ("status" in run) return run;
  return METHOD_HANDLERS[run.method.key as Exclude<MethodKey, InAction>](ctx, run.user, { ...call, args: run.args }, run.seen, as?.scope);
}

/** Run a method that names no company or person, in one mutation. */
export const call = mutation({
  args: callArgs,
  returns: methodResult,
  handler: (ctx, args) => callAs(ctx, args, null),
});

export const callAdmitted = internalMutation({
  args: { ...callArgs, admitted: v.array(v.string()) },
  returns: methodResult,
  handler: (ctx, { admitted, ...args }) => callAs(ctx, args, new Set(admitted)),
});

/** admitCall for a method that runs in an action, as the signed-in caller, before its action runs: null when admitted. */
export const admitAction = internalQuery({
  args: { ...callArgs, admitted: v.array(v.string()) },
  returns: v.union(v.null(), invalidResult),
  handler: async (ctx, { admitted, ...call }): Promise<Invalid | null> => {
    const run = await admitCall(ctx, call, new Set(admitted));
    return "status" in run ? run : null;
  },
});

export type AutomationJob = AutomationJobPrincipal & { object: string; method: string; id: string; args: Record<string, unknown> };

export const admitAutomationJob = internalQuery({
  args: { ...callArgs, orgId: v.id("organizations"), userId: v.id("users"), maxCredits: v.optional(v.number()), admitted: v.array(v.string()) },
  handler: async (ctx, { orgId, userId, maxCredits, admitted, ...call }): Promise<Invalid | ActionCaller> => {
    const user = await memberInOrg(ctx, userId, orgId);
    const access = user ? (await principalAccess(ctx, orgId, [userId]))?.[0] : undefined;
    if (!user || !access) throw new ConvexError("The rule's approver is no longer a workspace member");
    checkAutomationMethod(call.object, call.method, call.args ?? {}, { access, member: user, agent: "automation" }, maxCredits);
    const run = await admitCall(ctx, call, new Set(admitted), { user, scope: { access } });
    if ("status" in run) return run;
    return { orgId, userId, name: user.name, role: user.role, access, ...(user.capabilities ? { capabilities: user.capabilities } : {}) };
  },
});

export async function runAutomationJob(ctx: ActionCtx, job: AutomationJob): Promise<string> {
  // An API source's method: its own admission and call (apiSources.ts), marked as the rule's write.
  if (parseApiMethodName(job.method) !== null) return runApiAutomationJob(ctx, job);
  const { orgId, userId, maxCredits, mark, ...request } = job;
  const caller: ActionCaller | null = await ctx.runQuery(internal.dealPlays.principalCaller, { orgId, userId });
  if (!caller) throw new ConvexError("The rule's approver is no longer a workspace member");
  const method = checkAutomationMethod(job.object, job.method, job.args, { access: caller.access, member: caller, agent: "automation" }, maxCredits);
  if (method.decl.latency !== "job") throw new ConvexError("This method does not start a background job");
  const client = principalClient(ctx, orgId, [caller.access]);
  const args = { ...request.args };
  if (method.key === "account.findPeople") args.maxCredits ??= maxCredits;
  if (method.of === "contact" && args.accountId === undefined) {
    const contact = await client.getContact(orgId, job.id);
    if (!contact) throw new ConvexError("Record not found");
    if (!contact.accountId) throw new ConvexError("This person has no primary company");
    args.accountId = contact.accountId;
  }
  const call = { ...request, args };
  const ids = registerIdsOf(method, call);
  const admitted = [
    ...await visibleIds(client, orgId, "account", ids.filter((id) => targetObjectOf(id) === "account")),
    ...await visibleIds(client, orgId, "contact", ids.filter((id) => targetObjectOf(id) === "contact")),
  ];
  const current = await ctx.runQuery(internal.objects.admitAutomationJob, { ...call, orgId, userId, ...(maxCredits !== undefined ? { maxCredits } : {}), admitted });
  if ("status" in current) throw new ConvexError(current.errors.map((error) => error.message).join("; "));
  const result = await ACTION_RUNNERS[method.key as JobMethodKey](ctx, call, current, { orgId, userId, mark, ...(maxCredits !== undefined ? { maxCredits } : {}) });
  if (result.status === "started") return `Started ${method.decl.label} (job ${result.job.id})`;
  if (result.status !== "done") throw new ConvexError(result.status === "invalid" ? result.errors.map((e) => e.message).join("; ") : `${method.decl.label} answered ${result.status}`);
  if (method.key === "deal.regenerateState") return (result.value as { started: boolean }).started ? "Started deal state regeneration" : "Deal state regeneration already running";
  if (method.key === "offering.refreshFromWebsite") {
    const refresh = result.value as { connected: boolean; status?: string };
    if (!refresh.connected) throw new ConvexError("The rule's approver needs to connect ChatGPT to read the website");
    return refresh.status === "found" ? "Updated the offering from its website" : "The website refresh left the offering unchanged";
  }
  const outcome = result.value as { status: string; message?: string };
  if (outcome.status === "limit_reached") throw new ConvexError(outcome.message ?? "Lookup limit reached");
  const noun = method.key === "contact.findEmail" ? "work email" : "phone number";
  if (outcome.status === "found") return `Found ${noun}`;
  if (outcome.status === "not_found") return `No ${noun} found`;
  if (outcome.status === "already_has_email" || outcome.status === "already_has_phone") return `Already has ${noun}`;
  throw new ConvexError("Lookup returned an unknown result");
}

/**
 * Run any method: the companies and people it names are admitted through the caller's scoped client. Then one
 * mutation runs it, or admitAction admits it and its action runs. A read method runs while an admin
 * views as a member, as the functions it wraps do.
 */
export const callScoped = action({
  args: { ...callArgs, ...rehearseArg },
  returns: methodResult,
  handler: async (real, { rehearse, ...args }): Promise<MethodResult> => {
    const ctx = rehearse ? rehearsalCtx(real) : real;
    const method = callableMethodOf(args.object, args.method) ?? requireMethod(args.object, args.method);
    const caller = await requireCaller(ctx, { read: method.decl.kind === "read" });
    const resolveParty = async (id: string) => isRegisterObject(method.object) && targetObjectOf(id) !== method.object
      ? (await ctx.runQuery(internal.objects.resolvePartyTarget, { object: method.object, id })) ?? id
      : id;
    const call = {
      ...args,
      ...(args.id !== undefined ? { id: await resolveParty(args.id.trim()) } : {}),
      ...(args.ids ? { ids: await Promise.all(args.ids.map((id) => resolveParty(id.trim()))) } : {}),
    };
    // An API source's method also takes `ids` for a list's selection: the same call on each record (runApiMethodOnMany).
    const many = "apiSourceId" in method && call.id === undefined && call.ids !== undefined;
    if (!many) requireTarget(method, call);
    const listed = many ? null : listProblems(method, call);
    if (listed) return listed;
    const role: string | null = await ctx.runQuery(internal.objects.admitRole, { object: call.object, method: call.method });
    if (role) throw new ConvexError(role);
    const ids = [...new Set(registerIdsOf(method, call))];
    const client = callerClient(ctx, caller);
    const of = (object: "account" | "contact") => ids.filter((id) => targetObjectOf(id) === object);
    const admitted = [...await visibleIds(client, caller.orgId, "account", of("account")), ...await visibleIds(client, caller.orgId, "contact", of("contact"))];
    if ("apiSourceId" in method) {
      if (call.idempotencyKey !== undefined) throw new ConvexError(`${method.key} takes no idempotencyKey`);
      const run = await admitApiRun(ctx, { as: "caller", orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, object: method.object, method: call.method });
      // The source itself can't be asked twice.
      if (rehearse) throw rehearsed();
      if (many) return runApiMethodOnMany(ctx, call.ids!, { ...run, caller });
      return runApiMethod(ctx, call.id!, { ...run, caller }, admitted);
    }
    if ("ruleId" in method || !inAction(method)) return ctx.runMutation(internal.objects.callAdmitted, { ...call, admitted });
    const invalid: Invalid | null = await ctx.runQuery(internal.objects.admitAction, { ...call, admitted });
    if (invalid) return invalid;
    // After admission, so a caller the method refuses is told that and not that the key is unwelcome.
    if (call.idempotencyKey !== undefined) throw new ConvexError(`${method.key} takes no idempotencyKey`);
    return ACTION_RUNNERS[method.key as InAction](ctx, { ...call, args: call.args ?? {} }, caller);
  },
});

const jobState = v.union(v.literal("running"), v.literal("done"), v.literal("failed"));
const jobDetail = v.optional(v.string());
const automationRunResult = v.object({
  ruleId: v.id("automationRules"),
  steps: v.array(v.object({ kind: v.string(), status: v.union(v.literal("pending"), v.literal("done"), v.literal("failed"), v.literal("skipped")) })),
});
type JobRead =
  | { kind: "automationRun"; id: string; state: "running" | "done" | "failed"; detail?: string; result: Infer<typeof automationRunResult> }
  | { kind: "companyPeople"; id: string; state: "running" | "done" | "failed"; detail?: string; result: { people: Doc<"companyPeopleRuns">["people"]; spentCredits: number } }
  | { kind: "dealState"; id: string; state: "running" | "done" | "failed"; detail?: string; result: { stateSummary: Infer<typeof stateSummaryValidator> | null; stateHidden: boolean } };

/**
 * A job a method started, read from the store it writes: a find-people run by its id, or a deal's latest state run by
 * the deal's stream id. A job on a record the caller does not see reads as not found, as its own reader answers.
 */
export const job = action({
  args: { kind: jobKind, id: v.string() },
  returns: v.union(
    v.object({ kind: v.literal("companyPeople"), id: v.string(), state: jobState, detail: jobDetail, result: v.object({ people: v.array(keptPerson), spentCredits: v.number() }) }),
    v.object({ kind: v.literal("dealState"), id: v.string(), state: jobState, detail: jobDetail, result: v.object({ stateSummary: v.union(stateSummaryValidator, v.null()), stateHidden: v.boolean() }) }),
    v.object({ kind: v.literal("automationRun"), id: v.string(), state: jobState, detail: jobDetail, result: automationRunResult }),
  ),
  handler: async (ctx, { kind, id }): Promise<JobRead> => {
    if (kind === "companyPeople") {
      const run = await readRun(ctx, id);
      if (!run) throw new ConvexError("Job not found");
      return { kind, id, state: run.status === "queued" ? "running" : run.status, ...(run.notes.length ? { detail: run.notes.join(" ") } : {}), result: { people: run.people, spentCredits: run.spentCredits } };
    }
    if (kind === "automationRun") {
      const run = await ctx.runQuery(internal.automations.manualRunFor, { id });
      if (!run) throw new ConvexError("Job not found");
      if (run.registerId && isRegisterObject(run.object)) {
        const caller = await requireCaller(ctx, { read: true });
        const seen = await visibleIds(callerClient(ctx, caller), caller.orgId, run.object, [run.registerId]);
        if (!seen.has(run.registerId)) throw new ConvexError("Job not found");
      }
      const state = run.status === "done" ? "done" : run.status === "failed" || run.status === "skipped" ? "failed" : "running";
      const detail = run.status === "skipped" ? "The rule stopped before finishing" : run.status === "failed" ? "The rule failed" : run.status === "waiting" ? "Waiting to resume" : undefined;
      return { kind, id, state, ...(detail ? { detail } : {}), result: { ruleId: run.ruleId, steps: run.steps } };
    }
    const read: { run: NonNullable<Doc<"dealPlays">["stateRun"]>; stateSummary: Infer<typeof stateSummaryValidator> | null; stateHidden: boolean } | null = await ctx.runQuery(internal.dealState.runFor, { streamId: id });
    const run = stateRunOf(read?.run, Date.now());
    if (!read || !run) throw new ConvexError("Job not found");
    return { kind, id, state: run.status, ...(run.error ? { detail: run.error } : {}), result: { stateSummary: read.stateSummary, stateHidden: read.stateHidden } };
  },
});

const lifecycleArgs = { object: objectValidator, streamId: v.id("canonEntities"), expectedVersion: v.optional(v.number()) };

export async function lifecycle(ctx: MutationCtx, args: { object: string; streamId: Id<"canonEntities">; expectedVersion?: number }, op: "delete" | "restore") {
  if (args.object !== "deal") requireGeneric(args.object);
  const user = await requireUser(ctx);
  await requireWritable(ctx, user, await requireWriteAccess(ctx, user), args.object, "delete", args.streamId);
  if (args.object === "deal") return archiveDealAsCaller(ctx, user, args.streamId, op, args.expectedVersion);
  return saveAsCaller(ctx, user, args.object, { op, streamId: args.streamId, expectedVersion: args.expectedVersion }, { byHand: true });
}

/** Archive or restore a deal, as deals are edited: by admins and managers. */
async function archiveDealAsCaller(ctx: MutationCtx, user: Caller, streamId: Id<"canonEntities">, op: "delete" | "restore", expectedVersion?: number): Promise<SaveResult> {
  if (!can(user, "deals.write")) throw new ConvexError(refusal("deals.write"));
  const entity = await ctx.db.get(streamId);
  const dealId = entity && entity.orgId === user.orgId && entity.projectionTable === "deals" ? ctx.db.normalizeId("deals", entity.projectionId) : null;
  const deal = dealId ? await ctx.db.get(dealId) : null;
  if (!deal) return { status: "invalid", errors: [{ field: "streamId", message: "Deal not found" }] };
  return saveDealLifecycle(ctx, deal, op, { userId: user._id }, expectedVersion);
}

export const remove = mutation({
  args: lifecycleArgs,
  returns: saveResult,
  handler: (ctx, args) => lifecycle(ctx, args, "delete"),
});

export const restore = mutation({
  args: lifecycleArgs,
  returns: saveResult,
  handler: (ctx, args) => lifecycle(ctx, args, "restore"),
});

/**
 * Save one change to up to BULK_MAX records of an object: set `values` on
 * each, delete them, or restore them. Each record gets its own result; a
 * record past the read budget comes back in `unprocessed` to resend.
 */
const bulkArgs = {
  object: editableValidator,
  op: v.union(v.literal("update"), v.literal("delete"), v.literal("restore")),
  streamIds: v.array(v.id("canonEntities")),
  values: v.optional(inputValues),
};
const bulkResult = v.object({
  results: v.array(v.object({ streamId: v.id("canonEntities"), result: saveResult })),
  unprocessed: v.array(v.id("canonEntities")),
});
type BulkResult = { results: Array<{ streamId: Id<"canonEntities">; result: SaveResult }>; unprocessed: Id<"canonEntities">[] };

/** A bulk change whose companies and people are judged by Convex alone, as objects.write; the list view calls bulkScoped. */
export const bulk = mutation({
  args: bulkArgs,
  returns: bulkResult,
  handler: (ctx, args) => bulkAs(ctx, args, new Set()),
});

export const bulkAdmitted = internalMutation({
  args: { ...bulkArgs, admitted: v.array(v.string()) },
  returns: bulkResult,
  handler: (ctx, { admitted, ...args }) => bulkAs(ctx, args, new Set(admitted)),
});

/** objects.bulk with the companies and people its values name admitted through the caller's scoped client. */
export const bulkScoped = action({
  args: { ...bulkArgs, ...rehearseArg },
  returns: bulkResult,
  handler: async (real, { rehearse, ...args }): Promise<BulkResult> => {
    const ctx = rehearse ? rehearsalCtx(real) : real;
    const caller = await requireCaller(ctx);
    const client = callerClient(ctx, caller);
    const admitted = [...await admitRegisterIds(client, caller.orgId, args.values ?? {}), ...await admitWords(client, caller.orgId, args.object, args.streamIds, Object.keys(args.values ?? {}))];
    return ctx.runMutation(internal.objects.bulkAdmitted, { ...args, admitted });
  },
});

async function bulkAs(
  ctx: MutationCtx, args: { object: string; op: "update" | "delete" | "restore"; streamIds: Id<"canonEntities">[]; values?: Record<string, unknown> }, admitted: ReadonlySet<string>,
): Promise<BulkResult> {
  {
    if (args.streamIds.length > BULK_MAX) throw new ConvexError(`Save at most ${BULK_MAX} records at a time`);
    if (args.object === "lineItem") throw new ConvexError("Change line items individually with expectedVersion, or from their deal's Products section");
    if (args.object === "deal" && args.op === "update" && Object.hasOwn(args.values ?? {}, "splitAllocations")) throw new ConvexError("Change credit splits on one deal with its expectedVersion");
    if (args.op === "update" && !args.values) throw new ConvexError("An update needs values");
    const user = await requireUser(ctx);
    requireEditable(args.object);
    refuseConversionFields(args.object, args.values);
    const access = await requireWriteAccess(ctx, user);
    const op = args.op === "update" ? "edit" : "delete";
    // Every record must be one the caller may change: the whole batch is refused otherwise, as a hidden record must not be touched.
    for (const streamId of new Set(args.streamIds)) {
      await requireWritable(ctx, user, access, args.object, op, streamId, args.values);
      if (args.op === "update") await refuseUnreadWords(ctx, user.orgId, access, args.object, streamId, args.values!, admitted);
    }
    if (args.object === "deal") {
      const results = [];
      const unprocessed = [];
      for (const streamId of new Set(args.streamIds)) {
        // Each changed field re-resolves from up to 200 facts: stop at the shared facts-read budget and hand the rest back.
        if (results.length > 0 && !partySyncHasBudget(ctx)) unprocessed.push(streamId);
        else results.push({ streamId, result: args.op === "update" ? await saveDealAsCaller(ctx, user, streamId, args.values!, undefined, undefined, admitted, undefined, true) : await archiveDealAsCaller(ctx, user, streamId, args.op) });
      }
      return { results, unprocessed };
    }
    if (args.op === "update") {
      const errors = await callerReferenceErrors(ctx, user, admitted, await loadDef(ctx, user.orgId, args.object), args.values!);
      if (errors.length) return { results: [...new Set(args.streamIds)].map((streamId) => ({ streamId, result: { status: "invalid" as const, errors } })), unprocessed: [] };
    }
    const reads = { entries: 0 };
    const change = args.op === "update" ? { op: "update" as const, values: args.values! } : { op: args.op };
    // Same budget as importBatch: a record without a hot row folds its stream.
    return saveBatch(convexObjectStore(ctx, reads), await userSaveContext(ctx, user, args.object), change, args.streamIds, () => reads.entries >= IMPORT_ENTRY_READ_BUDGET);
  }
}

const updateRowsArgs = {
  object: editableValidator,
  rows: v.array(v.object({ id: v.string(), values: inputValues, expectedVersion: v.optional(v.number()) })),
};
const rowAnswer = v.object({ status: v.string(), version: v.optional(v.number()), expectedVersion: v.optional(v.number()), errors: v.optional(writeError) });
const updateRowsResult = v.object({ results: v.array(v.object({ id: v.string(), result: rowAnswer })), unprocessed: v.array(v.string()) });
type RowAnswer = Infer<typeof rowAnswer>;
type RowsAnswer = Infer<typeof updateRowsResult>;

const answerOf = (r: SaveResult | AccountWriteResult): RowAnswer => r.status === "invalid" ? { status: r.status, errors: r.errors }
  : { status: r.status, version: r.version, ...(r.status === "conflict" ? { expectedVersion: r.expectedVersion } : {}) };

/**
 * Edit up to BULK_MAX records of one object, each with its own values and the version it was read at (canon_records
 * update_rows). Every row is judged as a single edit is (writeScoped): its record, fields, references and version, and a
 * row refused does not stop the others. `id` is a company's or person's register id, any other record's stream id.
 * Companies and people take one transaction each; other records share one.
 */
export const updateRowsScoped = action({
  args: updateRowsArgs,
  returns: updateRowsResult,
  handler: async (ctx, args): Promise<RowsAnswer> => {
    const { object, rows } = args;
    if (rows.length > BULK_MAX) throw new ConvexError(`Save at most ${BULK_MAX} records at a time`);
    if (new Set(rows.map((r) => r.id)).size !== rows.length) throw new ConvexError("Name each record once");
    const caller = await requireCaller(ctx);
    if (!isParty(object)) {
      // One lookup for the companies and people every row names: only ids matter, so the keys are the rows' own.
      const named = Object.fromEntries(rows.flatMap((r, i) => Object.entries(r.values).map(([field, value]) => [`${i}.${field}`, value])));
      const client = callerClient(ctx, caller);
      const admitted = [...await admitRegisterIds(client, caller.orgId, named),
        ...await admitWords(client, caller.orgId, object, rows.map((r) => r.id), rows.flatMap((r) => Object.keys(r.values)))];
      return ctx.runMutation(internal.objects.updateRowsAdmitted, { ...args, admitted });
    }
    const { needs } = await ctx.runQuery(internal.objects.rowsNeeded, { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, object, ids: rows.map((r) => r.id) });
    const results: RowsAnswer["results"] = [];
    for (const [i, row] of rows.entries()) {
      const result = await writeAsCaller(ctx, caller, { object, ...row, idempotencyKey: crypto.randomUUID() }, { rowId: needs[i] ?? null }).then(answerOf, (cause: unknown): RowAnswer => {
        if (cause instanceof ConvexError) return rowRefusal(cause);
        // Not a refusal: the record service or a transaction failed, maybe after the row was saved.
        console.error("update_rows: a row's save failed", cause);
        return { status: "invalid", errors: [{ field: "", message: "Canon could not tell whether this row was saved. Read it before sending it again", retryable: true }] };
      });
      results.push({ id: row.id, result });
    }
    return { results, unprocessed: [] };
  },
});

export const updateRowsAdmitted = internalMutation({
  args: { ...updateRowsArgs, admitted: v.array(v.string()) },
  returns: updateRowsResult,
  handler: async (ctx, { object, rows, admitted }): Promise<RowsAnswer> => {
    if (object === "lineItem") throw new ConvexError("Change line items individually with expectedVersion, or from their deal's Products section");
    const user = await requireUser(ctx);
    requireEditable(object);
    const access = await requireWriteAccess(ctx, user);
    await requireWritable(ctx, user, access, object, "edit");
    if (object === "deal" && !can(user, "deals.write")) throw new ConvexError(refusal("deals.write"));
    const references = new Set(admitted);
    const reads = { entries: 0 };
    const store = convexObjectStore(ctx, reads);
    const saveCtx = await userSaveContext(ctx, user, object);
    const defs = new Map([[object, saveCtx.def]]);

    /** Whether the caller sees this row's record. A hidden record and a missing one answer alike. */
    const sees = async (streamId: Id<"canonEntities">) => {
      if (object === "deal") {
        const deal = await dealOfStream(ctx, user.orgId, streamId);
        return deal !== null && dealVisible(access, deal);
      }
      const record = await view(ctx, user.orgId, streamId, GET_FOLD_CAP, defs);
      if (record && !record.hot) reads.entries += Math.min(record.version, GET_FOLD_CAP);
      return record !== null && record.object === object && recordVisible(ctx, access, record);
    };
    const saveRow = async ({ id, values, expectedVersion }: (typeof rows)[number]): Promise<RowAnswer> => {
      try {
        refuseConversionFields(object, values);
        refuseLockedWrite(access, object, Object.keys(values));
      } catch (cause) {
        return rowRefusal(cause);
      }
      const streamId = ctx.db.normalizeId("canonEntities", id);
      if (!streamId || !await sees(streamId)) return { status: "invalid", errors: [{ field: "id", message: "Record not found" }] };
      try {
        await refuseUnreadWords(ctx, user.orgId, access, object, streamId, values, references);
      } catch (cause) {
        return rowRefusal(cause);
      }
      if (object === "deal") {
        if (expectedVersion === undefined && Object.hasOwn(values, "splitAllocations")) return { status: "invalid", errors: [{ field: "expectedVersion", message: "A credit split edit needs its expectedVersion" }] };
        return answerOf(await saveDealAsCaller(ctx, user, streamId, values, expectedVersion, undefined, references, access));
      }
      const errors = await callerReferenceErrors(ctx, user, references, saveCtx.def, values, access);
      if (errors.length) return { status: "invalid", errors };
      return answerOf(await save(store, saveCtx, { op: "update", streamId, values, ...(expectedVersion !== undefined ? { expectedVersion } : {}) }));
    };

    const out: RowsAnswer = { results: [], unprocessed: [] };
    for (const row of rows) {
      const spent = reads.entries >= IMPORT_ENTRY_READ_BUDGET || (object === "deal" && !partySyncHasBudget(ctx));
      if (out.results.length > 0 && spent) {
        out.unprocessed.push(row.id);
        continue;
      }
      const result = await saveRow(row).catch((cause: unknown) => {
        // A save that throws may have written part of its row, so this call throws too: every row is undone.
        throw cause instanceof ConvexError && typeof cause.data === "string" ? new ConvexError(`${row.id}: ${cause.data}. No row was saved.`) : cause;
      });
      out.results.push({ id: row.id, result });
    }
    return out;
  },
});

/** Rows one `createMany` call creates: each is a ledger entry, and a CSV import sends them one call after another. */
export const CREATE_MANY_MAX = 25;

const createManyArgs = { object: v.string(), rows: v.array(inputValues) };

function requireCustomBatch(object: string, size: number) {
  if (!isCustomObjectName(object)) throw new ConvexError("Batch create is open to custom objects only");
  if (size > CREATE_MANY_MAX) throw new ConvexError(`Create at most ${CREATE_MANY_MAX} records at a time`);
}

/** Admit record-service references before writing a custom-object batch. */
export const createManyScoped = action({
  args: { ...createManyArgs, allowInvalidRows: v.optional(v.boolean()) },
  returns: v.array(saveResult),
  handler: async (ctx, args): Promise<SaveResult[]> => {
    requireCustomBatch(args.object, args.rows.length);
    const caller = await requireCaller(ctx);
    const client = callerClient(ctx, caller);
    const admitted = [];
    for (const values of args.rows) admitted.push(await admitRegisterIds(client, caller.orgId, values));
    return ctx.runMutation(internal.objects.createManyAdmitted, { ...args, admitted });
  },
});

export const createManyAdmitted = internalMutation({
  args: { ...createManyArgs, admitted: v.array(v.array(v.string())), allowInvalidRows: v.optional(v.boolean()) },
  returns: v.array(saveResult),
  handler: async (ctx, args): Promise<SaveResult[]> => {
    requireCustomBatch(args.object, args.rows.length);
    if (args.admitted.length !== args.rows.length) throw new ConvexError("Each row needs reference admission");
    const user = await requireUser(ctx);
    if (args.allowInvalidRows) return createBatchRows(ctx, user, args.object, args.rows, args.admitted);
    const access = await requireWriteAccess(ctx, user);
    const saveCtx = await userSaveContext(ctx, user, args.object);
    for (const [i, values] of args.rows.entries()) {
      await requireWritable(ctx, user, access, args.object, "create", undefined, values);
      const checked = coerce(saveCtx.def, values, { mode: "create", now: saveCtx.now });
      const errors = await callerReferenceErrors(ctx, user, new Set(args.admitted[i]), saveCtx.def, values);
      if (!checked.ok || errors.length) throw new ConvexError({ row: i, errors: [...(!checked.ok ? checked.errors : []), ...errors] });
    }
    const out: SaveResult[] = [];
    for (const [i, values] of args.rows.entries()) {
      const result = await writeAs(ctx, { object: args.object, values }, new Set(args.admitted[i]));
      // Unique constraints (including collisions within this batch) are judged by the shared writer.
      // Throwing rolls the whole transaction back rather than leaving a partial batch.
      if (result.status === "invalid" || result.status === "conflict") throw new ConvexError({ row: i, result });
      // Only a company or person is ever deferred, and a batch creates the org's own objects.
      if (result.status === "deferred") throw new ConvexError({ row: i, message: "Not created" });
      out.push(result);
    }
    return out;
  },
});

/**
 * Create up to CREATE_MANY_MAX records of a custom object in one call, for a CSV import: each row is checked against the
 * registry as a form save is, and a row that fails comes back `invalid` without stopping the others.
 */
export const createMany = mutation({
  args: { object: v.string(), rows: v.array(inputValues) },
  returns: v.array(saveResult),
  handler: async (ctx, args) => {
    if (!isCustomObjectName(args.object)) throw new ConvexError("CSV import is open to custom objects here; companies, people and deals import from their own pages");
    if (args.rows.length > CREATE_MANY_MAX) throw new ConvexError(`Create at most ${CREATE_MANY_MAX} records at a time`);
    const user = await requireUser(ctx);
    return createBatchRows(ctx, user, args.object, args.rows);
  },
});

async function createBatchRows(ctx: MutationCtx, user: Caller, object: string, rows: Record<string, unknown>[], admitted?: string[][]) {
  await requireWritable(ctx, user, await requireWriteAccess(ctx, user), object, "create", undefined, Object.assign({}, ...rows));
  const saveCtx = await userSaveContext(ctx, user, object);
  const store = convexObjectStore(ctx);
  const out: SaveResult[] = [];
  for (const [i, values] of rows.entries()) {
    const errors = await callerReferenceErrors(ctx, user, new Set(admitted?.[i]), saveCtx.def, values);
    out.push(errors.length ? { status: "invalid", errors } : await save(store, saveCtx, { op: "create", values }));
  }
  return out;
}

export async function view(ctx: QueryCtx, orgId: Id<"organizations">, streamId: Id<"canonEntities">, cap: number, defs: Map<string, ResolvedObjectDef>, includeParties = false) {
  const entity = await ctx.db.get(streamId);
  const object = !entity ? null : includeParties && (entity.entityType === "account" || entity.entityType === "contact") ? entity.entityType : Object.hasOwn(VIEWABLE_ENTITY_TYPES, entity.entityType) ? VIEWABLE_ENTITY_TYPES[entity.entityType] : isCustomObjectName(entity.entityType) ? entity.entityType : null;
  if (!entity || entity.orgId !== orgId || !object) return null;
  const record = await materialize(readStore(ctx), streamId, cap);
  if (!record) return null;
  let def = defs.get(object);
  if (!def) defs.set(object, (def = await loadDef(ctx, orgId, object)));
  const row = project(def, record.state);
  // A field the register still keeps (a contact's emailStatus) is read from the register row, not from here.
  if (object === "account" || object === "contact") {
    for (const f of def.fields.filter((f) => isRegisterKept(object, f.apiName))) {
      delete row.values[f.fieldId];
      delete row.meta[f.fieldId];
    }
  }
  // A deal's owner is its row's `primaryRepId` (lib/canon/dealLedger.ts); a CRM import sets it without a ledger fact.
  if (object === "deal" && entity.projectionTable === "deals") {
    const dealId = ctx.db.normalizeId("deals", entity.projectionId);
    const deal = dealId ? await ctx.db.get(dealId) : null;
    if ((row.values.ownerId ?? null) === null && deal?.primaryRepId) row.values.ownerId = deal.primaryRepId;
    if (!row.meta.splitAllocations?.factId && deal?.splitAllocations) row.values.splitAllocations = deal.splitAllocations.map((s) => ({ ...s, kind: s.kind ?? "revenue" }));
  }
  return {
    streamId, object, version: record.state.version, title: titleOf(def, row), values: toStored(row.values), meta: row.meta,
    lifecycle: record.state.lifecycle, createdAt: row.createdAt, updatedAt: row.updatedAt, hot: record.hot, complete: record.complete,
  };
}

/**
 * The record a write names, if the caller may `op` it: their role allows the
 * operation on the object and they see the record. Refuses otherwise, the
 * same way whether the record is hidden or missing, so a write cannot probe
 * for records the caller cannot see.
 */
export async function requireWritable(
  ctx: MutationCtx, user: Caller, access: Access, object: string, op: RecordOp, streamId?: Id<"canonEntities">, values?: Record<string, unknown>,
) {
  if (!may(access, object, op)) throw new ConvexError(`Your role cannot ${op} ${object} records`);
  // A field hidden or read-only for the caller's role is not set by them (CP14).
  if (values) refuseLockedWrite(access, object, Object.keys(values));
  if (!streamId) return;
  const record = await view(ctx, user.orgId, streamId, GET_FOLD_CAP, new Map());
  if (record && !(await recordVisible(ctx, access, record))) throw new ConvexError("Record not found");
}

/** The meetings a write must read the words of, admitted through the caller's scoped client for refuseUnreadWords. */
const admitWords = async (client: RecordClient, orgId: string, object: string, ids: readonly string[], fields: readonly string[]) =>
  object === "meeting" && fields.length ? [...(await meetingWordsSeen(client, orgId, ids)).values()].map((m) => m.key) : [];

/** The edges of one meeting that are judged. With more, whom it is about can't be told, so its words are withheld. */
const MEETING_LINKS_READ = 200;

/** What a meeting is linked to now, by its own fields and its edges, and what it says. Null for one that isn't there, or can't be read whole. */
export async function linkedMeeting(ctx: QueryCtx, orgId: Id<"organizations">, id: string, defs: Map<string, ResolvedObjectDef> = new Map()): Promise<{ links: string[]; says: MeetingSays } | null> {
  const streamId = ctx.db.normalizeId("canonEntities", id);
  const [meeting, edges] = await Promise.all([
    streamId && view(ctx, orgId, streamId, GET_FOLD_CAP, defs),
    ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", orgId).eq("association", "activity_target").eq("fromId", id)).take(MEETING_LINKS_READ + 1),
  ]);
  if (meeting?.object !== "meeting" || !meeting.complete || edges.length > MEETING_LINKS_READ) return null;
  const def = defs.get("meeting")!;
  const linked = linkFields(def).flatMap((f) => { const to = meeting.values[def.byApiName.get(f)!.fieldId]; return typeof to === "string" && to ? [to] : []; });
  return {
    links: [...new Set([...linked, ...edges.flatMap((e) => (e.active ? [e.toId] : []))])],
    says: { title: meeting.title, values: Object.fromEntries(MEETING_WORDS.map((f) => { const said = meeting.values[f]; return [f, typeof said === "string" ? said : null]; })) },
  };
}

/** The key a meeting's words are admitted by now (lib/meetingWords.ts meetingKey). */
export const meetingKeyNow = (ctx: QueryCtx, orgId: Id<"organizations">, id: string) => async (): Promise<string | null> => {
  const meeting = await linkedMeeting(ctx, orgId, id);
  return meeting && meetingKey(id, meeting.links);
};

/** Refuse to change what a meeting says, or who that is judged by, for a caller who may not have its words: they would write over them, or uncover them. */
async function refuseUnreadWords(ctx: QueryCtx, orgId: Id<"organizations">, access: Access, object: string, streamId: string, values: Record<string, unknown>, admitted: ReadonlySet<string>) {
  if (object !== "meeting" || !mayWithholdWords(access) || !touchesWords(Object.keys(values), linkFields(await loadDef(ctx, orgId, "meeting"))) || await wordsAdmitted(admitted, streamId, meetingKeyNow(ctx, orgId, streamId))) return;
  throw new ConvexError("Your role doesn't show all of this meeting, so its title, notes, location and who it is with can't be changed");
}

/**
 * Whether `access` sees a record by its stream (an automation rule's principal, convex/automations.ts): missing reads as
 * not seen. A worked company or person is judged by its owner on the ledger, which is theirs alone and which the record
 * service takes from it: the same owner scope a list pushes down.
 */
export async function recordVisibleTo(ctx: QueryCtx, access: Access, orgId: Id<"organizations">, streamId: Id<"canonEntities">): Promise<boolean> {
  const entity = await ctx.db.get(streamId);
  if (entity && (entity.entityType === "account" || entity.entityType === "contact")) {
    if (entity.orgId !== orgId) return false;
    const sight = await entitySight(ctx, [access], entity);
    if ("seen" in sight) return sight.seen;
    const hot = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).unique();
    if (hot) return canSeeRecord(access, entity.entityType, true, fromStored<Record<string, unknown>>(hot.values).ownerId ?? null);
    // Accounts and contacts are residency: "onDemand", so a worked stream may lack a hot row; fold it to judge ownership.
    const record = await view(ctx, orgId, streamId, GET_FOLD_CAP, new Map(), true);
    return record !== null && record.complete && Boolean(record.meta.ownerId?.factId) && canSeeRecord(access, entity.entityType, true, record.values.ownerId ?? null);
  }
  const record = await view(ctx, orgId, streamId, GET_FOLD_CAP, new Map());
  return record !== null && (await recordVisible(ctx, access, record));
}

/** A viewed record without the fields hidden from the caller's role (CP14): values and meta are keyed by fieldId, which is the apiName. */
function forCaller<R extends { object: string; values: Record<string, unknown>; meta: Record<string, unknown> }>(access: Access, record: R): R {
  return { ...record, ...(record.object === "lineItem" && hiddenFields(access, "lineItem").includes("name") ? { title: "" } : {}), values: withoutHidden(access, record.object, record.values), meta: withoutHidden(access, record.object, record.meta) };
}

/** forCaller for a query, which can't tell whether a role some records are hidden from may have a meeting's words (`withheld`): `objects.read` can. */
function forQuery(access: Access, record: Viewed) {
  const shown = forCaller(access, record);
  return record.object === "meeting" && mayWithholdWords(access) ? withoutWords(shown) : shown;
}

/** The slugs of the org's AI fields, whose `custom.<slug>` answers come from runs, not edits. */
async function aiFieldSlugs(ctx: QueryCtx, orgId: Id<"organizations">): Promise<Set<string>> {
  const agents = await ctx.db.query("researchAgents").withIndex("by_orgId_and_slug", (q) => q.eq("orgId", orgId)).take(50);
  return new Set(agents.map((a) => a.slug));
}

/** An object's definition for list views and record pages: its fields in order, and what the caller may do with its records there. */
export const describe = query({
  // `includeMethods: false` answers fields and permissions only, with `methods: []`, skipping the method lookups.
  args: { object: v.string(), includeMethods: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    const object = args.object;
    const withMethods = args.includeMethods !== false;
    const access = user ? await accessFor(ctx, user) : null;
    // Activities are a report-only object (lib/objects/reportSpec.ts): described for the report builder, never listed or edited.
    if (user && object === ACTIVITY_OBJECT) return { ...toStored(plainObjectDef(activityReportDef())), pages: false, register: false, readable: false, versionRequired: false, writable: false, canCreate: false, canDelete: false, readOnlyFields: [] as string[], methods: [] };
    if (!user || !isLedgerObjectName(object)) return null;
    const register = isRegisterObject(object);
    // An org's own object that does not exist, or is archived, is not there for pages, the API or the tools.
    const def = register ? await loadDef(ctx, user.orgId, object) : await loadOrgObject(ctx, user.orgId, object);
    if (!def || def.archivedAt !== undefined) return null;
    const member = access && withMethods ? await methodMember(ctx, user, access) : user;
    const agent = withMethods && methodsOf(object).some((m) => m.decl.agent === "human") ? await agentClientOf(ctx) : null;
    const described = describeObject({
      object, def, access, withheld: access ? (await metadataFields(ctx, user.orgId, access)).get(object) : undefined, dealsWrite: can(user, "deals.write"),
      member, agent, includeMethods: withMethods,
      // The ICP columns pick from the workspace's saved ICPs, by name.
      icpOptions: register ? (await readIcps(ctx, user.orgId)).map((i) => ({ value: i.key, label: i.name, active: true })) : [],
      aiSlugs: register ? await aiFieldSlugs(ctx, user.orgId) : new Set(),
    });
    if (!withMethods) return toStored(described);
    if (isAutomationObject(object)) {
      const caller = access && { access, member, agent };
      for (const rule of await activeManualRules(ctx, user.orgId, object)) {
        described.methods.push(describeRuleMethod(caller, object, rule));
      }
    }
    // An API source's method on the company or person object it fills (convex/apiSources.ts).
    for (const source of await enabledSources(ctx, user.orgId, object)) {
      described.methods.push(describeApiMethod(access && { access, member, agent }, object, source));
    }
    return toStored(described);
  },
});

/** One record: its hot row, else folded from its stream and marked `hot: false`. */
export const get = query({
  args: { streamId: v.id("canonEntities") },
  returns: v.union(recordView, v.null()),
  handler: async (ctx, args): Promise<Infer<typeof recordView> | null> => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const record = await view(ctx, user.orgId, args.streamId, GET_FOLD_CAP, new Map());
    // A record the caller's role does not see reads as missing (CP14).
    const access = await accessFor(ctx, user);
    return record && (await recordVisible(ctx, access, record)) ? forQuery(access, record) : null;
  },
});

export const splitMembers = query({
  args: { streamId: v.id("canonEntities") },
  returns: v.array(v.object({ _id: v.id("users"), name: v.string(), isActive: v.literal(true) })),
  handler: async (ctx, { streamId }) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const access = await accessFor(ctx, user);
    const record = await view(ctx, user.orgId, streamId, GET_FOLD_CAP, new Map());
    if (!record || record.object !== "deal" || hiddenFields(access, "deal").includes("splitAllocations") || !(await recordVisible(ctx, access, record))) return [];
    return (await workspaceMembers(ctx, user.orgId)).map((m) => ({ _id: m.id, name: m.name, isActive: true as const }));
  },
});

type Viewed = NonNullable<Awaited<ReturnType<typeof view>>>;

/**
 * What a company's or person's stream lays over its register row for the caller (docs/object-contract.md D7, W3): the
 * fields a person edits that the stream resolved, a cleared one included, without the fields hidden from their role.
 * A field the stream never resolved stays as the register has it, as the projector's write-back leaves it. Null when
 * the stream's owner puts the record out of the caller's sight. A stream that names no owner leaves its owner to the
 * register row: `admitted` says whether the caller's scoped client already admitted that row.
 */
function partyForCaller(access: Access, def: ResolvedObjectDef, record: Viewed, admitted: boolean): Viewed | null {
  const object = record.object as "account" | "contact";
  const seen = record.meta.ownerId?.factId ? canSeeRecord(access, object, true, record.values.ownerId ?? null) : admitted || ownerScope(access, object, true) === null;
  if (!seen) return null;
  const shown = forCaller(access, record);
  const values = ledgerEditValues(object, def, shown) as Viewed["values"];
  const meta = Object.fromEntries(Object.entries(shown.meta).filter(([field]) => Object.hasOwn(values, field))) as Viewed["meta"];
  return { ...shown, title: shown.meta[def.titleFieldId]?.factId ? shown.title : "", values, meta };
}

/**
 * The current rows for a page of ids (a list view's overlay). Ids outside the caller's org come back null. A company
 * or person answers what partyForCaller lays over its register row, its title empty when the stream never resolved
 * one, and null when its stream names no owner and the caller's role sees only some of them, or is longer than the
 * fold cap with no hot row.
 */
/**
 * What a paid lookup on a person (records.findEmail, records.findPhone) reads before it spends: the fields the
 * workspace denies a lookup (enrichment) among `fields`, the person's state on the ledger (`active`, or archived or
 * merged there while the register row still lists them), the stream's version, and the values of `fields` the stream
 * resolved. Read from the stream, not the register row, which trails the projector: a lookup a second click makes
 * right after the first finds what the first wrote. The stream is the one the row names (`stream`), else the one its
 * register id (`id`) names, since a person promoted onto the ledger has a stream before the row says so. The caller
 * must be able to edit the person as the stream's owner now stands, not only as the row last said: refused otherwise,
 * so nothing of the person is answered and nothing is spent. A person with no stream answers active at version 0.
 */
export const lookupTarget = internalQuery({
  args: { id: v.string(), stream: v.optional(v.string()), fields: v.array(v.string()), principal: v.optional(v.object({ orgId: v.id("organizations"), userId: v.id("users") })) },
  returns: v.object({
    denied: v.array(v.string()), status: v.string(), version: v.number(),
    values: v.record(v.string(), v.union(v.string(), v.null())), resolved: v.array(v.string()),
  }),
  handler: async (ctx, args) => {
    const user = args.principal ? await memberInOrg(ctx, args.principal.userId, args.principal.orgId) : await getCurrentUser(ctx);
    if (!user) throw new ConvexError("Not authenticated");
    const denied = lookupDenied("contact", Object.fromEntries(args.fields.map((f) => [f, null])), await orgOwnership(ctx, user.orgId)).map((e) => e.field);
    const none = { denied, status: "active", version: 0, values: {} as Record<string, string | null>, resolved: [] as string[] };
    const named = (args.stream ? ctx.db.normalizeId("canonEntities", args.stream) : null) ?? await registerStreamOf(ctx, user.orgId, "contact", args.id);
    if (!named) return none;
    const entity = await ctx.db.get(named);
    if (!entity || entity.orgId !== user.orgId || entity.entityType !== "contact") return none;
    const record = await view(ctx, user.orgId, named, GET_FOLD_CAP, new Map(), true);
    // The person as their own stream judges them, before anything else is answered: one merged away since the register
    // row was read, whose owner moved off the caller first, is "not found", not "merged" (refuseMergedAway's order).
    if (record?.complete && record.meta.ownerId?.factId) {
      const owner = typeof record.values.ownerId === "string" ? record.values.ownerId : undefined;
      requireRowAccess(args.principal ? await memberAccess(ctx, user.orgId, user._id) : await accessFor(ctx, user), "contact", "edit", owner ? { ownerId: owner } : {});
    }
    if ((await survivorOf(ctx, named)) !== named) return { ...none, status: "merged" };
    if (!record) return none;
    // A history longer than one read folds is not judged in part.
    if (!record.complete) return { ...none, status: "unreadable" };
    const resolved = args.fields.filter((f) => record.meta[f]?.factId);
    const values = Object.fromEntries(resolved.map((f) => [f, typeof record.values[f] === "string" ? record.values[f] as string : null]));
    return { denied, status: record.lifecycle.status, version: record.version, values, resolved };
  },
});

export const hotRows = query({
  args: { streamIds: v.array(v.id("canonEntities")) },
  returns: v.array(v.union(recordView, v.null())),
  handler: async (ctx, args) => {
    if (args.streamIds.length > MAX_HOT_ROWS) throw new ConvexError(`Read at most ${MAX_HOT_ROWS} rows at a time`);
    const user = await getCurrentUser(ctx);
    if (!user) return args.streamIds.map(() => null);
    const defs = new Map<string, ResolvedObjectDef>();
    const access = await accessFor(ctx, user);
    const out = [];
    for (const id of args.streamIds) {
      const record = await view(ctx, user.orgId, id, HOT_ROWS_FOLD_CAP, defs, true);
      if (record?.object === "account" || record?.object === "contact") out.push(record.complete ? partyForCaller(access, defs.get(record.object)!, record, false) : null);
      else out.push(record && (await recordVisible(ctx, access, record)) ? forQuery(access, record) : null);
    }
    return out;
  },
});

const partyObject = v.union(v.literal("account"), v.literal("contact"));
const registerNow = v.union(
  v.null(),
  v.object({ hidden: v.literal(true) }),
  v.object({ stream: v.string(), version: v.number(), title: v.union(v.string(), v.null()), updatedAt: v.number(), values: v.record(v.string(), objectValidators.fieldValue) }),
);

/**
 * A company or person read by its register id, as Convex has it (docs/object-contract.md D7). The register reports the
 * stream version the projector last wrote back (`version`); when the stream is past it, a write the projector has
 * not reached yet, this answers the stream's version with the fields a person edits that the stream resolved, so a
 * read just after a write never reports the older version. A field or title the stream never resolved is left as
 * the register has it. Null when the register is current; `{ hidden: true }` when the record as it now stands is one
 * the caller no longer sees (the register row their client listed may trail a change of owner). Fields hidden from
 * their role stay out.
 */
export const registerRowNow = internalQuery({
  args: { object: partyObject, id: v.string(), stream: v.union(v.string(), v.null()), version: v.number() },
  returns: registerNow,
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    return user && registerNowOf(ctx, user, () => accessFor(ctx, user), args, new Map(), { entries: 0 });
  },
});

type RegisterAt = { object: Party; id: string; stream: string | null; version: number };

/** registerRowNow for `user`. `reads` counts the entries it folded. */
async function registerNowOf(ctx: QueryCtx, user: Caller, access: () => Promise<Access>, args: RegisterAt, defs: Map<string, ResolvedObjectDef>, reads: { entries: number }): Promise<Infer<typeof registerNow>> {
  const rawStreamId = (args.stream ? ctx.db.normalizeId("canonEntities", args.stream) : null) ?? await registerStreamOf(ctx, user.orgId, args.object, args.id);
  const streamId = rawStreamId ? await survivorOf(ctx, rawStreamId) : null;
  if (!streamId) return null;
  const head = await streamVersion(ctx, user.orgId, streamId);
  if (head <= args.version) return null;
  const record = await view(ctx, user.orgId, streamId, GET_FOLD_CAP, defs, true);
  if (record && !record.hot) reads.entries += Math.min(record.version, GET_FOLD_CAP);
  if (!record || record.object !== args.object) return null;
  // The caller's scoped client listed the register row this read lays over.
  const shown = partyForCaller(await access(), defs.get(args.object)!, record, true);
  if (!shown) return { hidden: true as const };
  return { stream: streamId, version: shown.version, title: shown.title || null, updatedAt: shown.updatedAt, values: shown.values };
}

/**
 * What one fake overlay transaction (records.ts fakeOverlay) may spend: index queries and documents read, each well
 * inside Convex's limits for one function (4,096 queries, 16,384 documents). It stops before a row whose worst case
 * would pass either (FAKE_ROW_WORST), answers the rows it finished, and the action sends the rest in the next one, so
 * no workspace the fake serves is refused here.
 */
export const FAKE_OVERLAY_QUERIES = 2_500;
export const FAKE_OVERLAY_READS = 12_000;
/** The most one row's overlay can cost: its link lookup, its stream, and its hot row or a fold of GET_FOLD_CAP entries. */
const FAKE_ROW_WORST = { queries: 6, reads: GET_FOLD_CAP + 6 };
/** `record:<object>` links a contiguous page's range read takes; past it the page's rows are looked up one by one. */
const FAKE_LINKS_MAX = 5_000;
/** Columns that cannot hold null on a register row, and what a cleared value is stored as (services/record-service/src/register.ts emptyAs). */
const REGISTER_EMPTY_AS: Readonly<Record<"account" | "contact", Readonly<Record<string, string>>>> = {
  account: { name: "", domain: "", status: "new" },
  contact: { fullName: "" },
};

/**
 * Fake register rows (no record service: records.ts convexFakeStore) with each worked record's stream laid over its row,
 * as the record service's projector writes a linked row back (docs/object-contract.md W6;
 * services/record-service/src/register.ts ownedValues), so a read in this mode shows what the projector would have
 * written: each register column the stream resolved (REGISTER_COLUMNS, a cleared one included, the domain normalized, a
 * column that cannot be null as its empty form), a person's other emails and phones without their primary, the custom
 * fields, `deletedAt` for a record no longer active (archived, merged or erased; an erased one keeps nothing) and
 * `mergedInto` for a merged one, the stream and its version, and the later of the row's and the stream's `updatedAt`. A
 * column the stream never resolved is left as the row has it. A row nobody worked is returned as stored.
 *
 * `contiguous`: the rows are one page of the fake's id-ordered index, so one range read finds their links; else each
 * row's link is a point lookup (rows named by id: a company's people, an upsert's companies). Spends at most
 * FAKE_OVERLAY_QUERIES and FAKE_OVERLAY_READS, finishing as many rows as fit (`done`, at least one).
 */
export async function fakeRowsWithStreams<R extends Record<string, unknown> & { id: string; stream?: string; updatedAt: number }>(
  ctx: QueryCtx, ws: string, object: "account" | "contact", rows: readonly R[], contiguous: boolean,
): Promise<{ rows: R[]; done: number }> {
  if (!rows.length) return { rows: [], done: 0 };
  // The fake's workspace is the org's id (records.ts clientFor).
  const orgId = ws as Id<"organizations">;
  const provider = object === "account" ? ID.recordAccount : ID.recordContact;
  // The definitions, read once (an allowance: loadDef reads the org's object definitions).
  const spent = { queries: 20, reads: 200 };
  let linked: Map<string, Id<"canonEntities">> | null = null;
  if (contiguous) {
    const ids = rows.map((r) => r.id).sort();
    const links = await ctx.db.query("canonExternalIds")
      .withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", provider).gte("externalId", ids[0]!).lte("externalId", ids.at(-1)!))
      .take(FAKE_LINKS_MAX + 1);
    spent.queries++;
    spent.reads += links.length;
    if (links.length <= FAKE_LINKS_MAX) linked = new Map(links.map((l) => [l.externalId, l.entityId]));
  }
  const defs = new Map<string, ResolvedObjectDef>();
  const out: R[] = [];
  for (const row of rows) {
    if (out.length && (spent.queries + FAKE_ROW_WORST.queries > FAKE_OVERLAY_QUERIES || spent.reads + FAKE_ROW_WORST.reads > FAKE_OVERLAY_READS)) break;
    let named = row.stream ? ctx.db.normalizeId("canonEntities", row.stream) : null;
    if (!named && linked) named = linked.get(row.id) ?? null;
    else if (!named) {
      const link = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", provider).eq("externalId", row.id)).first();
      spent.queries++;
      spent.reads++;
      named = link?.entityId ?? null;
    }
    if (!named) { out.push(row); continue; }
    const record = await view(ctx, orgId, named, GET_FOLD_CAP, defs, true);
    // The stream, then its hot row or the entries folded without one.
    spent.queries += 3;
    spent.reads += 3 + (record && !record.hot ? Math.min(record.version, GET_FOLD_CAP) : 0);
    out.push(record && record.object === object && record.complete ? writtenBack(object, defs.get(object)!, record, row, named) : row);
  }
  return { rows: out, done: out.length };
}

/** A register row as the projector writes its stream back (fakeRowsWithStreams). */
function writtenBack<R extends Record<string, unknown> & { updatedAt: number }>(object: "account" | "contact", def: ResolvedObjectDef, record: Viewed, row: R, stream: string): R {
  const out: Record<string, unknown> = { ...row, stream, ledgerVersion: record.version, updatedAt: Math.max(Number(row.updatedAt) || 0, record.updatedAt) };
  const empty = REGISTER_EMPTY_AS[object];
  const set = (column: string, value: unknown) => {
    if (value === null || value === undefined) {
      if (Object.hasOwn(empty, column)) out[column] = empty[column];
      else delete out[column];
    } else out[column] = value;
  };
  const columns = Object.entries(REGISTER_COLUMNS[object]);
  if (record.lifecycle.status === "erased") {
    // An erased record keeps nothing: every column the stream owns is cleared, not left as the row had it.
    for (const [, column] of columns) set(column, null);
    delete out.custom;
    out.deletedAt = record.lifecycle.at;
    return out as R;
  }
  for (const [fieldId, column] of columns) {
    if (!record.meta[fieldId]?.factId) continue;
    let value = record.values[fieldId] ?? null;
    if (column === "domain" && typeof value === "string") value = normalizeDomain(value) || null;
    set(column, value);
  }
  if (object === "contact") {
    if (!record.meta.emailStatus?.factId && showsNewAddress(row.email, out.email)) set("emailStatus", null);
    // A person's other emails and phones never repeat their primary.
    for (const [primary, others] of [["email", "additionalEmails"], ["phone", "additionalPhones"]] as const) {
      const list = out[others];
      const p = String(out[primary] ?? "").trim().toLowerCase();
      if (!Array.isArray(list) || !p) continue;
      const kept = list.filter((x) => String(x).trim().toLowerCase() !== p);
      if (kept.length !== list.length) set(others, kept.length ? kept : null);
    }
  }
  const custom = Object.fromEntries(def.fields.filter((f) => CUSTOM_FIELD_API_NAME.test(f.apiName) && (record.values[f.fieldId] ?? null) !== null).map((f) => [f.apiName, record.values[f.fieldId]]));
  if (Object.keys(custom).length) out.custom = custom;
  else delete out.custom;
  if (record.lifecycle.status === "active") delete out.deletedAt;
  else out.deletedAt = record.lifecycle.at;
  // A merged row leaves the recycle bin too: the service lists only rows deleted and not merged (projectionQuery.ts).
  if (record.lifecycle.status === "merged") out.mergedInto = record.lifecycle.into;
  else delete out.mergedInto;
  return out as R;
}

/** The stream a register row with no `stream` on it may still have: the projector has not linked it, or there is no record service. */
export async function registerStreamOf(ctx: QueryCtx, orgId: Id<"organizations">, object: "account" | "contact", id: string): Promise<Id<"canonEntities"> | null> {
  const projected = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId).eq("projectionId", id)).first();
  if (projected) return projected.entityType === object ? await survivorOf(ctx, projected._id) : null;
  const named = await ctx.db.query("canonExternalIds")
    .withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", object === "account" ? ID.recordAccount : ID.recordContact).eq("externalId", id))
    .first();
  return named ? await survivorOf(ctx, named.entityId) : null;
}

/**
 * A register row with registerRowNow's answer laid over it, the stream included: a row the projector has not linked yet
 * (a merge or a first write just promoted it) reads with the stream it is written on, so a page follows its live row.
 * `registerVersion` is the version the register row itself reports, present only while it trails: what the register
 * alone derives from a write (a company's fit, rescored as the projector writes it back) is not in this read yet.
 * Returns null when the ledger moved the record out of the caller's sight.
 */
async function registerRowAsOf<R extends { id: string; version: number; stream: string | null; title: string; updatedAt: number; values: ListRow["values"] }>(ctx: ActionCtx, object: "account" | "contact", row: R): Promise<(R & { registerVersion?: number }) | null> {
  const now = await ctx.runQuery(internal.objects.registerRowNow, { object, id: row.id, stream: row.stream, version: row.version });
  if (!now) return row;
  if ("hidden" in now) return null;
  const values = object === "contact" ? overContactRow(row.values, now.values) : now.values;
  // What was just said of the title decides at once.
  if ("department" in row.values && "title" in values) values.department = departmentValue(values.title);
  return { ...row, stream: row.stream ?? now.stream, version: now.version, registerVersion: row.version, title: now.title ?? row.title, updatedAt: now.updatedAt, values: { ...row.values, ...values } };
}

/** The custom contact fields in use that every one of `accesses` sees, by apiName: what an audience's count asks about. */
export const contactCustomFields = internalQuery({
  args: { orgId: v.id("organizations"), accesses: v.array(v.any()), formulas: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<string[]> => {
    const accesses = args.accesses as Access[];
    const hidden = new Set(accesses.flatMap((a) => hiddenFields(a, "contact")));
    // A formula is withheld with any field it reads.
    if (args.formulas) for (const access of accesses) for (const f of (await metadataFields(ctx, args.orgId, access)).get("contact") ?? []) hidden.add(f);
    return (await loadDef(ctx, args.orgId, "contact")).fields
      .filter((f) => isCustomField(f) && !f.system && (args.formulas || f.type !== "formula") && f.archivedAt === undefined && !hidden.has(f.apiName))
      .map((f) => f.apiName);
  },
});

/**
 * The custom fields (`custom.<slug>`) of contact streams, by stream id, for outbound audiences.
 * The register's list rows carry no custom values; the ledger stream does.
 */
export const customFieldValues = internalQuery({
  args: { orgId: v.id("organizations"), streamIds: v.array(v.string()), accesses: v.array(v.any()) },
  handler: async (ctx, args) => {
    const def = await loadDef(ctx, args.orgId, "contact");
    const hidden = new Set((args.accesses as Access[]).flatMap((a) => hiddenFields(a, "contact")));
    const custom = def.fields.filter((f) => !hidden.has(f.apiName) && !f.system && f.type !== "formula" && f.archivedAt === undefined && f.apiName.startsWith("custom."));
    const out: Record<string, Record<string, string | number | boolean>> = {};
    if (!custom.length) return out;
    for (const streamId of args.streamIds) {
      const id = ctx.db.normalizeId("canonEntities", streamId);
      const entity = id && (await ctx.db.get(id));
      if (!id || !entity || entity.orgId !== args.orgId || entity.entityType !== "contact") continue;
      const record = await materialize(readStore(ctx), id, HOT_ROWS_FOLD_CAP);
      if (!record) continue;
      const { values } = project(def, record.state);
      const row: Record<string, string | number | boolean> = {};
      for (const f of custom) {
        const value = values[f.fieldId];
        if (value !== null && value !== undefined && value !== "") row[f.apiName] = Array.isArray(value) ? value.join("; ") : (value as string | number | boolean);
      }
      if (Object.keys(row).length) out[streamId] = row;
    }
    return out;
  },
});

/**
 * The custom fields (`custom.<slug>`) of deals, by deal id and slug, for a module's read plan that grants them
 * (`reads.deals: ["custom"]`, docs/modules.md "Server code"). A deal's custom values live in its ledger stream, not its
 * row; a field `visible` refuses (the caller's role hides it) is left out, and a deal with no stream has none.
 */
export async function dealCustomValues(ctx: QueryCtx, orgId: Id<"organizations">, dealIds: readonly string[], visible: (apiName: string) => boolean): Promise<Record<string, Record<string, unknown>>> {
  const def = await loadDef(ctx, orgId, "deal");
  const custom = def.fields.filter((f) => !f.system && f.type !== "formula" && f.apiName.startsWith("custom.") && visible(f.apiName));
  const out: Record<string, Record<string, unknown>> = {};
  for (const dealId of dealIds) {
    out[dealId] = {};
    if (!custom.length) continue;
    const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId).eq("projectionId", dealId)).first();
    const record = entity ? await materialize(readStore(ctx), entity._id, HOT_ROWS_FOLD_CAP) : null;
    if (!record) continue;
    // A long stream with no hot row folds only so far: refuse rather than show its custom fields as they once were.
    if (!record.complete) throw new ConvexError("A deal's custom fields are still being read into Canon. Try again in a moment.");
    const { values } = project(def, record.state);
    for (const f of custom) {
      const value = values[f.fieldId];
      if (value !== null && value !== undefined && value !== "") out[dealId][f.apiName.slice("custom.".length)] = value;
    }
  }
  return out;
}

/** A record's ledger entries, newest first. */
export const history = query({
  args: { streamId: v.id("canonEntities"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return EMPTY_HISTORY;
    // A company's or person's history for a role that sees only some: historyScoped admits it (the page asks it instead).
    const r = await historyAs(ctx, user, args, new Set());
    return r.pending.length ? EMPTY_HISTORY : r.value;
  },
});

const EMPTY_HISTORY = { page: [], isDone: true, continueCursor: "" };

/**
 * A record's history as `user` may see it (CP14): only a record their role
 * sees (permissions.sightJudge: a deal by its row, a ledger record by its
 * owner, a company or person only once an action admitted it), and without
 * the past values of a field hidden from them.
 */
async function historyAs(ctx: QueryCtx, user: Doc<"users">, args: { streamId: Id<"canonEntities">; paginationOpts: { numItems: number; cursor: string | null } }, admitted: ReadonlySet<string>) {
  const entity = await ctx.db.get(args.streamId);
  if (!entity || entity.orgId !== user.orgId) return { pending: [], value: EMPTY_HISTORY };
  const access = await accessFor(ctx, user);
  const judge = sightJudge(ctx, [access], admitted);
  if (!(await judge.entity(entity))) return { pending: judge.pending, value: EMPTY_HISTORY };
  // A hidden field's past values leave the history too (CP14), whatever kind of entry holds them, with an entry about it alone and every quote.
  const hidden = new Set(hiddenFields(access, entity.entityType === "opportunity" ? "deal" : entity.entityType));
  // What a meeting used to say was said of links it may no longer have.
  if (entity.entityType === "meeting" && mayWithholdWords(access)) for (const f of MEETING_WORDS) hidden.add(f);
  const page = await ctx.db.query("ledgerEntries")
    .withIndex("by_streamId_version", (q) => q.eq("streamId", args.streamId))
    .order("desc")
    .paginate({ ...args.paginationOpts, numItems: Math.min(args.paginationOpts.numItems, MAX_HISTORY_PAGE) });
  return {
    pending: judge.pending,
    value: {
      ...page,
      page: page.page.flatMap((e) => {
        const stored = fromStored<EntryBody>(e.body);
        const outward = outwardBody(e.object, stored, e.source);
        const body = outward && hidden.size ? bodyWithoutHidden(outward, hidden) : outward;
        if (!body) return [];
        return [{ version: e.version, observedAt: e.observedAt, source: e.source, actor: e.actor, ...(e.via ? { via: e.via } : {}), body: body === stored ? e.body : toStored(body), shard: e.shard, seq: e.seq }];
      }),
    },
  };
}

export const historyFor = internalQuery({
  args: { streamId: v.id("canonEntities"), paginationOpts: paginationOptsValidator, admitted: v.array(v.string()) },
  handler: async (ctx, { admitted, ...args }) => {
    const user = await getCurrentUser(ctx);
    return user ? historyAs(ctx, user, args, new Set(admitted)) : { pending: [], value: EMPTY_HISTORY };
  },
});

/** `history` for a role that sees only some companies or people (CP14): the record is admitted through the caller's scoped client. */
export const historyScoped = action({
  args: { streamId: v.id("canonEntities"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args): Promise<Awaited<ReturnType<typeof historyAs>>["value"]> => {
    const caller = await requireCaller(ctx, { read: true });
    return admitThenRead<Awaited<ReturnType<typeof historyAs>>["value"]>(callerClient(ctx, caller), caller.orgId, (admitted) => ctx.runQuery(internal.objects.historyFor, { ...args, admitted }));
  },
});

/**
 * Import up to 100 records from one source. A record is keyed by
 * (source ref, externalId): a known one is updated through the write rule, and
 * a row whose `validFrom` is no newer than one already imported is a replay
 * and changes nothing. `createdAt` and `validFrom` are kept from the source.
 */
export const importBatch = internalMutation({
  args: {
    orgId: v.id("organizations"),
    object: objectValidator,
    sourceRef: v.string(),
    actorId: v.string(),
    records: v.array(v.object({
      externalId: v.string(),
      values: inputValues,
      createdAt: v.optional(v.number()),
      validFrom: v.optional(v.number()),
    })),
  },
  returns: v.object({
    results: v.array(v.object({ externalId: v.string(), result: saveResult })),
    /** Records not reached because the batch hit its read budget; resubmit them. */
    unprocessed: v.array(v.string()),
  }),
  handler: async (ctx, args) => {
    if (args.records.length > MAX_IMPORT_BATCH) throw new ConvexError(`Import at most ${MAX_IMPORT_BATCH} records at a time`);
    if (args.object === "lineItem") throw new ConvexError("CRM line-item import is not available yet");
    const reads = { entries: 0 };
    const store = convexObjectStore(ctx, reads);
    const def = await loadDef(ctx, args.orgId, args.object);
    const saveCtx = {
      orgId: args.orgId, def, source: { kind: "import" as const, ref: args.sourceRef }, actor: { kind: "integration" as const, id: args.actorId },
      now: Date.now(), alwaysKeepHotRow: def.residency === "all",
    };
    const provider = `${args.sourceRef}:${args.object}`;
    const results = [];
    const unprocessed: string[] = [];
    for (const r of args.records) {
      if (reads.entries >= IMPORT_ENTRY_READ_BUDGET) {
        unprocessed.push(r.externalId);
        continue;
      }
      const streamId = await store.findByExternalId(args.orgId, provider, r.externalId);
      const cmd: SaveCommand = streamId
        ? { op: "update", streamId, values: r.values, validFrom: r.validFrom }
        : { op: "create", values: r.values, externalId: { provider, externalId: r.externalId }, createdAt: r.createdAt, validFrom: r.validFrom };
      results.push({ externalId: r.externalId, result: await save(store, saveCtx, cmd) });
    }
    return { results, unprocessed };
  },
});

// List views and search (CP1f): served by the record service's projection, or
// by the fake over hot rows when no service is configured (local stacks).

/** A list or search names a standard object or one of the org's own; an org's custom objects differ, so the arg is a string. */
const listedObject = v.string();
function requireListed(object: string) {
  if (!isLedgerObjectName(object)) throw new ConvexError(`Unknown object ${object}`);
}

export async function asListError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof ListRequestError) throw new ConvexError(e.message);
    throw e;
  }
}

/**
 * One page of an object's records: filter by any field, sort by any field,
 * keyset `cursor`, `total` on every page, `deleted: true` for the recycle bin.
 * `projectedThrough` is the projector's cursor per shard; a client that just
 * saved re-queries until it passes its save's (shard, seq). Values are keyed by
 * fieldId, like `hotRows`, so the page can be overlaid with live rows.
 */
export const list = action({
  args: {
    object: listedObject,
    filter: v.optional(v.array(listFilter)),
    sort: v.optional(objectValidators.listSort),
    limit: v.optional(v.number()),
    cursor: v.optional(v.string()),
    deleted: v.optional(v.boolean()),
    related: v.optional(v.array(v.union(v.literal("company"), v.literal("deal")))),
  },
  handler: async (ctx, { object, related, ...req }): Promise<ListResponse> => {
    const caller = await requireCaller(ctx, { read: true });
    requireListed(object);
    if (isCustomObjectName(object) && (await ctx.runQuery(internal.objects.archivedObjects, { orgId: caller.orgId as Id<"organizations"> })).includes(object)) throw new ConvexError(`Unknown object ${object}`);
    // Only the records the caller's role sees (CP14): the caller's client puts the scope on the request, so totals and cursors count those alone.
    const client = callerClient(ctx, caller);
    // Accounts and contacts list from the register, worked or not; `p_account`/`p_contact` hold worked ones only.
    if (object === "contact" && related?.length) return asListError(async () => {
      const page = await client.listRegister(caller.orgId, object, { ...req, limit: Math.min(req.limit ?? 50, 50) });
      const rows = await peopleColumnRows(client, caller.orgId, page.rows, related, async (contactId) =>
        (await ctx.runQuery(internal.dealCommittee.dealsOfContact, { orgId: caller.orgId as Id<"organizations">, contactId, access: caller.access })).map((d) => d.streamId));
      return { ...page, rows };
    });
    if (isRegisterObject(object)) return asListError(async () => {
      const page = await client.listRegister(caller.orgId, object, req);
      // One record read by id (its page, the record API's get) reports the version a write just answered.
      const byId = req.filter?.length === 1 && req.filter[0].field === "id" && req.filter[0].op === "eq";
      if (!byId || page.rows.length !== 1) return page;
      const row = await registerRowAsOf(ctx, object, page.rows[0]);
      return row ? { ...page, rows: [row] } : { ...page, rows: [], total: 0 };
    });
    return asListError(() => client.listObjects(caller.orgId, object, req));
  },
});

/**
 * An object's records grouped by one field, as a grouped list shows them: each
 * group's key and count, with a deal's amount summed. A date groups by a
 * report bucket. It reads the report aggregate through the caller's client, so
 * it counts only what their role sees, and a field their role hides cannot be
 * grouped on. A group's rows are `list` with `groupFilter` added.
 */
export const groups = action({
  args: { object: listedObject, filter: v.optional(v.array(listFilter)), group: objectValidators.viewGroup, groupOrder: v.optional(v.literal("firstMeasureDesc")) },
  handler: async (ctx, { object, filter, group, groupOrder }): Promise<GroupsResponse> => {
    const caller = await requireCaller(ctx, { read: true });
    requireListed(object);
    if (isCustomObjectName(object) && (await ctx.runQuery(internal.objects.archivedObjects, { orgId: caller.orgId as Id<"organizations"> })).includes(object)) throw new ConvexError(`Unknown object ${object}`);
    const client = callerClient(ctx, caller);
    const readCounts = async () => countOnlyGroups(await asListError(() => client.aggregate(caller.orgId, object, {
      filter: filter ?? [], groupBy: [group], groupOrder, measures: [{ fn: "count" }],
    })));
    if (object !== "deal" || !canReadDealMoney(caller.access)) return readCounts();

    const res = await asListError(() => client.aggregate(caller.orgId, object, {
      filter: filter ?? [], groupBy: [group, { field: "currency" }], measures: [{ fn: "count" }, { fn: "sum", field: "amount" }],
    }));
    return groupsFromCurrencyLeaves(res, groupOrder) ?? { ...await readCounts(), partialSums: true };
  },
});

/** The caller's org's ledger shard heads, for a nudge sent from an action. */
export const callerShardHeads = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    return user ? shardHeads(ctx, user.orgId) : {};
  },
});

/**
 * Records whose title contains `q`, across objects: titles that start with it first, then the most recently updated.
 * Accounts and contacts come from the register (record ids, worked or not) and also match on domain or email.
 */
export const search = action({
  args: { q: v.string(), limit: v.optional(v.number()), perObject: v.optional(v.number()), objects: v.optional(v.array(listedObject)) },
  handler: async (ctx, args): Promise<SearchResponse> => {
    const caller = await requireCaller(ctx, { read: true });
    args.objects?.forEach(requireListed);
    // Each object's hits are narrowed to what the caller sees (CP14), in the query, so `limit` counts visible hits.
    const found = await asListError(() => callerClient(ctx, caller).searchObjects(caller.orgId, args));
    // An archived custom object keeps its records and projection, but its records are not found.
    const archived = await ctx.runQuery(internal.objects.archivedObjects, { orgId: caller.orgId as Id<"organizations"> });
    return archived.length ? { ...found, hits: found.hits.filter((h) => !archived.includes(h.object)) } : found;
  },
});

/**
 * Records found by words someone remembers: those of a deal's notes and of logged notes, calls, meetings and tasks
 * (lib/objects/textSearch.ts). Each hit is the record to open, with who and which company it was with and the entry
 * that matched. `available` is false while the record service is too old to search text.
 */
export const searchText = action({
  args: { q: v.string(), limit: v.optional(v.number()), objects: v.optional(v.array(v.string())) },
  handler: async (ctx, args): Promise<{ hits: TextHit[]; available: boolean }> => {
    const caller = await requireCaller(ctx, { read: true });
    const client = callerClient(ctx, caller);
    // What was said on a recorded call is kept beside its meeting, not in it.
    const [found, said] = await asListError(() => Promise.all([client.searchText(caller.orgId, args), saidInCalls(ctx, client, caller, args)]));
    return { hits: mergeTextHits(found?.hits ?? [], said, compileTextSearch(args)), available: found !== null };
  },
});

/** The apiNames of the org's archived custom objects. */
export const archivedObjects = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, args) => [...(await archivedObjectNames(ctx, args.orgId))],
});

/** A page of the org's hot rows as list rows, for the fake record client (convex/records.ts convexFakeObjectSource). */
export const fakeObjectRows = internalQuery({
  args: { ws: v.string(), objects: v.union(v.array(v.string()), v.null()), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const orgId = ctx.db.normalizeId("organizations", args.ws);
    if (!orgId) return { rows: [], defs: [], heads: {}, isDone: true, continueCursor: "" };
    const plainDefs = await orgObjectDefs(ctx, orgId);
    const defs = new Map(plainDefs.map((d) => [d.apiName, indexObjectDef(d)]));
    const page = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId)).paginate(args.paginationOpts);
    const rows: ListRow[] = [];
    for (const doc of page.page) {
      const def = defs.get(doc.object);
      if (def && (!args.objects || args.objects.includes(doc.object))) rows.push(listRowOf(def, asState(doc)));
    }
    const heads = await ctx.db.query("ledgerShardHeads").withIndex("by_orgId_shard", (q) => q.eq("orgId", orgId)).take(16);
    return {
      rows: toStored(rows),
      defs: args.paginationOpts.cursor === null ? plainDefs.filter((d) => !args.objects || args.objects.includes(d.apiName)) : [],
      heads: Object.fromEntries(heads.map((h) => [String(h.shard), h.seq])),
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

type StreamRead = {
  record: (Viewed & { withheld?: true }) | null;
  /** A person's register id, and whether a job check is saved for them. */
  person?: { contactId: string | null; checked: boolean };
};

/**
 * Each stream or projection id's record as the caller sees it, null for one with none, admitting register-backed
 * entities through the scoped client. Stops once it has folded READ_MANY_ENTRY_BUDGET entries, after at least one id:
 * the caller sends the rest again (inTurns).
 */
export const readStreams = internalQuery({
  args: { ids: v.array(v.string()), admitted: v.array(v.string()) },
  handler: async (ctx, { ids, admitted }): Promise<{ value: StreamRead[]; pending: ReturnType<typeof sightJudge>["pending"] }> => {
    const user = await getCurrentUser(ctx);
    if (!user) return { value: ids.map(() => ({ record: null })), pending: [] };
    const access = await accessFor(ctx, user);
    const judge = sightJudge(ctx, [access], new Set(admitted));
    const defs = new Map<string, ResolvedObjectDef>();
    const value: StreamRead[] = [];
    let folded = 0;
    for (const id of ids) {
      if (value.length && folded >= READ_MANY_ENTRY_BUDGET) break;
      const streamId = ctx.db.normalizeId("canonEntities", id);
      const entity = streamId ? await ctx.db.get(streamId) : await ctx.db.query("canonEntities")
        .withIndex("by_orgId_projectionId", (q) => q.eq("orgId", user.orgId).eq("projectionId", id)).first();
      const record = entity && entity.orgId === user.orgId ? await view(ctx, user.orgId, entity._id, GET_FOLD_CAP, defs, true) : null;
      if (record && !record.hot) folded += Math.min(record.version, GET_FOLD_CAP);
      const visible = record && (isRegisterObject(record.object) ? await judge.entity(entity) : await recordVisible(ctx, access, record));
      if (!visible) { value.push({ record: null }); continue; }
      if (record!.object !== "contact") {
        const shown = forCaller(access, record!);
        value.push({ record: record!.object === "meeting" && !await judge.words(record!.streamId, meetingKeyNow(ctx, user.orgId, record!.streamId)) ? withoutWords(shown) : shown });
        continue;
      }
      const contactId = await registerIdOf(ctx, entity!, "contact");
      value.push({ record: forCaller(access, record!), person: { contactId, checked: contactId !== null && await hasCheck(ctx, user.orgId, contactId) } });
    }
    return { value, pending: judge.pending };
  },
});

const hasCheck = async (ctx: QueryCtx, orgId: Id<"organizations">, contactId: string) => Boolean((await checkOf(ctx, orgId, contactId))?.result);

/** registerRowNow for several rows, and whether a job check is saved for each person. Stops as readStreams does. */
export const registerRowsNow = internalQuery({
  args: { rows: v.array(v.object({ object: partyObject, id: v.string(), stream: v.union(v.string(), v.null()), version: v.number() })) },
  handler: async (ctx, { rows }): Promise<Array<{ now: Infer<typeof registerNow>; checked: boolean }>> => {
    const user = await getCurrentUser(ctx);
    if (!user) return rows.map(() => ({ now: { hidden: true as const }, checked: false }));
    let access: Promise<Access> | undefined;
    const defs = new Map<string, ResolvedObjectDef>();
    const reads = { entries: 0 };
    const out: Array<{ now: Infer<typeof registerNow>; checked: boolean }> = [];
    for (const row of rows) {
      if (out.length && reads.entries >= READ_MANY_ENTRY_BUDGET) break;
      out.push({
        now: await registerNowOf(ctx, user, () => (access ??= accessFor(ctx, user)), row, defs, reads),
        checked: row.object === "contact" && await hasCheck(ctx, user.orgId, row.id),
      });
    }
    return out;
  },
});

/** Ask a query that may stop early for every item: each turn sends what the last left. */
async function inTurns<T, R>(items: readonly T[], ask: (rest: T[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  while (out.length < items.length) out.push(...await ask(items.slice(out.length)));
  return out;
}

/** Each id's record as the caller sees it, null for a missing or hidden one alike. Accepts register ids as well as stream ids; a read never starts a stream. */
async function readRecords(ctx: ActionCtx, ids: readonly string[]): Promise<unknown[]> {
  const caller = await requireCaller(ctx, { read: true });
  const client = callerClient(ctx, caller);
  const streams = await inTurns(ids, (rest) => {
    // The second read of a turn asks only for the ids the first one reached: no other id has been admitted.
    let turn = rest;
    return admitThenRead(client, caller.orgId, async (admitted) => {
      const read: { value: StreamRead[]; pending: ReturnType<typeof sightJudge>["pending"] } = await ctx.runQuery(internal.objects.readStreams, { ids: turn, admitted });
      turn = turn.slice(0, read.value.length);
      return read;
    });
  });
  // Only a person with a saved check costs more reads. A check that cannot be read leaves the person without one.
  const employment = async (contactId: string, checked: boolean) => {
    try { return { employment: checked ? await employmentOf(ctx, caller, contactId) : null }; } catch { return {}; }
  };
  const worked = await Promise.all(streams.map(async ({ record, person }) =>
    person?.contactId ? { ...record, ...await employment(person.contactId, person.checked) } : record));

  // A company or person with no stream reads at version 0; a linked one at its stream's version, as a list reads it.
  // When the stream is past the register, its standard fields come with its version, so the two always match.
  const registered = (await Promise.all(ids.map(async (id, i) => {
    // The record service refuses an id it could never have issued, which would fail the other ids too: it names no record.
    if (worked[i] || !id.trim() || id.length > 64) return [];
    const account = id.startsWith("con_") ? null : await client.get(caller.orgId, id);
    if (account) return [{ i, object: "account" as const, row: account.account, wrap: (current: object) => ({ ...account, account: current }) }];
    const contact = await client.getContact(caller.orgId, id);
    return contact ? [{ i, object: "contact" as const, row: contact, wrap: (current: object) => ({ contact: current }) }] : [];
  }))).flat();
  const at = registered.map(({ object, row }) => ({ object, id: row.id, stream: row.stream ?? null, version: row.stream ? row.ledgerVersion ?? 0 : 0 }));
  const nows = await inTurns(at, (rows) => ctx.runQuery(internal.objects.registerRowsNow, { rows }));
  const out: unknown[] = [...worked];
  await Promise.all(registered.map(async ({ i, object, row, wrap }, n) => {
    const { now, checked } = nows[n]!;
    if (now && "hidden" in now) return;
    const values = !now ? {} : object === "contact" ? overContactRow(row, now.values) : now.values;
    const current = { ...row, ...Object.fromEntries(Object.entries(values).filter(([field]) => isStandardEditField(object, field))), version: now ? now.version : at[n]!.version };
    // What was just said decides at once, as the version does.
    if ("isCustomer" in current && values.customerStatus) current.isCustomer = values.customerStatus === "customer";
    out[i] = { ...wrap(current), ...(object === "contact" ? await employment(row.id, checked) : {}) };
  }));
  return out;
}

/** One record by its stream id or register id. */
export const read = action({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<unknown> => (await readRecords(ctx, [id]))[0],
});

/** Up to BULK_MAX records in one call, each as `read` answers it, in the order asked. */
export const readMany = action({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, args): Promise<{ records: Array<{ id: string; record: unknown }> }> => {
    const ids = [...new Set(args.ids)];
    if (ids.length > BULK_MAX) throw new ConvexError(`Read at most ${BULK_MAX} records at a time`);
    const records = await readRecords(ctx, ids);
    return { records: ids.map((id, i) => ({ id, record: records[i] })) };
  },
});

/**
 * Wake what a CRM sync's held writes left asleep (lib/heldWakes.ts): the readers of the org's ledger, and with `drain`
 * (when the sync ends) the party mirror's drain, which writes `facts` for every record the sync wrote.
 */
export const wakeHeldWrites = internalMutation({
  args: { orgId: v.id("organizations"), drain: v.optional(v.boolean()), userId: v.optional(v.id("users")) },
  handler: async (ctx, { orgId, drain, userId }) => {
    await scheduleNudge(ctx, orgId);
    await scheduleWebhookFanout(ctx, orgId);
    await scheduleAutomationFanout(ctx, orgId);
    await scheduleModuleFeed(ctx, orgId);
    await scheduleDealHistory(ctx, orgId);
    if (!drain) return null;
    await requestCompanyFill(ctx, orgId, { userId });
    const queued = await ctx.db.query("partyMirrorQueue").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).first();
    if (!queued || (await ctx.db.query("partyMirrorDrains").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).first())) return null;
    await ctx.db.insert("partyMirrorDrains", { orgId, scheduledAt: Date.now() });
    await ctx.scheduler.runAfter(0, internal.canon.drainPartyMirror, { orgId });
    return null;
  },
});

/** The contact is not as it was when its address was checked: nothing is saved or charged, and a team's other checks go on. */
export const VERIFICATION_CONFLICT = "verification_conflict";
const verificationConflict = () => new ConvexError({ code: VERIFICATION_CONFLICT, message: "Contact changed. No credit charged." });

/** An import must not acquire a different person's identity through an email alias. */
export async function verificationIdentityMatches(ctx: QueryCtx, orgId: Id<"organizations">, contactId: string, email: string) {
  const owner = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", q =>
    q.eq("orgId", orgId).eq("provider", ID.email).eq("externalId", normalizeEmail(email))).first();
  return !owner || owner.entityId === await registerStreamOf(ctx, orgId, "contact", contactId);
}

// Version zero promotes a register-only import. A status without its matching address must never land: a stream no
// source ever gave an email (`fillEmail`) takes the checked address with its verdict, in one entry, as Find email does.
export const saveVerifiedAddress = internalMutation({
  args: {
    orgId: v.id("organizations"), contactId: v.string(), row: registerRead, email: v.string(), previous: v.union(v.null(), v.string()),
    expectedVersion: v.number(), fillEmail: v.boolean(), status: v.union(v.literal("valid"), v.literal("invalid"), v.literal("catch_all")),
    found: v.object({ provider: v.string(), callId: v.id("providerCalls") }), holdRef: v.string(),
  },
  handler: async (ctx, a) => {
    const user = await requireUser(ctx);
    if (!await verificationIdentityMatches(ctx, user.orgId, a.contactId, a.email)) throw verificationConflict();
    const held = await ctx.db.query("creditLedger").withIndex("by_ref", q => q.eq("ref", a.holdRef)).unique();
    if (user.orgId !== a.orgId || !held?.pending || held.orgId !== a.orgId) throw new ConvexError("Email verification expired.");
    const access = await requireWriteAccess(ctx, user);
    // Saving a primary email also takes it out of the person's other emails, which writeParty's field check does not see.
    if (a.fillEmail && !mayWriteField(access, "contact", "additionalEmails")) throw verificationConflict();
    // The caller may write; what writeParty still refuses (merged, archived, moved out of their sight) is this contact alone.
    const result = await writeParty(ctx, { orgId: user.orgId, userId: user._id, access, personal: true }, "contact", {
      object: "contact", id: a.contactId, values: { ...(a.fillEmail ? { email: a.email } : {}), emailStatus: a.status }, expectedVersion: a.expectedVersion, idempotencyKey: a.holdRef,
    }, new Set(), { row: a.row, found: a.found, handedOver: true, expect: { email: a.fillEmail ? null : a.email, emailStatus: a.previous } }, true)
      .catch((cause: unknown) => { throw cause instanceof ConvexError ? verificationConflict() : cause; });
    const saved = result.status === "applied" && await view(ctx, user.orgId, result.streamId as Id<"canonEntities">, GET_FOLD_CAP, new Map(), true);
    if (!saved || !saved.complete || typeof saved.values.email !== "string" || saved.values.email.trim() !== a.email.trim() || saved.values.emailStatus !== a.status) {
      throw verificationConflict();
    }
    await chargeHeldCredits(ctx, { holdRef: a.holdRef, ref: `verified:${held._id}`, amountMicro: CREDIT_RATES.emailVerification * MICRO,
      note: "Sequence email verification", releaseRemainder: true });
  },
});
