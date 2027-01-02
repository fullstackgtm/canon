/**
 * CSV import (CP10, CP10b). A person uploads a file, maps its columns,
 * previews what every row will do, then runs the import as a background job
 * in the activity tray. The rules are in lib/objects/csvImport.ts (companies,
 * people, deals) and lib/objects/csvRecords.ts (activities and every other
 * object); this file reads the file, looks dedupe keys, companies, people,
 * deals and owners up, and writes batches of rows: companies and people
 * through the ledger, deals through the deal save path (deals.ts insertDeal
 * and saveDealEdit), everything else through the object API's `save`, with an
 * `activity_target` edge from each activity to the records it is about.
 */
import { requireWritableAgent } from "./agentIdentityData";
import { can, refusal } from "./lib/capabilities";
import { ConvexError, v } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser, requireUser, userBelongsToOrg } from "./lib";
import { addNoLoginMember, MEMBER_EMAIL } from "./users";
import { may, refuseNarrowed, type Access } from "./lib/access";
import { autoCompanyError, canImportDeals, importPermissions, importWriteError, requireImportAccess } from "./lib/csvImportAccess";
import { abandonedOutcome, importAbandoned, importOf, importSaved, LISTS_BEHIND, LISTS_CLOSE_MS, LISTS_UPDATING } from "./lib/csvImportJob";
import { markOnboardingStep } from "./onboarding";
import { clientFor } from "./records";
import { dealDef, dealStores, partyStores, partySyncHasBudget, survivorOf } from "./canon";
import { insertDeal, saveDealEdit } from "./deals";
import { setDealRoles } from "./dealCommittee";
import { matched, recorded, restoreFor, revive, undoneReceipts, undoRemoved, undoRunning, undoStores, releaseUnique, rowLost, tookAll, NOT_TAKEN, type Freed, withoutLost, type UndoStores } from "./lib/importUndo";
import type { ImportRecorder } from "./lib/importReceipts";
import { displayedCompanyEdge, edgeStore } from "./associations";
import { loadDef } from "./objects";
import { orgPipelines } from "./pipelines";
import { planDealCreate, withStageOutcome, type Pipeline } from "./lib/pipelines";
import { workspaceCurrency } from "./lib/workspaceCurrency";
import { mayWrite, type OwnershipOverride } from "./lib/canon/gate";
import type { ScalarFactValue as FactValue } from "./lib/canon/policy";
import { ID, normalizeDomain, normalizeEmail } from "./lib/canon/identity";
import { findEntity, type ExternalId } from "./lib/canon/ledger";
import { referenceErrors } from "./lib/recordReferences";
import { mergedAwayMessage } from "./lib/mergedAway";
import { writeSplitting } from "./lib/batchWrites";
import { chunk } from "./lib/collections";
import { claimDeal, claimedParty, CLAIMS_PAGE, idGate, isMoveKey, rememberFile } from "./crmMoves";
import { syncPartyBatch, type PartyObject, type PartyValues, type PartyWriteResult, type RecordAccountSnapshot, type RecordContactSnapshot } from "./lib/canon/partyLedger";
import {
  archivedMessage, autoMap, cellDomain, classify, classifyDeals, columnsFor, companyCells, dealCreateInput, decodeCsvWithEncoding, importColumns, importIdOf, importKeys, IMPORT_ROWS_MAX, matchCompanies,
  importRowIdentity, IMPORT_OBJECTS, delimiterOf, formatColumns, formatReadings, memberNamed, nameAt, ownerCells, parseCsv, personEmails, READ_AS_WINDOWS, readRows, splitList, summarize, writeImportRow,
  rowCompanyCells, type CompanyInstruction, type CompanyLink, type CompanyMatch, type DealDefaults, type ImportObject, type ReadRow, type ValueMap, type DealMatch, type DealOutcome, type FormatReading, type ImportMapping, type ImportMatch, type ImportPreview,
  type ImportWrite, type RegisterCompany, type RowOutcome,
} from "./lib/objects/csvImport";
import { companyColumnOf, knownHeaders, planNewFields, proposeColumns, type ColumnProposal, type NewColumn, type PlannedField } from "./lib/objects/csvNewFields";
import { FILTERS_MAX, isCustomField, type ListFilter } from "./lib/objects/listSpec";
import { samePhone } from "./lib/dialer/telnyx";
import { newColumnArg, openNewFields, plannedFieldArg } from "./lib/csvNewFieldStore";
import { researchFieldSlugs } from "./dataModel";
import {
  ACTIVITY, autoMapRecord, classifyRecords, isActivityObject, isRecordObject, readRecordRows, recordColumns, recordFormatColumns, recordKeys,
  parseDateCell, type Column, type DealRef, type RecordDefs, type RecordOutcome, type RecordRead,
} from "./lib/objects/csvRecords";
import {
  addressesOf, annotate, autoMapMove, isAnothers, moveFormatColumns, movedFormats, plainHeader, MOVE_COLUMNS, MOVE_VALUES, moveProvider, readMove, rowIds, settleAddresses,
  type Claims, type Holder, type Moved, type MoveObject, type References,
} from "./lib/objects/csvMove";
import { cellCurrencies, columnFormats, writesMonthFirst, type CellStyle, type ColumnFormat } from "./lib/objects/cellFormats";
import { ACTIVITY_OBJECTS, targetObjectOf } from "./lib/activities";
import { applyEdgeCommand, EDGES_PER_RECORD_MAX, edgeShowing } from "./lib/objects/associations";
import { save, type SaveCommand, type SaveContext } from "./lib/objects/write";
import type { RegisterListRow } from "./lib/objects/listSpec";
import { allValuesOf, RegistryError, resolveObjectDef, STANDARD_OBJECTS, type DealRole, type OrgObjectExtension, type ResolvedObjectDef, type StandardObjectName } from "./lib/objects/registry";
import { fieldValue, fromStored, toStored } from "./lib/objects/validators";
import { linkedinKey } from "./lib/objects/duplicates";
import type { RecordClient } from "./lib/recordClient";

/**
 * Rows one mutation writes, one batch in flight per org (docs/cp0-object-layer.md, "Convex import rate").
 * A new account or contact costs about 10 ms here (identity, stream, the `facts` mirror; 25 rows took up to
 * 710 ms locally), so 20 keeps a batch well inside Convex's 1 s. Convex mutations see a frozen clock, so
 * the budget is a row count, not a time.
 */
const WRITE_BATCH = 20;
/** Dedupe keys per register lookup: the list's `in` filter takes up to 500 values and returns up to 200 rows. */
const LOOKUP_BATCH = 100;
/** The most names looked up in any case. */
const ANY_CASE_NAMES = 2_000;
/** Company cells per register lookup, by domain and by name: a name may match several companies. */
const COMPANY_LOOKUP_BATCH = 50;
/** Canon deals one name may match; the same name past this many is not looked at. */
const DEALS_PER_NAME = 100;
/** Names per deal lookup: each reads up to DEALS_PER_NAME deals. */
const DEAL_NAMES_BATCH = 25;
/** Rows of one activity or record batch: each may write a stream and up to three edges. */
const RECORD_BATCH = 20;
/** File rows per lookup of the rows an earlier run of the file wrote. */
const SEEN_BATCH = 500;

/** What an `object` argument names: a company or person (ledger), a deal, or records (activities, leads, products, any registry object). */
type Target = { kind: "party"; object: PartyObject } | { kind: "deal" } | { kind: "records"; object: string };

function targetOf(object: string): Target {
  if (object === "account" || object === "contact") return { kind: "party", object };
  if (object === "deal") return { kind: "deal" };
  if (object === ACTIVITY || isRecordObject(object)) return { kind: "records", object };
  throw new ConvexError(`${object} cannot be imported from a CSV file`);
}

const objectArg = v.string();
const partyArg = v.union(v.literal("account"), v.literal("contact"));
const mappingArg = v.array(v.union(v.string(), v.null()));
const importScope = v.object({ orgId: v.id("organizations"), userId: v.id("users") });
type ImportScope = typeof importScope.type;

async function requireImporter(ctx: QueryCtx, object: string | undefined, scope?: ImportScope, newFields = false) {
  if (!scope) {
    const user = await requireUser(ctx);
    scope = { orgId: user.orgId, userId: user._id };
  }
  const { actor, access } = await requireImportAccess(ctx, scope);
  if (object === "deal" && !canImportDeals(actor, access)) throw new ConvexError(refusal("deals.write"));
  if (newFields && !can(actor, "dataModel.edit")) throw new ConvexError(refusal("dataModel.edit"));
  return { actor, access };
}

export const permissions = query({
  args: { object: v.optional(objectArg) },
  handler: async (ctx, { object }) => importPermissions(ctx, await getCurrentUser(ctx), object),
});

type ImportRights = { access: Access; ownership: readonly OwnershipOverride[] };

async function importRights(ctx: QueryCtx, object: string, scope?: ImportScope, newFields = false): Promise<ImportScope & ImportRights> {
  const { actor, access } = await requireImporter(ctx, object, scope, newFields);
  const ownership = object === "contact" || object === "account" || object === "deal" ? await importOwnership(ctx, actor.orgId) : [];
  return { orgId: actor.orgId, userId: actor._id, access, ownership };
}

async function importOwnership(ctx: QueryCtx, orgId: Id<"organizations">): Promise<OwnershipOverride[]> {
  // Reserve the rest of the transaction for matching and saving the batch. Never authorize from a truncated result.
  const limit = 2000;
  const rules = await ctx.db.query("canonFieldOwnership").withIndex("by_orgId", q => q.eq("orgId", orgId)).take(limit + 1);
  if (rules.length > limit) throw new ConvexError("Too many field ownership rules to verify this import.");
  return rules.filter(r => r.sourceKind === "import").map(({ sourceKind, attribute, allowed, entityType }) =>
    ({ sourceKind, attribute, allowed, entityType: entityType ?? "opportunity" }));
}

export const importer = internalQuery({
  args: { object: objectArg, scope: v.optional(importScope), newFields: v.optional(v.boolean()) },
  handler: (ctx, { object, scope, newFields }) => importRights(ctx, object, scope, newFields),
});

/**
 * What this person already brought in of the uploaded file, oldest first: the object of each import of it that finished
 * and wasn't undone. An object brought in again is there again.
 */
export const cameIn = internalQuery({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, { storageId }): Promise<string[]> => {
    const user = await requireUser(ctx);
    const fileId = (await ctx.db.system.get(storageId))?.sha256;
    if (!fileId) return [];
    const runs = await ctx.db.query("csvImportRuns").withIndex("by_orgId_and_fileId", q => q.eq("orgId", user.orgId).eq("fileId", fileId)).order("desc").take(50);
    const finished = await Promise.all(runs.filter(r => r.userId === user._id && r.undoneAt === undefined).map(async r => (await ctx.db.get(r.jobId))?.status === "completed" ? [r.object] : []));
    return finished.reverse().flat();
  },
});

/** The org's extension of the object (custom fields, its own picklist options). */
export const objectExtension = internalQuery({
  args: { orgId: v.id("organizations"), object: v.string() },
  handler: async (ctx, args): Promise<OrgObjectExtension | null> => {
    const ext = await ctx.db.query("objectDefs").withIndex("by_orgId_apiName", (q) => q.eq("orgId", args.orgId).eq("apiName", args.object)).unique();
    return ext ? fromStored<OrgObjectExtension>(ext) : null;
  },
});

/** The names a new field can't take: an AI field's answers land in a field named for it. */
export const reservedFields = internalQuery({
  args: { orgId: v.id("organizations"), object: v.string() },
  handler: async (ctx, args) => [...await researchFieldSlugs(ctx, args.orgId, args.object)],
});

/** The workspace's pipelines, and its money and clock: what a file's amounts and dates are read against. */
export const importSettings = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }) => ({ pipelines: await orgPipelines(ctx, orgId), currency: await workspaceCurrency(ctx, orgId), timezone: (await ctx.db.get(orgId))?.timezone }),
});

/** The org's deals with these exact names, and the company each is linked to. */
export const dealsNamed = internalQuery({
  args: { orgId: v.id("organizations"), names: v.array(v.string()) },
  handler: async (ctx, args) => {
    const found = await Promise.all(args.names.map((name) =>
      ctx.db.query("deals").withIndex("by_orgId_name", (q) => q.eq("orgId", args.orgId).eq("name", name)).take(DEALS_PER_NAME)));
    // An archived deal is not one a row can mean: the row makes a new deal, and says so unless an undo did the archiving.
    const deals = await Promise.all(found.flat().map(async (d) => {
      if (d.archivedAt !== undefined) {
        const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", args.orgId).eq("projectionId", d._id)).first();
        if (entity && await undoneReceipts(ctx, args.orgId, entity._id)) return null;
      }
      return { name: d.name, dealId: d._id, companyId: d.companyId ?? null, crmAccount: d.accountId !== undefined, currency: d.currency, ...(d.archivedAt !== undefined ? { archived: true as const } : {}) };
    }));
    return deals.filter((d) => d !== null);
  },
});

/**
 * The deals an activity's Deal cells name, each by its stream id (what an `activity_target` edge points at) or its exact
 * name. A deal that is not on the ledger yet has no stream to point at, so it is left out.
 */
export const dealsByRef = internalQuery({
  args: { orgId: v.id("organizations"), cells: v.array(v.string()) },
  handler: async (ctx, args): Promise<Array<{ cell: string; streamId: string; companyId: string | null }>> => {
    const streamOf = async (dealId: Id<"deals">) =>
      (await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", args.orgId).eq("projectionId", dealId)).first())?._id ?? null;
    const found = await Promise.all(args.cells.map(async (cell) => {
      const id = ctx.db.normalizeId("canonEntities", cell);
      const entity = id ? await ctx.db.get(id) : null;
      if (entity && entity.orgId === args.orgId && entity.projectionTable === "deals") {
        const dealId = ctx.db.normalizeId("deals", entity.projectionId);
        const deal = dealId ? await ctx.db.get(dealId) : null;
        return deal && deal.archivedAt === undefined ? [{ cell, streamId: entity._id as string, companyId: deal.companyId ?? null }] : [];
      }
      const deals = (await ctx.db.query("deals").withIndex("by_orgId_name", (q) => q.eq("orgId", args.orgId).eq("name", cell)).take(DEALS_PER_NAME)).filter((d) => d.archivedAt === undefined);
      const streams = await Promise.all(deals.map((d) => streamOf(d._id)));
      return deals.flatMap((d, i) => (streams[i] ? [{ cell, streamId: streams[i] as string, companyId: d.companyId ?? null }] : []));
    }));
    return found.flat();
  },
});

/** Members read to match Owner cells by name: an org has at most a few hundred. */
const MEMBERS_SCAN = 1000;

/** The members Owner cells name, by email or exact name, active only (csvImport.ts memberNamed): each matched cell and its member. */
export const membersByRef = internalQuery({
  args: { orgId: v.id("organizations"), refs: v.array(v.string()) },
  handler: async (ctx, args) => {
    const emails = [...new Set(args.refs.filter(r => r.includes("@")).map(normalizeEmail))];
    const byEmail = await Promise.all(emails.map(email =>
      ctx.db.query("users").withIndex("by_orgId_email", q => q.eq("orgId", args.orgId).eq("email", email)).take(2)));
    const unavailable = new Set<string>();
    const matches: Array<{ ref: string; userId: string }> = [];
    const active = new Map<string, string>();
    for (const [i, found] of byEmail.entries()) {
      if (!found.length) continue;
      if (found.length === 1 && await userBelongsToOrg(ctx, found[0], args.orgId)) active.set(emails[i], found[0]._id);
      else unavailable.add(emails[i]);
    }
    const all = args.refs.some(r => !r.includes("@")) ? await ctx.db.query("users").withIndex("by_orgId", q => q.eq("orgId", args.orgId)).take(MEMBERS_SCAN) : [];
    const members = all.map(u => ({ id: u._id as string, name: u.name, email: u.email, active: u.isActive }));
    for (const ref of args.refs) {
      if (ref.includes("@")) {
        const userId = active.get(normalizeEmail(ref));
        if (userId) matches.push({ ref, userId });
      } else {
        const found = memberNamed(ref, members);
        if (found.ok) matches.push({ ref, userId: found.id });
      }
    }
    return { matches, unavailable: [...unavailable] };
  },
});

/** Ordinary receipts use the file row. The party writer gives each createOnce its own provider and row zero. */
export const importClaims = internalQuery({
  args: { orgId: v.id("organizations"), provider: v.string(), keys: v.array(v.string()), perCompany: v.boolean() },
  handler: async (ctx, { orgId, provider, keys, perCompany }): Promise<Array<{ key: string; stream: string | null }> | null> => {
    if (provider === ID.recordContact) {
      const lookup = partyLookup(ctx, orgId);
      return Promise.all(keys.map(async key => ({
        key, stream: await lookup.findEntityByExternalId(orgId, provider, key)
          ?? await lookup.findEntityByProjection(orgId, key),
      })));
    }
    if (!perCompany) {
      const first = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId",
        q => q.eq("orgId", orgId).eq("provider", provider)).first();
      if (!first) return null;
    }
    const matches = await Promise.all(keys.map(key => ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId",
      q => q.eq("orgId", orgId).eq("provider", perCompany ? `${provider}.${key}` : provider).eq("externalId", perCompany ? "0" : key)).first()));
    const claims = matches.flatMap((m, i) => m ? [{ key: keys[i], stream: m.entityId }] : []);
    if (perCompany) return (await Promise.all(claims.map(c => liveCompanyClaim(ctx, orgId, c.key, c.stream)))).flat();
    // A row whose record an undo archived is not imported yet.
    const kinds = await Promise.all(claims.map(c => matched(ctx, orgId, c.stream)));
    return claims.filter((_, i) => kinds[i].kind !== "free");
  },
});

async function liveCompanyClaim(ctx: QueryCtx, orgId: Id<"organizations">, key: string, stream: string) {
  // A company an undo archived, or a person did (its Company cell is explained by name), is no earlier answer to this cell.
  if ((await matched(ctx, orgId, stream)).kind !== "live") return [];
  const unavailable = await unavailableParty(ctx, orgId, "account", [stream]);
  return [{ key, stream: unavailable ? null : stream }];
}

/** Old writes recorded the first source row, not the cell. The original label identifies its company. */
export const legacyCompanyClaims = internalQuery({
  args: { orgId: v.id("organizations"), importId: v.string(), after: v.string() },
  handler: async (ctx, { orgId, importId, after }) => {
    const claims = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId",
      q => q.eq("orgId", orgId).eq("provider", `csv:${importId}.company`).gt("externalId", after)).take(SEEN_BATCH);
    const rows = await Promise.all(claims.map(async claim => {
      const entity = await ctx.db.get(claim.entityId);
      // A rename can change the entity label. The import's original name is the literal CSV cell.
      const sourceRef = `csv:${importId}.company:${claim.externalId}:name`;
      const original = await ctx.db.query("facts").withIndex("by_orgId_sourceRef_observedAt",
        q => q.eq("orgId", orgId).eq("sourceRef", sourceRef)).first();
      const label = original?.entityId === claim.entityId && typeof original.value === "string" ? original.value : entity?.label;
      if (!entity || entity.orgId !== orgId || entity.entityType !== "account" || !label) {
        throw new ConvexError("Could not verify the earlier company. Review the companies and upload a corrected file.");
      }
      return liveCompanyClaim(ctx, orgId, companyKey(label), claim.entityId);
    }));
    return { rows: rows.flat(), next: claims.length === SEEN_BATCH ? claims[claims.length - 1].externalId : null };
  },
});

const partyKey = v.object({
  row: v.number(), key: v.union(v.string(), v.null()), aliases: v.array(v.string()),
  recordId: v.optional(v.string()), stream: v.optional(v.string()), source: v.optional(v.object({ provider: v.string(), externalId: v.string() })),
});
type PartyKey = typeof partyKey.type;
const changedParty = "The register and ledger identify different records. Wait for the record list to update and retry.";
const sharedAddress = "Different people in this file use the same email. Check Email and Additional Emails.";

function partyKeyOf(object: PartyObject, row: { row: number; key: string | null; values: PartyValues; source?: ExternalId }, match?: Pick<ImportMatch, "recordId" | "stream">): PartyKey {
  // The email of a row with no key is one more address: something else says who the row is.
  const aliases = object === "contact" ? allValuesOf(row.key ? null : row.values.email, row.values.additionalEmails).map(normalizeEmail) : [];
  return { row: row.row, key: row.key, aliases, ...(row.source && { source: row.source }), ...(match && { recordId: match.recordId }), ...(match?.stream && { stream: match.stream }) };
}

/** One row must not claim an email that a later row would then use to select a different person. */
function competingEmails(rows: readonly PartyKey[]) {
  const holders = new Map<string, PartyKey>();
  const conflicts = new Set<number>();
  for (const row of rows) {
    for (const email of [row.key, ...row.aliases]) {
      if (!email) continue;
      const previous = holders.get(email);
      if (!previous) holders.set(email, row);
      else if (previous.row !== row.row && (!row.key || previous.key !== row.key) && (!row.recordId || previous.recordId !== row.recordId)) {
        conflicts.add(previous.row);
        conflicts.add(row.row);
      }
    }
  }
  return conflicts;
}

/** Confirm that the register row and the submitted addresses all agree with the writer's live identity. */
function partyLookup(ctx: QueryCtx, orgId: Id<"organizations">) {
  return {
    async findEntityByExternalId(_org: string, provider: string, id: string) {
      const found = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", q =>
        q.eq("orgId", orgId).eq("provider", provider).eq("externalId", id)).first();
      return found ? survivorOf(ctx, found.entityId) : null;
    },
    async findEntityByProjection(_org: string, id: string) {
      const found = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", q =>
        q.eq("orgId", orgId).eq("projectionId", id)).first();
      return found ? survivorOf(ctx, found._id) : null;
    },
  };
}

async function partyIdentity(ctx: QueryCtx, orgId: Id<"organizations">, object: PartyObject, importId: string, row: PartyKey): Promise<{ stream: string | null; conflict: boolean; archived?: string }> {
  const ids = partyLookup(ctx, orgId);
  // A record an undo archived answers to nothing: the row that names it is new.
  const live = async (found: Promise<string | null>) => {
    const id = await found;
    return id && (await matched(ctx, orgId, id)).kind === "free" ? null : id;
  };
  const lookup: typeof ids = {
    findEntityByExternalId: (...args) => live(ids.findEntityByExternalId(...args)) as ReturnType<typeof ids.findEntityByExternalId>,
    findEntityByProjection: (...args) => live(ids.findEntityByProjection(...args)) as ReturnType<typeof ids.findEntityByProjection>,
  };
  const holder = row.stream && row.key
    ? await lookup.findEntityByExternalId(orgId, object === "contact" ? ID.email : ID.domain, row.key)
    : await findEntity(lookup, { orgId, ...importRowIdentity(object, importId, { ...row, kind: "create", values: {} }) });
  let stream: string | null = row.stream ?? holder;
  if (row.recordId && !row.stream) {
    const provider = object === "contact" ? ID.recordContact : ID.recordAccount;
    stream = await lookup.findEntityByExternalId(orgId, provider, row.recordId)
      ?? await lookup.findEntityByProjection(orgId, row.recordId);
  }
  if (holder && holder !== stream) return { stream, conflict: true };
  for (const alias of row.aliases) {
    const other = await lookup.findEntityByExternalId(orgId, ID.email, alias);
    if (other && other !== stream) return { stream, conflict: true };
  }
  const state = stream ? await matched(ctx, orgId, stream) : null;
  return { stream, conflict: false, ...(state?.kind === "archived" ? { archived: state.name } : {}) };
}

export const existingParties = internalQuery({
  args: { orgId: v.id("organizations"), object: partyArg, importId: v.string(), rows: v.array(partyKey) },
  handler: async (ctx, { orgId, object, importId, rows }): Promise<{ edits: number[]; conflicts: number[]; resolved: Array<{ row: number; stream: string }>; archived: Array<{ row: number; name: string }> }> => {
    const matches = await Promise.all(rows.map(row => partyIdentity(ctx, orgId, object, importId, row)));
    return {
      resolved: matches.flatMap(({ stream, conflict }, i) => stream && !conflict ? [{ row: rows[i].row, stream }] : []),
      edits: rows.filter((row, i) => !row.recordId && matches[i].stream).map(row => row.row),
      conflicts: rows.filter((_, i) => matches[i].conflict).map(row => row.row),
      archived: matches.flatMap(({ archived }, i) => archived !== undefined ? [{ row: rows[i].row, name: archived }] : []),
    };
  },
});

/**
 * The archived companies among these: by domain, which the register's lists leave out, so a Company cell would only say
 * that nothing matches; and by stream, for a list that has not caught up with an archive. No name: an import's undo
 * archived it, so the cell is new again.
 */
export const archivedCompanies = internalQuery({
  args: { orgId: v.id("organizations"), domains: v.array(v.string()), streams: v.array(v.string()) },
  handler: async (ctx, { orgId, domains, streams }): Promise<Array<{ of: string; name: string | null }>> => {
    const lookup = partyLookup(ctx, orgId);
    const nameOf = async (stream: string | null) => {
      const state = stream ? await matched(ctx, orgId, stream) : null;
      return state?.kind === "archived" ? state.name : state?.kind === "free" ? null : undefined;
    };
    const found = await Promise.all([
      ...domains.map(async (of) => ({ of, name: await nameOf(await lookup.findEntityByExternalId(orgId, ID.domain, of)) ?? undefined })),
      ...streams.map(async (of) => ({ of, name: await nameOf(of) })),
    ]);
    return found.flatMap(({ of, name }) => name === undefined ? [] : [{ of, name }]);
  },
});

const FAILURE_PAGE_SIZE = 100;

export const saveFailures = internalMutation({
  args: {
    orgId: v.id("organizations"), jobId: v.id("backgroundJobs"), page: v.number(),
    failures: v.array(v.object({ row: v.number(), message: v.string(), name: v.optional(v.string()), kind: v.optional(v.union(v.literal("skip"), v.literal("warn"))) })),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("csvFailurePages")
      .withIndex("by_jobId_page", q => q.eq("jobId", args.jobId).eq("page", args.page)).unique();
    if (!existing) await ctx.db.insert("csvFailurePages", args);
  },
});

/** An import's progress and, once it ends, what it did: the job `start` returned, in the caller's workspace. */
export const job = query({
  args: { jobId: v.id("backgroundJobs"), storageId: v.optional(v.id("_storage")), page: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const job = await ctx.db.get(args.jobId);
    if (!job || job.orgId !== user.orgId) return null;
    const imported = importOf(job);
    if (!imported) return null;
    const rows = job.phases.find(p => p.key === "rows");
    const failuresWithheld = !(await importPermissions(ctx, user, imported.object));
    const page = args.page ?? 0;
    if (!Number.isSafeInteger(page) || page < 0) throw new ConvexError("Invalid failure page");
    const pages = job.csvObject && !failuresWithheld ? await ctx.db.query("csvFailurePages")
      .withIndex("by_jobId_page", q => q.eq("jobId", args.jobId).gte("page", page)).take(2) : [];
    const results = {
      failures: pages[0]?.failures ?? [], nextPage: pages[1]?.page ?? null,
      failuresWithheld, failuresIncomplete: job.csvFailuresIncomplete ?? false,
      // The tray summary can include the first five row errors.
      detail: failuresWithheld ? null : job.detail ?? null,
    };
    let abandoned = importAbandoned(job, Date.now());
    if (args.storageId && job.status === "processing" && !abandoned) {
      const claim = await ctx.db.query("csvUploads").withIndex("by_storageId", q => q.eq("storageId", args.storageId!)).unique();
      if (claim?.jobId === job._id && claim.scheduledId) {
        const scheduled = await ctx.db.system.get(claim.scheduledId);
        if (!scheduled || scheduled.state.kind === "failed" || scheduled.state.kind === "canceled") {
          if (importSaved(job)) abandoned = true;
          else return { ...results, status: "failed" as const, error: "The background import was interrupted.", done: null, total: null, sync: null, href: job.href };
        }
      }
    }
    const { status, detail, phases } = abandoned ? abandonedOutcome(job) : job;
    const sync = phases.find((p) => p.key === "sync");
    return { ...results, detail: failuresWithheld ? null : detail ?? null, status, error: failuresWithheld ? null : job.error ?? null, done: rows?.done ?? null, total: rows?.total ?? null, sync: sync?.status ?? null, href: job.href };
  },
});

export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    if (!can(user, "imports.run")) throw new ConvexError(refusal("imports.run"));
    return ctx.storage.generateUploadUrl();
  },
});

/**
 * Record the caller's org as the uploader of a file, right after uploading it. The caller proves it holds
 * the file by its SHA-256 (base64, as Convex stores it), so knowing a storage id is not enough to claim it.
 */
export const claimUpload = mutation({
  args: { storageId: v.id("_storage"), sha256: v.string() },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (!can(user, "imports.run")) throw new ConvexError(refusal("imports.run"));
    const file = await ctx.db.system.get(args.storageId);
    if (!file || file.sha256 !== args.sha256) throw new ConvexError("Upload not found");
    const claim = await ctx.db.query("csvUploads").withIndex("by_storageId", (q) => q.eq("storageId", args.storageId)).unique();
    if (claim && claim.orgId !== user.orgId) throw new ConvexError("Upload not found");
    if (!claim) await ctx.db.insert("csvUploads", { orgId: user.orgId, storageId: args.storageId });
    return null;
  },
});

/** Take back an uploaded file no import was started from: someone went back to pick other people. */
export const discardUpload = mutation({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (!can(user, "imports.run")) throw new ConvexError(refusal("imports.run"));
    const claim = await ctx.db.query("csvUploads").withIndex("by_storageId", (q) => q.eq("storageId", args.storageId)).unique();
    if (!claim || claim.orgId !== user.orgId || claim.jobId) return null;
    await ctx.db.delete(claim._id);
    await ctx.storage.delete(args.storageId);
    return null;
  },
});

export const uploadOwner = internalQuery({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, args) => (await ctx.db.query("csvUploads").withIndex("by_storageId", (q) => q.eq("storageId", args.storageId)).unique())?.orgId ?? null,
});

export const releaseUpload = internalMutation({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, args) => {
    const claim = await ctx.db.query("csvUploads").withIndex("by_storageId", (q) => q.eq("storageId", args.storageId)).unique();
    if (claim) await ctx.db.delete(claim._id);
    await ctx.storage.delete(args.storageId);
  },
});

function snapshotOf(object: PartyObject, r: RegisterListRow): RecordAccountSnapshot | RecordContactSnapshot {
  const text = (k: string) => (typeof r.values[k] === "string" && r.values[k] ? { [k]: r.values[k] as string } : {});
  if (object === "contact") return { id: r.id, fullName: String(r.values.fullName ?? r.title ?? ""), updatedAt: r.updatedAt, ...text("email"), ...text("title"), ...text("linkedinUrl") };
  const employees = typeof r.values.employees === "number" ? { employees: r.values.employees } : {};
  return {
    id: r.id, domain: String(r.values.domain ?? ""), name: String(r.values.name ?? r.title ?? ""), updatedAt: r.updatedAt, ...employees,
    ...text("industry"), ...text("country"), ...text("linkedinUrl"), ...text("status"), ...text("ownerId"),
  };
}

/** The match a register row is, with every value it shows: an undo puts back those the ledger never held. */
const matchOf = (object: PartyObject, r: RegisterListRow): ImportMatch => ({
  recordId: r.id, stream: r.stream, snapshot: snapshotOf(object, r), shown: r.values,
  ...(object === "contact" && r.accountId ? { priorAccountId: r.accountId } : {}),
});

/** One value can match several rows. Don't miss a conflicting alias or a company name on the next page. */
const matchingRows = (client: RecordClient, ws: string, object: PartyObject, field: string, value: readonly string[]) =>
  rowsWhere(client, ws, object, [{ field, op: "in", value }]);

async function rowsWhere(client: RecordClient, ws: string, object: PartyObject, filter: ListFilter[]) {
  const rows: RegisterListRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listRegister(ws, object, { filter, limit: 200, cursor });
    rows.push(...page.rows);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return rows;
}

/** Resolve both IDs. A ledger-created party can merge before the register stops listing its old ID. */
async function registerTargets(client: RecordClient, ws: string, ids: string[], domains?: Map<string, string>) {
  const visible = new Map<string, string | null>();
  const distinct = [...new Set(ids)];
  for (const object of ["account", "contact"] as const) {
    const targets = distinct.filter(id => targetObjectOf(id) === object);
    for (let i = 0; i < targets.length; i += LOOKUP_BATCH) {
      const value = targets.slice(i, i + LOOKUP_BATCH);
      const page = await client.listRegister(ws, object, { filter: [{ field: "id", op: "in", value }], limit: value.length });
      for (const row of page.rows) {
        visible.set(row.id, row.stream);
        if (domains && typeof row.values.domain === "string") domains.set(row.id, row.values.domain.toLowerCase());
      }
    }
  }
  return visible;
}

/** The register rows the keys name: accounts by domain, contacts by email. */
async function lookupMatches(client: RecordClient, ws: string, object: PartyObject, keys: readonly string[], ambiguous?: Set<string>): Promise<Map<string, ImportMatch>> {
  const field = object === "account" ? "domain" : "email";
  const out = new Map<string, ImportMatch>();
  for (let i = 0; i < keys.length; i += LOOKUP_BATCH) {
    const rows = await matchingRows(client, ws, object, field, keys.slice(i, i + LOOKUP_BATCH));
    for (const r of rows) {
      const raw = String(r.values[field] ?? "");
      // A person is found by any of their emails (record service 1.28.0): each one names them.
      const keys = object === "account" ? [normalizeDomain(raw)] : allValuesOf(raw, r.values.additionalEmails).map(normalizeEmail);
      for (const key of keys) {
        if (!key) continue;
        const previous = out.get(key);
        if (previous && previous.recordId !== r.id && ambiguous) {
          const exact = key === normalizeEmail(raw);
          const wasExact = "email" in previous.snapshot && key === normalizeEmail(previous.snapshot.email ?? "");
          if (exact === wasExact) ambiguous.add(key);
          if (!exact || wasExact) continue;
          ambiguous.delete(key);
        } else if (previous) continue;
        out.set(key, matchOf(object, r));
      }
    }
  }
  return out;
}

/** The register companies the Company cells may name: by domain, and by exact name. */
export async function lookupCompanies(client: RecordClient, ws: string, cells: readonly string[]): Promise<RegisterCompany[]> {
  const out = new Map<string, RegisterCompany>();
  const domains = [...new Set(cells.flatMap((c) => cellDomain(c) ?? []))];
  for (const [field, values] of [["domain", domains], ["name", cells]] as const) {
    for (let i = 0; i < values.length; i += COMPANY_LOOKUP_BATCH) {
      const rows = await matchingRows(client, ws, "account", field, values.slice(i, i + COMPANY_LOOKUP_BATCH));
      for (const r of rows) out.set(r.id, { id: r.id, stream: r.stream, name: String(r.values.name ?? r.title ?? ""), domain: String(r.values.domain ?? "") });
    }
  }
  return [...out.values()];
}

/** The org's deals by name, for the names the rows carry. */
async function lookupDeals(ctx: ActionCtx, orgId: Id<"organizations">, names: readonly string[]): Promise<Map<string, DealMatch[]>> {
  const out = new Map<string, DealMatch[]>();
  for (let i = 0; i < names.length; i += DEAL_NAMES_BATCH) {
    for (const d of await ctx.runQuery(internal.csvImports.dealsNamed, { orgId, names: names.slice(i, i + DEAL_NAMES_BATCH) })) {
      out.set(d.name, [...(out.get(d.name) ?? []), { dealId: d.dealId, companyId: d.companyId, crmAccount: d.crmAccount, currency: d.currency, ...(d.archived ? { archived: true as const } : {}) }]);
    }
  }
  return out;
}

/** The register contacts the (lowercased) emails name, by email. */
async function lookupPeople(client: RecordClient, ws: string, emails: readonly string[]) {
  const ambiguous = new Set<string>();
  const found = await lookupMatches(client, ws, "contact", emails, ambiguous);
  for (const email of ambiguous) found.delete(email);
  return {
    ids: new Map([...found].map(([email, m]) => [email, m.recordId] as const)),
    streams: new Map([...found.values()].flatMap(m => m.stream ? [[m.recordId, m.stream] as const] : [])),
  };
}

/** People with these full names, by name and company (nameAt): how one with no email is found. A name two people share at a company is in `at`, not `ids`. */
async function lookupNamed(client: RecordClient, ws: string, names: readonly string[]) {
  const found = new Map<string, string | null>();
  const streams = new Map<string, string>();
  const distinct = [...new Set(names)];
  for (let i = 0; i < distinct.length; i += LOOKUP_BATCH) {
    for (const r of await matchingRows(client, ws, "contact", "fullName", distinct.slice(i, i + LOOKUP_BATCH))) {
      if (!r.accountId) continue;
      if (r.stream) streams.set(r.id, r.stream);
      const key = nameAt(String(r.values.fullName ?? ""), r.accountId);
      found.set(key, found.has(key) && found.get(key) !== r.id ? null : r.id);
    }
  }
  return { ids: new Map([...found].flatMap(([key, id]) => (id ? [[key, id] as const] : []))), at: new Set(found.keys()), streams };
}

/** Completion checks use the same file and original field even after the other field was remapped. */
async function lookupClaims(ctx: ActionCtx, orgId: Id<"organizations">, provider: string, keys: string[], perCompany = false) {
  const out = new Map<string, string | null>();
  for (let i = 0; i < keys.length; i += SEEN_BATCH) {
    const matches = await ctx.runQuery(internal.csvImports.importClaims, { orgId, provider, perCompany, keys: keys.slice(i, i + SEEN_BATCH) });
    if (!matches) break;
    for (const { key, stream } of matches) out.set(key, stream);
  }
  return out;
}

async function lookupSeen(ctx: ActionCtx, orgId: Id<"organizations">, provider: string, rows: readonly number[]) {
  return [...(await lookupClaims(ctx, orgId, provider, rows.map(String))).keys()].map(Number);
}

// A link is an instruction in the file. Only remapping its source or the person's email makes it a new instruction.
function linkSources(importId: string, mapping: ImportMapping) {
  const source = (field: "company" | "companies") => {
    const columns = mapping.map(name => name === "email" || name === field ? name : null);
    return `csv:${importId}:links:${importIdOf(field, JSON.stringify(columns))}`;
  };
  return { company: source("company"), companies: source("companies") };
}

// Walk distinct file mappings in index order. A batch checks each provider once, then at most once per row.
async function linkProviders(ctx: QueryCtx, orgId: Id<"organizations">, prefix: string) {
  const providers: string[] = [];
  const listPrefix = prefix + "companies-";
  let after = listPrefix;
  for (;;) {
    const receipt = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", q =>
      q.eq("orgId", orgId).gt("provider", after).lt("provider", listPrefix + "~")).first();
    if (!receipt) return providers;
    after = receipt.provider;
    providers.push(after);
    if (providers.length * (WRITE_BATCH + 1) > SEEN_BATCH) throw new ConvexError("Too many prior column mappings. Review these companies in a new file.");
  }
}

export const priorLinkProviders = internalQuery({
  args: { orgId: v.id("organizations"), importId: v.string() },
  handler: (ctx, { orgId, importId }) => linkProviders(ctx, orgId, `csv:${importId}:links:`),
});

const linkHistory = v.object({
  importId: v.string(), emailColumn: v.number(), companyColumn: v.number(),
  composite: v.array(v.string()), lists: v.array(v.number()),
});
type LinkHistory = typeof linkHistory.type;

// Decode only providers that actually exist and do it once per file. Older composite mappings are not reversible.
function classifySources(importId: string, mapping: ImportMapping, records: string[][], providers: string[]): LinkHistory {
  const history: LinkHistory = { importId, emailColumn: mapping.indexOf("email"), companyColumn: mapping.indexOf("company"), composite: [], lists: [] };
  const prefix = `csv:${importId}:links:`;
  const unknown = new Set(providers);
  if (!unknown.size) return history;
  const { emailColumn: email } = history;
  const columns = Array<string | null>(mapping.length).fill(null);
  // Bound legacy hash reconstruction to about 25 MB of position vectors, including alternate email mappings.
  let remaining = 5_000_000;
  const listSource = (address: number, column: number) => {
    remaining -= columns.length;
    if (remaining < 0) throw new ConvexError("Too many possible prior company columns. Review the links in a narrower file.");
    columns[address] = "email";
    columns[column] = "companies";
    const provider = prefix + importIdOf("companies", JSON.stringify(columns));
    columns[column] = columns[address] = null;
    return provider;
  };
  for (let i = 0; i < mapping.length; i++) {
    if (i === email) continue;
    const list = listSource(email, i);
    if (unknown.delete(list)) history.lists.push(i);
  }
  for (let address = 0; unknown.size && address < mapping.length; address++) {
    if (address === email || !records.some(row => row[address]?.includes("@"))) continue;
    for (let i = 0; i < mapping.length; i++) {
      if (i === address) continue;
      const provider = listSource(address, i);
      unknown.delete(provider);
    }
  }
  history.composite = [...unknown];
  return history;
}

async function unfinishedLinks(ctx: ActionCtx, orgId: Id<"organizations">, importId: string, mapping: ImportMapping, rows: ReadRow[]) {
  const sources = linkSources(importId, mapping);
  const completed = async (field: "company" | "companies") => {
    const requested = rows.flatMap(r => r.kind === "read" && r.links?.some(l => l.field === field) ? [r.row] : []);
    return new Set(await lookupSeen(ctx, orgId, sources[field], requested));
  };
  const done = { company: await completed("company"), companies: await completed("companies") };
  return rows.map(r => r.kind === "read" && r.links ? { ...r, links: r.links.filter(l => !done[l.field].has(r.row)) } : r);
}

// The old importer wrote contacts to the ledger before submitting any legacy Company batch.
// Unrelated ledger entries, such as a deal without a company, need no register.
export const hasContactHistory = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }): Promise<boolean> =>
    (await ctx.db.query("canonEntities").withIndex("by_orgId_entityType", q =>
      q.eq("orgId", orgId).eq("entityType", "contact")).first()) !== null,
});

async function companyHistory(ctx: ActionCtx, client: RecordClient, ws: Id<"organizations">, importId: string, fileRows: number) {
  try {
    const hasContacts = await ctx.runQuery(internal.csvImports.hasContactHistory, { orgId: ws });
    const accepted = await client.csvCompanyContacts(ws, importId, fileRows, hasContacts ? "never" : "ifMissing");
    if (!Array.isArray(accepted) || accepted.some(id => typeof id !== "string" || !id.startsWith("con_"))) throw new Error("Invalid contact history");
    return new Set(accepted);
  } catch {
    throw new ConvexError("Could not verify previous Company links. Check that record service 1.60.0 or newer is running, then retry the import.");
  }
}

/** `fields`: the custom fields this import makes, saved with the first rows that fill them. */
type PlanBase = { move?: string; archived: Map<string, string>; records: readonly string[][]; fields: PlannedField[]; kept: string[]; nameOf: (row: number) => string | undefined; encoding: ReturnType<typeof decodeCsvWithEncoding>["encoding"]; columns: Column[]; header: string[]; mapping: ImportMapping; importId: string; formats: ColumnFormat[]; notes: string[] };
type Plan = PlanBase & (
  | { object: PartyObject; def: ResolvedObjectDef; outcomes: RowOutcome[]; legacyContacts: Set<string>; companyStreams: Map<string, string>; history: LinkHistory; populated: Map<number, string> }
  | { object: "deal"; contactStreams: Map<string, string>; companyStreams: Map<string, string>; def: ResolvedObjectDef; outcomes: DealOutcome[]; unavailable: string[]; pipelines: readonly Pipeline[]; currency: string; invitations: Map<string, OwnerRequest> }
  | { object: "records"; name: string; outcomes: RecordOutcome[] }
);
type PlanArgs = {
  orgId: Id<"organizations">; object: string; storageId: Id<"_storage">; mapping?: ImportMapping; createCompanies?: boolean;
  /** The type an activity row with no Type cell is (a Tasks page imports tasks). */
  kind?: string;
  /** Import an activity row that matches no company, person or deal. */
  allowUntargeted?: boolean;
  /** Restore the archived companies and people the file's rows match, and import the rows. */
  restoreArchived?: boolean;
  /** Skip a deal row whose Owner cell names no member (else the importer owns it). */
  skipUnknownOwners?: boolean;
  addOwners?: string[];
  /** What the review step chose for cells that are no option of their picklist, or a stage no pipeline has. */
  valueMap?: ValueMap;
  /** The older form of a stage's valueMap, which can't hold a stage with an accent: jobs and pages from before valueMap send it. */
  stageMap?: Record<string, string>;
  /** The close date and stage of new deals whose row has none. */
  defaults?: DealDefaults;
  /** Columns to keep as new custom fields. */
  newFields?: readonly NewColumn[];
  /** The CRM the file was exported from (docs/crm-move.md): its ids say which record a row is. */
  source?: string;
  /** The file's amounts are in cents. */
  cents?: boolean;
  /** How the person says a column is written, by its position in the file. */
  formats?: Array<{ column: number; as: CellStyle }>;
};

const extOf = async (ctx: ActionCtx, orgId: Id<"organizations">, object: string) => await ctx.runQuery(internal.csvImports.objectExtension, { orgId, object }) ?? undefined;
const defOf = async (ctx: ActionCtx, orgId: Id<"organizations">, object: string) =>
  resolveObjectDef(STANDARD_OBJECTS[object as StandardObjectName], await extOf(ctx, orgId, object));

const listKey = { orgId: v.id("organizations"), importId: v.string(), emailColumn: v.number() };

function companyListHistory(ctx: QueryCtx, key: { orgId: Id<"organizations">; importId: string; emailColumn: number }) {
  return ctx.db.query("csvCompanyLists").withIndex("by_orgId_importId_emailColumn", q =>
    q.eq("orgId", key.orgId).eq("importId", key.importId).eq("emailColumn", key.emailColumn)).unique();
}

// A deliberate switch from Companies to Company outranks list receipts, even if
// the other run completed between planning and the link transaction.
function companyIntent(columns: number[], single: number, populated: (column: number) => boolean) {
  if (columns.includes(single)) return "promote";
  return columns.some(populated) ? "add" : "checkReceipts";
}

export const listColumns = internalQuery({
  args: listKey,
  handler: async (ctx, key): Promise<number[]> => (await companyListHistory(ctx, key))?.columns ?? [],
});

export const rememberList = internalMutation({
  args: { ...listKey, userId: v.id("users"), column: v.number() },
  handler: async (ctx, { userId, column, ...key }): Promise<void> => {
    const rights = await importRights(ctx, "contact", { orgId: key.orgId, userId });
    refuseNarrowed(rights.access, "a CSV import, which matches every record");
    if (linkError(rights)) return;
    const prior = await companyListHistory(ctx, key);
    if (!prior) await ctx.db.insert("csvCompanyLists", { ...key, columns: [column] });
    else if (!prior.columns.includes(column)) await ctx.db.patch(prior._id, { columns: [...prior.columns, column] });
  },
});

/** Who or what each row is, as the file names it: a person or record by name, else by email or company. */
function rowNames(mapping: ImportMapping, records: readonly string[][]) {
  const columns = [["fullName"], ["name"], ["firstName", "lastName"], ["subject"], ["email"], ["person"], ["company"], ["companies"]]
    .map(group => group.flatMap(f => mapping.flatMap((m, col) => m === f ? [col] : []))).filter(cols => cols.length);
  return (row: number): string | undefined => {
    const cells = records[row - 1] ?? [];
    const text = (cols: number[]) => cols.map(col => (cells[col] ?? "").trim()).filter(Boolean).join(" ");
    return (columns.map(text).find(Boolean) ?? cells.map(c => c.trim()).find(Boolean))?.slice(0, 200);
  };
}

/** Every record that has an id of the old CRM under `provider`. */
async function claimsOf(ctx: ActionCtx, orgId: Id<"organizations">, provider: string) {
  const of = new Map<string, string>();
  const types = new Map<string, string>();
  const deals = new Map<string, DealMatch>();
  const gone = new Set<string>();
  let after: string | null = "";
  while (after !== null) {
    const page: { rows: Array<{ id: string; stream: string; type: string | null; archived: boolean; deal?: { dealId: string; companyId: string | null; currency?: string } }>; next: string | null } =
      await ctx.runQuery(internal.crmMoves.claims, { orgId, provider, after });
    for (const { id, stream, type, archived, deal } of page.rows) {
      of.set(id, stream);
      if (archived) gone.add(stream);
      if (type) types.set(id, type);
      if (deal) deals.set(id, { ...deal, crmAccount: false, ...(archived ? { archived: true } : {}) });
    }
    after = page.next;
  }
  return { of, held: new Set(of.values()), any: of.size > 0, archived: gone, types, deals };
}

type Move = { provider: string; claims: Claims; deals: ReadonlyMap<string, DealMatch>; read: Moved; companies: Map<string, string>; people: Map<string, string>;
  /** The deals a file of activities names by their old ids: each stream, and its company. */
  dealRefs: Map<string, string | null> };

/** Look up the old ids a file names, and rewrite its rows for the ordinary readers (lib/objects/csvMove.ts). */
async function planMove(
  ctx: ActionCtx, client: RecordClient, a: PlanArgs & { source: string }, object: MoveObject, mapping: ImportMapping, records: string[][], valueMap: ValueMap, pipelines: readonly Pipeline[], formats: readonly ColumnFormat[],
): Promise<Move> {
  const ids = rowIds(mapping, records);
  const crm = a.source;
  const provider = moveProvider(crm, object, a.kind);
  const own = await claimsOf(ctx, a.orgId, provider);
  const refer = async (field: "companyId" | "personId" | "dealId", what: MoveObject) => {
    const asked = new Set(ids.flatMap(r => [r[field], r.relatedId].filter(id => id !== undefined)));
    const none = new Map<string, string | null>();
    if (!asked.size) return { of: new Map<string, string>(), any: false, archived: new Set<string>(), streams: new Map<string, string>(), companyOf: none };
    const claims = await claimsOf(ctx, a.orgId, moveProvider(crm, what));
    const found = new Map([...asked].flatMap(id => { const stream = claims.of.get(id); return stream && !claims.archived.has(stream) ? [[id, stream] as const] : []; }));
    const archived = new Set([...asked].filter(id => claims.archived.has(claims.of.get(id) ?? "")));
    if (what === "deal") {
      const live = new Map([...found].filter(([id]) => claims.deals.has(id)));
      return { of: live, any: claims.any, archived, streams: new Map(), companyOf: new Map([...live].map(([id, stream]) => [stream, claims.deals.get(id)?.companyId ?? null] as const)) };
    }
    const registered = await client.registerIds(a.orgId, what as PartyObject, [...new Set(found.values())]);
    const of = new Map([...found].flatMap(([id, stream]) => { const record = registered.get(stream); return record ? [[id, record] as const] : []; }));
    return { of, any: claims.any, archived, streams: new Map([...registered].map(([stream, id]) => [id, stream] as const)), companyOf: none };
  };
  const [company, person, deal] = await Promise.all([refer("companyId", "account"), refer("personId", "contact"), refer("dealId", "deal")]);
  const refs: References = { company, person, deal };
  const read = readMove({ object, kind: a.kind, mapping, records, valueMap, refs, pipelines, now: Date.now(), cents: a.cents, kinds: own.types, formats });
  return { provider, claims: own, deals: own.deals, read, companies: company.streams, people: person.streams, dealRefs: deal.companyOf };
}

/** Leave out the rows whose record has been archived in Canon since it came in. */
const skipArchived = <R extends ReadRow | RecordRead>(rows: readonly R[], claims: Claims): R[] =>
  rows.map(r => "oldId" in r && r.oldId && claims.archived.has(claims.of.get(r.oldId) ?? "") ? { kind: "skip", row: r.row, reason: "Archived in Canon" } as R : r);

/** Leave off a company a moved row names that Canon can't tell: the row comes in without it, and says so. */
function dropCompanies(rows: readonly ReadRow[], companies: ReadonlyMap<string, CompanyMatch>): ReadRow[] {
  return rows.map((r): ReadRow => {
    if (r.kind !== "read") return r;
    const lost = [...new Set(rowCompanyCells(r).filter(cell => { const kind = companies.get(cell)?.kind; return kind !== "linked" && kind !== "created"; }))];
    if (!lost.length) return r;
    const links = r.links?.map(l => ({ ...l, targets: l.targets.filter(cell => !lost.includes(cell)) })).filter(l => l.targets.length);
    return {
      ...r, company: r.company && lost.includes(r.company) ? null : r.company, ...(links ? { links } : {}),
      warnings: [...(r.warnings ?? []), ...lost.map(cell => companies.get(cell)?.kind === "archived" ? `${cell} is archived in Canon, so it is not linked` : companies.get(cell)?.kind === "ambiguous" ? `More than one company is named ${cell}, so it is not linked` : `No company matches ${cell}, so it is not linked`)],
    };
  });
}

/** The field each header fills: by the old CRM's own names when the file came from one, and always the fields an earlier import made from it. */
function matchHeader(object: ImportObject, ext: OrgObjectExtension | undefined, header: readonly string[], moved: boolean, records: readonly string[][]): ImportMapping {
  const def = resolveObjectDef(STANDARD_OBJECTS[object], ext);
  const auto = autoMap(object, def, header, knownHeaders(ext), records);
  if (!moved) return auto;
  const mapping = autoMapMove(object, [...importColumns(object, def), ...MOVE_COLUMNS[object]], header, records);
  const custom = new Set(def.fields.filter(isCustomField).map(f => f.apiName));
  return mapping.map((m, i) => m ?? (custom.has(auto[i] ?? "") ? auto[i] : null));
}

/** What the review step says of a file's money: the currency amounts with none come in as, and amounts Canon can't keep in their own. */
function moneyNotes(def: ResolvedObjectDef, mapping: ImportMapping, records: readonly string[][], currency: string): string[] {
  return mapping.flatMap((apiName, col) => {
    const field = apiName ? def.byApiName.get(apiName) : undefined;
    if (field?.type !== "currency") return [];
    const cells = records.slice(1).map((r) => (r[col] ?? "").trim()).filter(Boolean);
    if (def.apiName === "deal" && field.apiName === "amount") {
      const named = mapping.indexOf("currency");
      const plain = records.slice(1).some((r) => (r[col] ?? "").trim() && !cellCurrencies(r[col]) && !(named >= 0 && (r[named] ?? "").trim()));
      // One sign for several currencies, none of them the workspace's: ¥ is taken for yen, and the note says so.
      const shared = new Set(records.slice(1).flatMap((r) => { const codes = named >= 0 && (r[named] ?? "").trim() ? null : cellCurrencies(r[col] ?? ""); return codes && codes.length > 1 && codes[0] && !codes.includes(currency) ? [codes[0]] : []; }));
      return [
        ...(plain ? [`Amounts with no currency of their own come in as ${currency}.`] : []),
        ...[...shared].map((code) => `Several currencies share the sign on some amounts. Canon takes it for ${code} unless the deal already has another of them. If that is wrong, add a Currency column.`),
      ];
    }
    const other = new Set(cells.flatMap((c) => { const named = cellCurrencies(c); return named && !named.includes(currency) ? [named[0] ?? named[1]!] : []; }));
    return other.size ? [`${field.label} has amounts in ${[...other].join(", ")}. Canon converts nothing, so the same figures come in as ${currency}.`] : [];
  });
}

/** Read the uploaded file and decide what every row does, as the job will. */
async function planFile(ctx: ActionCtx, a: PlanArgs, executing?: ImportScope): Promise<Plan> {
  const target = targetOf(a.object);
  const owner = await ctx.runQuery(internal.csvImports.uploadOwner, { storageId: a.storageId });
  const blob = owner === a.orgId ? await ctx.storage.get(a.storageId) : null;
  if (!blob) throw new ConvexError("The uploaded file is gone; upload it again");
  const { text, encoding } = decodeCsvWithEncoding(await blob.arrayBuffer());
  const records = parseCsv(text);
  if (records.length < 2) throw new ConvexError("The file needs a header row and at least one row");
  if (records.length - 1 > IMPORT_ROWS_MAX) throw new ConvexError(`Import at most ${IMPORT_ROWS_MAX.toLocaleString("en-US")} rows at a time`);
  const header = records[0].map((h) => h.trim());
  // Two CRMs can export the same bytes; their rows are not the same records.
  const importId = importIdOf(a.object, a.source === undefined ? text : `${a.source}\n${text}`);
  const client = clientFor(ctx);
  if (a.source !== undefined && !isMoveKey(a.source)) throw new ConvexError("Name the CRM this file came from");
  const from = a.source === undefined ? null : { ...a, source: a.source };
  const moving: MoveObject | null = !from ? null : target.kind === "deal" ? "deal" : target.object === ACTIVITY || target.kind === "party" ? target.object as MoveObject : null;
  if (from && !moving) throw new ConvexError(`${a.object} can't come from another CRM's files yet`);
  const valueMap = [...(from ? MOVE_VALUES : []), ...Object.entries(a.stageMap ?? {}).map(([from, to]) => ({ field: "stage", from, to })), ...(a.valueMap ?? [])];
  const { pipelines, currency, timezone } = await ctx.runQuery(internal.csvImports.importSettings, { orgId: a.orgId });
  const file = { semicolons: delimiterOf(text) === ";", american: writesMonthFirst(currency, timezone), chosen: a.formats };
  const fit = (columns: readonly Column[], mapping: ImportMapping) => {
    const allowed = new Set(columns.map((f) => f.apiName));
    if (mapping.length !== header.length || mapping.some((m) => m !== null && !allowed.has(m))) throw new ConvexError("The column mapping does not fit this file");
  };

  if (target.kind === "records") {
    if (a.newFields?.length) throw new ConvexError("An import makes new fields on companies, people and deals only. Add the field in Customization first, then match the column to it.");
    if (a.kind !== undefined && !isActivityObject(a.kind)) throw new ConvexError(`${a.kind} is not an activity type`);
    const names = target.object === ACTIVITY ? [...ACTIVITY_OBJECTS] : [target.object];
    const defs: RecordDefs = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await defOf(ctx, a.orgId, n)] as const)));
    if (names.some((n) => defs[n].fields.some((f) => f.required && f.type === "lookup" && f.archivedAt === undefined))) {
      throw new ConvexError(`${STANDARD_OBJECTS[target.object as StandardObjectName]?.pluralLabel ?? target.object} link to other records and cannot be imported from a CSV file`);
    }
    const columns = [...recordColumns(target.object, defs, a.kind), ...(moving ? MOVE_COLUMNS[moving] : [])];
    const mapping = a.mapping ?? (moving ? autoMapMove(moving, columns, header) : autoMapRecord(target.object, columns, header));
    fit(columns, mapping);
    const formats = columnFormats(moveFormatColumns(moving, mapping, recordFormatColumns(target.object, defs, mapping)), records, file);
    const move = from && moving ? await planMove(ctx, client, from, moving, mapping, records, valueMap, [], formats) : null;
    // What a moved row's Type cell became is already one of Canon's types.
    const known = readRecordRows(target.object, defs, move?.read.mapping ?? mapping, move?.read.records ?? records, { kind: a.kind, valueMap: move ? valueMap.filter(m => m.field !== "type" && m.field !== "owner") : valueMap, formats: move ? movedFormats(formats, move.read.mapping) : formats });
    const read = move ? skipArchived(annotate(known, move.read), move.claims) : known;
    const keys = recordKeys(read);
    // A deal an old id led to is known already; the rest are looked up by name.
    const deals = new Map<string, DealRef[]>(move ? [...move.dealRefs].map(([streamId, companyId]) => [streamId, [{ streamId, companyId }]]) : []);
    const [members, companyRows, people] = await Promise.all([
      keys.owners.length ? ctx.runQuery(internal.csvImports.membersByRef, { orgId: a.orgId, refs: keys.owners }) : { matches: [] },
      keys.companies.length ? lookupCompanies(client, a.orgId, keys.companies) : [],
      lookupPeople(client, a.orgId, move ? keys.people.filter(p => p.includes("@")) : keys.people),
    ]);
    for (const cells of chunk(keys.deals.filter(cell => !deals.has(cell)), DEAL_NAMES_BATCH)) {
      for (const d of await ctx.runQuery(internal.csvImports.dealsByRef, { orgId: a.orgId, cells })) deals.set(d.cell, [...(deals.get(d.cell) ?? []), { streamId: d.streamId, companyId: d.companyId }]);
    }
    const again = new Set<number>();
    for (const kind of new Set(read.flatMap((r) => (r.kind === "record" ? [r.object] : [])))) {
      const rows = read.flatMap((r) => (r.kind === "record" && r.object === kind && !r.oldId ? [r.row] : []));
      for (const row of await lookupSeen(ctx, a.orgId, `csv:${importId}:${kind}`, rows)) again.add(row);
    }
    const companies = matchCompanies(keys.companies, companyRows, false);
    if (move) {
      for (const id of move.companies.keys()) companies.set(id, { kind: "linked", companyId: id });
      for (const id of move.people.keys()) people.ids.set(id.toLowerCase(), id);
      for (const r of read) if (r.kind === "record" && r.oldId && move.claims.of.has(r.oldId)) again.add(r.row);
      // Someone named beside no id: the one person by that name at the row's company.
      const named = read.flatMap(r => {
        const company = r.kind === "record" && r.targets.company ? companies.get(r.targets.company) : undefined;
        return r.kind === "record" && r.targets.person && !people.ids.has(r.targets.person) && company?.kind === "linked" ? [{ r, at: company.companyId }] : [];
      });
      const original = (row: number) => { const col = move.read.mapping.indexOf("person"); return move.read.records[row - 1][col]; };
      const found = named.length ? (await lookupNamed(client, a.orgId, named.map(({ r }) => original(r.row)))).ids : new Map<string, string>();
      for (const { r, at } of named) {
        const id = found.get(nameAt(original(r.row), at));
        if (id) {
          r.targets.person = id.toLowerCase();
          people.ids.set(r.targets.person, id);
        }
      }
    }
    const outcomes = classifyRecords(read, defs, {
      members: new Map(members.matches.map((m) => [m.ref, m.userId])), companies, people: people.ids, deals, again,
    }, { allowUntargeted: a.allowUntargeted ?? false });
    return { archived: new Map(), ...(move ? { move: move.provider } : {}), records, fields: [], kept: [], nameOf: rowNames(mapping, records), encoding, columns, header, mapping, importId, formats, notes: target.object === ACTIVITY ? [] : moneyNotes(defs[target.object], mapping, records, currency), object: "records", name: target.object, outcomes };
  }

  const object: ImportObject = target.kind === "deal" ? "deal" : target.object;
  const ext = await extOf(ctx, a.orgId, object);
  let def = resolveObjectDef(STANDARD_OBJECTS[object], ext);
  const own = moving ? MOVE_COLUMNS[moving] : [];
  let mapping = a.mapping ?? matchHeader(object, ext, header, !!from, records);
  fit([...importColumns(object, def), ...own], mapping);
  let fields: PlannedField[] = [];
  let kept: string[] = [];
  if (a.newFields?.length) {
    const reserved = await ctx.runQuery(internal.csvImports.reservedFields, { orgId: a.orgId, object });
    try {
      ({ def, mapping, planned: fields, kept } = planNewFields(object, ext, a.newFields, records, mapping, new Set(reserved)));
    } catch (error) {
      if (error instanceof RegistryError) throw new ConvexError(error.message);
      throw error;
    }
  }
  const columns = [...importColumns(object, def), ...own];
  const formats = columnFormats(moveFormatColumns(moving, mapping, formatColumns(def, mapping)), records, file);
  const move = from && moving ? await planMove(ctx, client, from, moving, mapping, records, valueMap, pipelines, formats) : null;
  let read = readRows(object, def, move?.read.mapping ?? mapping, move?.read.records ?? records, pipelines, valueMap, { formats: move ? movedFormats(formats, move.read.mapping) : formats });
  if (move) read = annotate(read, move.read);
  const sourceOf = (r: { oldId?: string }) => (move && r.oldId ? { provider: move.provider, externalId: r.oldId } : undefined);
  const contact = target.kind === "party" && target.object === "contact";
  const providers = contact && read.some(r => r.kind === "read" && r.links?.some(l => l.op === "promote"))
    ? await ctx.runQuery(internal.csvImports.priorLinkProviders, { orgId: a.orgId, importId }) : [];
  const history = classifySources(importId, mapping, records, providers);
  if (contact && !move && mapping.includes("email")) {
    const key = { orgId: a.orgId, importId, emailColumn: mapping.indexOf("email") };
    const list = mapping.indexOf("companies");
    const single = mapping.indexOf("company");
    if (executing && list >= 0) await ctx.runMutation(internal.csvImports.rememberList, { ...key, userId: executing.userId, column: list });
    if (single >= 0) {
      const columns = history.lists.concat(await ctx.runQuery(internal.csvImports.listColumns, key));
      read = read.map((r): ReadRow => {
        if (r.kind !== "read" || !r.links?.length) return r;
        if (companyIntent(columns, single, i => splitList(records[r.row - 1][i]).length > 0) !== "add") return r;
        return { ...r, links: r.links.map(link => ({ ...link, op: "add" })) };
      });
    }
  }
  if (contact && !move) read = await unfinishedLinks(ctx, a.orgId, importId, mapping, read);
  const singles = contact ? read.flatMap(r => r.kind === "read" && r.links?.some(l => l.field === "company") ? [r] : []) : [];
  // Before 2026-12-24 a person with no email could not be linked, so there is no earlier link of theirs to look for.
  const pending = move ? [] : singles.filter(r => r.key);
  // A concurrent run may remember a list column even if every row fails.
  // Carry only cell presence so the link transaction can check newly remembered columns.
  const populated = new Map<number, string>();
  for (const { row, links } of singles) {
    if (links?.some(l => l.op === "promote")) {
      populated.set(row, records[row - 1].map(cell => splitList(cell).length ? "1" : "0").join(""));
    }
  }
  const legacyContacts = pending.length ? await companyHistory(ctx, client, a.orgId, importId, records.length - 1) : new Set<string>();
  if (legacyContacts.size) {
    const contacts = [...legacyContacts];
    for (let i = 0; i < contacts.length; i += LOOKUP_BATCH) {
      const streams = await lookupClaims(ctx, a.orgId, ID.recordContact, contacts.slice(i, i + LOOKUP_BATCH));
      for (const stream of streams.values()) if (stream) legacyContacts.add(stream);
    }
  }
  const ambiguous = new Set<string>();
  let matches = new Map<string, ImportMatch>();
  let profiled: ReadonlyMap<number, ImportMatch> = new Map();
  const resolved = new Map<number, string>();
  const again = new Set<number>();
  /** What a person archived and this file names, by record: the review step offers to restore it. */
  const archived = new Map<string, string>();
  if (target.kind === "party" && move) {
    const { object } = target;
    const refs = ownerCells(read);
    const owners = new Map(refs.length ? (await ctx.runQuery(internal.csvImports.membersByRef, { orgId: a.orgId, refs })).matches.map(m => [m.ref, m.userId] as const) : []);
    read = read.map((r): ReadRow => {
      if (r.kind !== "read" || !r.owner) return r;
      const ownerId = owners.get(r.owner);
      return ownerId ? { ...r, values: { ...r.values, ownerId } } : { ...r, warnings: [...(r.warnings ?? []), `No active member is ${r.owner}; it comes in without an owner`] };
    });
    const addresses = addressesOf(object, read);
    const holders = new Map<string, Holder>();
    for (const [key, m] of await lookupMatches(client, a.orgId, object, addresses, contact ? ambiguous : undefined)) {
      holders.set(key, { stream: m.stream, recordId: m.recordId, name: "fullName" in m.snapshot ? m.snapshot.fullName : m.snapshot.name });
    }
    for (let i = 0; i < addresses.length; i += CLAIMS_PAGE) {
      for (const { key, stream, name } of await ctx.runQuery(internal.crmMoves.addressHolders, { orgId: a.orgId, object, keys: addresses.slice(i, i + CLAIMS_PAGE) })) {
        holders.set(key, { stream, recordId: holders.get(key)?.recordId ?? null, name: holders.get(key)?.name || name });
      }
    }
    read = settleAddresses(object, read, move.claims, holders);
  }
  if (target.kind === "party") {
    const keysOf = () => read.flatMap(r => r.kind === "read" ? [partyKeyOf(target.object, { ...r, source: sourceOf(r) })] : []);
    const names = new Set(keysOf().flatMap(r => r.key ? [r.key, ...r.aliases] : r.aliases));
    matches = await lookupMatches(client, a.orgId, target.object, [...names], contact ? ambiguous : undefined);
    if (contact) ({ rows: read, found: profiled } = await byProfile(client, a.orgId, read, matches, ambiguous, !move));
    const keys = keysOf();
    const conflicts = new Set<number>();
    const archivedRows = new Map<number, string>();
    for (const row of keys) {
      const match = profiled.get(row.row) ?? (row.key && matches.get(row.key));
      if (match) {
        row.recordId = match.recordId;
        if (match.stream) row.stream = match.stream;
      }
      if (row.aliases.some(email => ambiguous.has(email) || (matches.has(email) && matches.get(email)?.recordId !== row.recordId))) conflicts.add(row.row);
    }
    const shared = contact ? competingEmails(keys) : new Set<number>();
    for (const rows of batchesByCost(keys, row => 1 + row.aliases.length, SEEN_BATCH)) {
      const found = await ctx.runQuery(internal.csvImports.existingParties, { orgId: a.orgId, object: target.object, importId, rows });
      for (const { row, stream } of found.resolved) resolved.set(row, stream);
      for (const row of found.edits) again.add(row);
      for (const row of found.conflicts) conflicts.add(row);
      for (const { row, name } of found.archived) archivedRows.set(row, name);
    }
    for (const [row, name] of archivedRows) archived.set(resolved.get(row) ?? String(row), name);
    if (conflicts.size || shared.size || archivedRows.size) read = read.map(r => {
      const name = archivedRows.get(r.row);
      const message = shared.has(r.row) ? sharedAddress : conflicts.has(r.row) ? changedParty
        : name !== undefined && !a.restoreArchived ? archivedMessage(name) : null;
      return message && r.kind === "read" ? { ...r, identityError: message } : r;
    });
  }
  if (contact) {
    const late = pending.flatMap(r => again.has(r.row) && r.key ? [r.key] : []);
    if (legacyContacts.size && late.length && executing) {
      await settle(ctx, client, a.orgId);
      const refreshed = await lookupMatches(client, a.orgId, "contact", late, ambiguous);
      for (const key of late) {
        const match = refreshed.get(key);
        if (match) matches.set(key, match);
      }
    }
    read = read.map((r): ReadRow => {
      if (r.kind !== "read" || !r.key) return r;
      if (ambiguous.has(r.key)) return { kind: "error", row: r.row, errors: [{ field: "email", message: "More than one person has this email" }] };
      if (!legacyContacts.size || !r.links?.some(l => l.field === "company")) return r;
      const match = matches.get(r.key);
      // Historical acceptance names a contact only. It can complete Company, never Companies.
      const stream = match?.stream ?? resolved.get(r.row);
      const accepted = (match && legacyContacts.has(match.recordId)) || (stream && legacyContacts.has(stream));
      return accepted ? { ...r, links: r.links.filter(l => l.field !== "company") } : r;
    });
  }
  const cells = companyCells(read);
  const accounts = cells.length ? await lookupCompanies(client, a.orgId, cells) : [];
  const companies = matchCompanies(cells, accounts, a.createCompanies ?? false);
  const companyStreams = new Map(accounts.flatMap(c => c.stream ? [[c.id, c.stream] as const] : []));
  const askedAs = (cell: string) => {
    const match = companies.get(cell);
    return match?.kind === "linked" ? companyStreams.get(match.companyId) : match?.kind === "created" || match?.kind === "unmatched" ? cellDomain(cell) : null;
  };
  const cellsAs = new Map<string, string[]>();
  for (const cell of cells) {
    const of = askedAs(cell);
    if (of) cellsAs.set(of, [...cellsAs.get(of) ?? [], cell]);
  }
  const streams = new Set(companyStreams.values());
  const asked = [...cellsAs.keys()];
  for (let i = 0; i < asked.length; i += SEEN_BATCH) {
    const some = asked.slice(i, i + SEEN_BATCH);
    for (const { of, name } of await ctx.runQuery(internal.csvImports.archivedCompanies, { orgId: a.orgId, domains: some.filter(of => !streams.has(of)), streams: some.filter(of => streams.has(of)) })) {
      if (name !== null) archived.set(of, name);
      for (const cell of cellsAs.get(of)!) companies.set(cell, name === null ? { kind: a.createCompanies ? "created" : "unmatched", cell } : a.restoreArchived && cellDomain(cell) ? { kind: "created", cell } : { kind: "archived", name });
    }
  }
  if (move) {
    for (const [id, stream] of move.companies) {
      companies.set(id, { kind: "linked", companyId: id });
      companyStreams.set(id, stream);
    }
    read = dropCompanies(read, companies);
  }
  if (cells.length && !move) {
    const claimed = new Map<string, string | null>();
    const remember = (key: string, stream: string | null) => {
      claimed.set(key, claimed.has(key) && claimed.get(key) !== stream ? null : stream);
    };
    let after: string | null = "";
    do {
      const page: { rows: Array<{ key: string; stream: string | null }>; next: string | null } = await ctx.runQuery(internal.csvImports.legacyCompanyClaims, { orgId: a.orgId, importId, after });
      for (const { key, stream } of page.rows) remember(key, stream);
      after = page.next;
    } while (after !== null);
    const current = await lookupClaims(ctx, a.orgId, `csv:${importId}.company`, cells.map(companyKey), true);
    for (const [key, stream] of current) remember(key, stream);
    // Keep the row intact so classification reserves the first occurrence of each contact email.
    for (const [cell, match] of companies) {
      const stream = claimed.get(companyKey(cell));
      if (stream !== undefined && match.kind !== "archived" && (!stream || match.kind !== "linked" || stream !== companyStreams.get(match.companyId))) {
        companies.set(cell, { kind: "displaced" });
      }
    }
  }
  if (contact) {
    // Nothing but the file row identifies a person with no email, so an edited copy of the file would add them again.
    const unkeyed = read.flatMap(r => {
      if (r.kind !== "read" || r.key || r.oldId || again.has(r.row) || profiled.has(r.row) || typeof r.values.fullName !== "string") return [];
      const at = r.links?.flatMap(l => l.targets.flatMap(cell => {
        const company = companies.get(cell);
        return company?.kind === "linked" ? [company.companyId] : [];
      })) ?? [];
      return at.length ? [{ row: r.row, name: r.values.fullName, at }] : [];
    });
    const known = unkeyed.length ? (await lookupNamed(client, a.orgId, unkeyed.map(r => r.name))).at : new Set<string>();
    const repeats = new Set(unkeyed.flatMap(r => r.at.some(id => known.has(nameAt(r.name, id))) ? [r.row] : []));
    // Nor does anything but a name and a number say who someone from an address book is, even once the card has an email.
    const numbered = move ? [] : read.flatMap(r => r.kind === "read" && !r.identityError && !(r.key && matches.has(r.key)) && !again.has(r.row) && !profiled.has(r.row) && !repeats.has(r.row)
      && typeof r.values.fullName === "string" && allValuesOf(r.values.phone, r.values.additionalPhones).length ? [{ row: r.row, name: r.values.fullName, phones: allValuesOf(r.values.phone, r.values.additionalPhones) }] : []);
    const names = [...new Set(numbered.map(r => r.name))];
    const namesakes = new Map<string, RegisterListRow[]>();
    // Whatever the case it is written in, which takes smaller questions: past an address book's size, only as written.
    const size = names.length > ANY_CASE_NAMES ? LOOKUP_BATCH : FILTERS_MAX;
    for (let i = 0; i < names.length; i += size) for (const p of await rowsWhere(client, a.orgId, "contact", size === LOOKUP_BATCH ? [{ field: "fullName", op: "in", value: names.slice(i, i + size) }]
      : names.slice(i, i + size).map((value, g) => ({ field: "fullName", op: "startsWith", value, orGroup: g + 1 })))) {
      const name = String(p.values.fullName ?? "").toLowerCase();
      namesakes.set(name, [...(namesakes.get(name) ?? []), p]);
    }
    const reached = new Set(numbered.flatMap(r => (namesakes.get(r.name.toLowerCase()) ?? [])
      .some(p => allValuesOf(p.values.phone, p.values.additionalPhones).some(known => r.phones.some(phone => samePhone(known, phone)))) ? [r.row] : []));
    if (repeats.size || reached.size) read = read.map((r): ReadRow => repeats.has(r.row) || reached.has(r.row)
      ? { kind: "skip", row: r.row, reason: `Already ${repeats.has(r.row) ? "at this company" : "in Canon with this name and number"}. ${CHANGE_IN_CANON}` } : r);
  }
  if (target.kind === "party" && target.object === "account") {
    // The same for a company with no website: its name is all an edited copy of the file has to find it by.
    const unkeyed = new Map(read.flatMap(r => r.kind === "read" && !r.key && !r.oldId && !r.identityError && !again.has(r.row) && typeof r.values.name === "string" ? [[r.row, r.values.name.trim()] as const] : []));
    const known = new Set(unkeyed.size ? (await lookupCompanies(client, a.orgId, [...new Set(unkeyed.values())])).map(c => c.name) : []);
    read = read.map((r): ReadRow => known.has(unkeyed.get(r.row) ?? "")
      ? { kind: "skip", row: r.row, reason: "Already in Canon. Add its website to update it from a file." } : r);
  }
  const named = move && target.kind === "party" ? await sameNames(client, a.orgId, target.object, read.filter(r => !again.has(r.row)), companies, matches, move.claims) : profiled;
  const base = { archived, ...(move ? { move: move.provider } : {}), records, fields, kept, nameOf: rowNames(mapping, records), encoding, columns, header, mapping, importId, formats, notes: moneyNotes(def, mapping, records, currency), def, companyStreams };
  if (target.kind === "deal") {
    const refs = ownerCells(read);
    const names = read.flatMap(r => r.kind === "read" ? [r.person, ...(r.others ?? [])].flatMap(p => p?.name && !p.id && !p.email ? [p.name] : []) : []);
    const [deals, people, named, owners] = await Promise.all([
      lookupDeals(ctx, a.orgId, importKeys(read)), lookupPeople(client, a.orgId, personEmails(read)), lookupNamed(client, a.orgId, names),
      refs.length ? ctx.runQuery(internal.csvImports.membersByRef, { orgId: a.orgId, refs }) : { matches: [], unavailable: [] },
    ]);
    return { ...base, object: "deal", contactStreams: new Map([...named.streams, ...people.streams, ...(move?.people ?? [])]), pipelines, currency, invitations: new Map(), unavailable: owners.unavailable, outcomes: classifyDeals(read, deals, companies, pipelines, mapping.includes("company") || mapping.includes("companyId"), def,
      { people: people.ids, named: named.ids, owners: new Map(owners.matches.map((o) => [o.ref, o.userId])),
        ...(move ? { claimed: { of: move.deals, held: new Set([...move.deals.values()].map(d => d.dealId)) } } : {}) }, { currency, skipUnknownOwners: a.skipUnknownOwners, defaults: a.defaults }) };
  }
  return { ...base, object: target.object, legacyContacts, history, populated, outcomes: classify(target.object, def, read, matches, companies, again, named) };
}

const CHANGE_IN_CANON = "Open them in Canon to change them.";

/**
 * The people rows are by their LinkedIn profile, where no email finds them: LinkedIn's own export has none. One person
 * with the profile is updated by one row, and every other row with it is left out and says why, so nobody comes in
 * twice. With `update` off (a CRM move, whose ids say who is who), a row whose profile someone has is left out too.
 */
async function byProfile(client: RecordClient, ws: string, rows: ReadRow[], matches: ReadonlyMap<string, ImportMatch>, ambiguous: ReadonlySet<string>, update: boolean) {
  type Read = Extract<ReadRow, { kind: "read" }>;
  const groups = new Map<string, Read[]>();
  const emailed = (r: Read) => (r.key ? matches.get(r.key) : undefined);
  const profiled = (r: Read) => typeof r.values.linkedinUrl === "string";
  /** The row that finds each person by email: the first by the one Canon writes to, else the first. */
  const rowOf = new Map<string, Read>();
  for (const r of rows) {
    if (r.kind !== "read" || r.identityError || (r.key && ambiguous.has(r.key))) continue;
    const person = emailed(r);
    if (person) {
      const first = rowOf.get(person.recordId), main = normalizeEmail("email" in person.snapshot ? person.snapshot.email ?? "" : "");
      if (!first || (first.key !== main && r.key === main)) rowOf.set(person.recordId, r);
    }
    const profile = !r.oldId && typeof r.values.linkedinUrl === "string" && linkedinKey(r.values.linkedinUrl, "contact");
    if (profile) groups.set(profile, [...groups.get(profile) ?? [], r]);
  }
  const found = new Map<number, ImportMatch>(), changed = new Map<number, ReadRow>();
  const skip = (r: Read, reason: string) => changed.set(r.row, { kind: "skip", row: r.row, reason });
  /** The latest day the repeats of a row say its person was last contacted, by that row. */
  const contacted = new Map<number, string>();
  const repeat = (r: Read, of: Read, what: string) => {
    const day = r.values.lastContactedOn;
    if (typeof day === "string" && day > (contacted.get(of.row) ?? "")) contacted.set(of.row, day);
    skip(r, `Same ${what} as row ${of.row}`);
  };
  const holders = new Map((groups.size ? await client.profileHolders(ws, [...groups.keys()]) : []).map(h => [h.key, h]));
  const ids = update ? [...holders.values()].flatMap(h => h.id && h.people === 1 && !groups.get(h.key)!.every(emailed) ? [h.id] : []) : [];
  const people = new Map<string, RegisterListRow>();
  for (let i = 0; i < ids.length; i += LOOKUP_BATCH) for (const p of await matchingRows(client, ws, "contact", "id", ids.slice(i, i + LOOKUP_BATCH))) people.set(p.id, p);
  /** The rows matched here, by the file's email for them. */
  const written = new Map<string, Read>();
  for (const [profile, same] of groups) {
    const holder = holders.get(profile), person = people.get(holder?.id ?? "");
    const loose = same.filter(r => !emailed(r));
    // Rows with two of someone's addresses are one person, written once. A repeated address is classify's to say.
    for (const r of same) {
      const main = rowOf.get(emailed(r)?.recordId ?? "");
      if (main && main.key !== r.key && profiled(main)) repeat(r, main, "person");
      else if (emailed(r) && holder?.id && holder.people === 1) {
        // Someone's profile stays theirs, and as it is written.
        const values = { ...r.values };
        delete values.linkedinUrl;
        const theirs = holder.id !== emailed(r)!.recordId;
        changed.set(r.row, { ...r, values, ...(theirs ? { warnings: [...(r.warnings ?? []), "Someone else in Canon has this LinkedIn profile, so it was left out"] } : {}) });
      }
    }
    if (holder && !person) {
      for (const r of loose) skip(r, (holder.people ?? 1) > 1 ? `${holder.people} people in Canon have this LinkedIn profile. Merge them, then import this row again.` : `Already in Canon with this LinkedIn profile. ${CHANGE_IN_CANON}`);
      continue;
    }
    const by = rowOf.get(person?.id ?? same.map(emailed).find(Boolean)?.recordId ?? "");
    if (by && profiled(by) && !same.includes(by)) {
      for (const r of loose) skip(r, `Row ${by.row} is this person by email, with another LinkedIn profile. Check both rows.`);
      continue;
    }
    const lead = by ?? loose.find(r => r.key) ?? loose.find(r => r.values.fullName) ?? loose.at(0);
    for (const r of loose) if (lead && r !== lead) repeat(r, lead, by && person ? "person" : "LinkedIn profile");
    if (!lead || !person || by) continue;
    // The profile says who this is, so the file's email is only one more address of theirs, beside any they have. The
    // profile on record stays as it is written.
    const values = { ...lead.values };
    delete values.linkedinUrl;
    if (lead.key) {
      written.set(lead.key, lead);
      if (person.values.email) {
        delete values.email;
        values.additionalEmails = [...new Set([...allValuesOf(null, person.values.additionalEmails), ...allValuesOf(null, values.additionalEmails), lead.key].map(normalizeEmail))];
      }
    }
    found.set(lead.row, matchOf("contact", person));
    changed.set(lead.row, { ...lead, key: null, values });
  }
  for (const r of rows) {
    const lead = r.kind === "read" && !r.oldId && !r.identityError && !profiled(r) && r.key && !changed.has(r.row) ? written.get(r.key) : undefined;
    if (lead) repeat(r as Read, lead, "email");
  }
  return { rows: rows.map((r): ReadRow => {
    const now = changed.get(r.row) ?? r, day = contacted.get(r.row);
    return now.kind === "read" && day && day > String(now.values.lastContactedOn ?? "") ? { ...now, values: { ...now.values, lastContactedOn: day } } : now;
  }), found };
}

/**
 * The record a moved row is by its name, when nothing else says: the only one in Canon with it, for the only row that
 * has it. A person's name counts at their company. A record with an id of this CRM, or its own website or email, is another.
 */
async function sameNames(client: RecordClient, ws: string, object: PartyObject, rows: readonly ReadRow[], companies: ReadonlyMap<string, CompanyMatch>, matches: ReadonlyMap<string, ImportMatch>, claims: Claims) {
  const field = object === "account" ? "name" : "fullName";
  const asked = rows.flatMap(r => {
    if (r.kind !== "read" || !r.oldId || r.identityError || claims.of.has(r.oldId) || (r.key && matches.has(r.key))) return [];
    const name = typeof r.values[field] === "string" ? r.values[field].trim() : "";
    const company = r.links?.[0] && companies.get(r.links[0].targets[0]);
    const at = object === "account" ? "" : company?.kind === "linked" ? company.companyId : null;
    return name && at !== null ? [{ row: r.row, key: r.key, name, at: nameAt(name, at) }] : [];
  });
  const out = new Map<number, ImportMatch>();
  if (!asked.length) return out;
  // A record another row leads to by its website or email is that row's.
  const theirs = new Set(rows.flatMap(r => (r.kind === "read" && r.key && matches.get(r.key)?.recordId) || []));
  const count = <T,>(all: readonly T[], keyOf: (x: T) => string) => { const by = new Map<string, T[]>(); for (const x of all) by.set(keyOf(x), [...(by.get(keyOf(x)) ?? []), x]); return by; };
  const names = [...new Set(asked.map(r => r.name))];
  const found: RegisterListRow[] = [];
  for (let i = 0; i < names.length; i += LOOKUP_BATCH) found.push(...await matchingRows(client, ws, object, field, names.slice(i, i + LOOKUP_BATCH)));
  const records = count(found, r => nameAt(String(r.values[field] ?? ""), object === "account" ? "" : r.accountId ?? ""));
  for (const [at, same] of count(asked, r => r.at)) {
    const held = records.get(at) ?? [];
    const [row] = same, [record] = held;
    if (same.length !== 1 || held.length !== 1 || theirs.has(record.id) || (record.stream && claims.held.has(record.stream))) continue;
    if (row.key && record.values[object === "account" ? "domain" : "email"]) continue;
    out.set(row.row, matchOf(object, record));
  }
  return out;
}

/** Check the named records themselves. Following a merge here would validate the survivor instead. */
async function partyProblem(ctx: QueryCtx, orgId: Id<"organizations">, object: PartyObject, ids: readonly string[]) {
  const streams = new Map<Id<"canonEntities">, string>();
  const unavailable = { message: "The matched record is no longer available", refuseSeed: false };
  for (const id of new Set(ids)) {
    const stream = ctx.db.normalizeId("canonEntities", id);
    if (stream) {
      if (!streams.has(stream)) streams.set(stream, id);
      continue;
    }
    if (!id.startsWith(object === "account" ? "acc_" : "con_")) return unavailable;
    // A register row can be unworked, or its stream may not have projected yet. Check both original identities.
    const provider = object === "account" ? ID.recordAccount : ID.recordContact;
    const projected = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", q =>
      q.eq("orgId", orgId).eq("projectionId", id)).take(2);
    const linked = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", q =>
      q.eq("orgId", orgId).eq("provider", provider).eq("externalId", id)).take(2);
    if (projected.length > 1 || linked.length > 1) return { message: "The record has conflicting identities. Review it again.", refuseSeed: true };
    if (projected[0]) streams.set(projected[0]._id, id);
    if (linked[0]) streams.set(linked[0].entityId, id);
  }
  let problem = null;
  for (const [streamId, id] of streams) {
    const entity = await ctx.db.get(streamId);
    if (!entity || entity.orgId !== orgId || entity.entityType !== object) {
      problem = unavailable;
      continue;
    }
    if (entity.mergedInto) return { message: mergedAwayMessage(id), refuseSeed: true };
    const row = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", q => q.eq("orgId", orgId).eq("streamId", streamId)).unique();
    if (row && row.lifecycle.status !== "active") problem = { message: "The matched record is no longer active", refuseSeed: false };
  }
  return problem;
}

async function unavailableParty(ctx: QueryCtx, orgId: Id<"organizations">, object: PartyObject, ids: readonly string[]): Promise<string | null> {
  return (await partyProblem(ctx, orgId, object, ids))?.message ?? null;
}

// The ledger can accept a subset of a source's values. Refuse a denied CSV row before claiming any IDs.
function ownershipError(rights: ImportRights, object: PartyObject | "opportunity", fields: string[]): string | null {
  const denied = fields.find(field => !mayWrite("import", field, rights.ownership, object));
  return denied ? `This workspace does not allow imports to write ${object}.${denied}` : null;
}

const linkError = (rights: ImportRights) => importWriteError(rights.access, "contact", "edit", ["accountId"])
  ?? ownershipError(rights, "contact", ["accountId"]);
const autoError = (rights: ImportRights, cell: string) => autoCompanyError(rights.access, cell)
  ?? ownershipError(rights, "account", cellDomain(cell) ? ["name", "domain"] : ["name"]);

function partyWriteError(rights: ImportRights, object: PartyObject, row: Extract<RowOutcome, { kind: "create" | "update" }>) {
  const fields = Object.keys(row.values);
  const message = importWriteError(rights.access, object, row.kind === "update" || row.again ? "edit" : "create", fields)
    ?? ownershipError(rights, object, fields);
  if (message || !row.links?.length) return message;
  const denied = linkError(rights);
  if (denied) return denied;
  const targets = row.links.flatMap(instruction => instruction.targets);
  const keys = targets.map(t => t.kind === "linked" ? t.companyId : companyKey(t.cell));
  if (new Set(keys).size > EDGES_PER_RECORD_MAX) return `A contact can have at most ${EDGES_PER_RECORD_MAX} companies`;
  for (const link of targets) {
    if (link.kind !== "created") continue;
    const error = autoError(rights, link.cell);
    if (error) return error;
  }
  return null;
}

function recordWriteError(access: Access, row: { object: string; values: object; createdAt: number | null }, edit: boolean) {
  const fields = Object.keys(row.values);
  if (!edit && row.createdAt !== null) fields.push("createdAt");
  return importWriteError(access, row.object, edit ? "edit" : "create", fields);
}

async function planImport(ctx: ActionCtx, args: Omit<PlanArgs, "orgId">, scope?: ImportScope): Promise<Plan> {
  const actor = { object: args.object, scope, newFields: !!args.newFields?.length };
  // Matching reads the entire register, even for a preview. Recheck access after the potentially long read.
  const initial = await ctx.runQuery(internal.csvImports.importer, actor);
  refuseNarrowed(initial.access, "a CSV import, which matches every record");
  const plan = await planFile(ctx, { ...args, orgId: initial.orgId }, scope);
  const rights = await ctx.runQuery(internal.csvImports.importer, actor);
  const { orgId, userId, access } = rights;
  if (args.restoreArchived && plan.archived.size && !(may(access, "account", "delete") && may(access, "contact", "delete"))) throw new ConvexError("Your role cannot restore archived companies and people");
  if (orgId !== initial.orgId || userId !== initial.userId) throw new ConvexError("The importing member changed. Review the file again.");
  const checked = <T extends { row: number }>(row: T, message: string | null) =>
    message ? { kind: "error" as const, row: row.row, errors: [{ field: "permission", message }] } : row;
  // A blank line is no row: a file has them at its end, and where it was read from a sheet, for the lines left out of it.
  const written = <T extends { kind: string; row: number }>(rows: readonly T[]) => rows.filter(row => row.kind !== "skip" || plan.nameOf(row.row) !== undefined);
  if (plan.object === "deal") {
    const { pipelines, currency } = plan;
    const unavailable = new Set(plan.unavailable);
    const approved = new Set(args.addOwners);
    plan.outcomes = written(plan.outcomes).map(row => {
      if (row.kind !== "create" && row.kind !== "update") return row;
      const email = row.ownerMiss && MEMBER_EMAIL.test(row.ownerMiss) ? normalizeEmail(row.ownerMiss) : null;
      const create = row.company?.kind === "created" ? row.company.cell : undefined;
      const input = dealWire(row, row.company?.kind === "linked" ? row.company.companyId : null);
      const denied = dealWriteError(rights, pipelines, currency, input, create);
      if (denied || !email || unavailable.has(email)) return checked(row, denied);
      const assignment = dealWriteError(rights, pipelines, currency, input, create, true);
      if (!assignment) plan.invitations.set(email, { email, input, ...(create ? { create } : {}) });
      return checked(row, approved.has(email) ? assignment : null);
    });
  } else if (plan.object === "records") {
    plan.outcomes = written(plan.outcomes).map(row => row.kind === "create" ? checked(row, recordWriteError(access, row, !!row.again)) : row);
  } else {
    const object = plan.object;
    plan.outcomes = written(plan.outcomes).map(row => row.kind === "create" || row.kind === "update" ? checked(row, partyWriteError(rights, object, row)) : row);
  }
  return plan;
}

function newOwnerEmails(plan: Plan): string[] {
  if (plan.object !== "deal") return [];
  return [...plan.invitations.keys()];
}

const UPDATED_NAMES_MAX = 20;

/** The deals a file changes because one in Canon has the same name: nothing else says they are the same deal. */
function updatedByName(plan: Plan): string[] {
  const names = plan.object === "deal" ? plan.outcomes.flatMap((o) => (o.kind === "update" && !o.match.byId ? [o.key ?? ""] : [])) : [];
  const more = names.length - UPDATED_NAMES_MAX;
  return names.length ? [`Updates ${names.length === 1 ? "a deal" : `${names.length} deals`} already in Canon, found by name: ${names.slice(0, UPDATED_NAMES_MAX).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`] : [];
}

/** The other imports this file has columns for, and which: a list of prospects holds companies, people and deals. And what each column could be kept as. */
async function alsoIn(ctx: ActionCtx, plan: Plan, moved: boolean): Promise<{ also: Array<{ object: ImportObject; columns: number[] }>; columns: Array<ColumnProposal & { unknown: boolean }> }> {
  if (plan.object === "records") return { also: [], columns: [] };
  const current = plan.object;
  // Another CRM exports each kind of record in a file of its own.
  const held = await Promise.all(IMPORT_OBJECTS.filter(object => !moved || object === current).map(async object => {
    const rights = await ctx.runQuery(internal.csvImports.importer, { object }).catch(() => null);
    if (!rights) return { object, ext: undefined, columns: [] };
    const ext = await extOf(ctx, rights.orgId, object);
    const def = resolveObjectDef(STANDARD_OBJECTS[object], ext);
    const known = knownHeaders(ext);
    return { object, ext, columns: object === current ? matchHeader(object, ext, plan.header, moved, plan.records).flatMap((m, i) => m ? [i] : []) : columnsFor(object, def, plan.header, known, plan.records) };
  }));
  const here = held.filter(o => o.object === current || o.columns.length);
  const matched = new Set(here.flatMap(o => o.columns));
  const company = companyColumnOf(resolveObjectDef(STANDARD_OBJECTS.account, undefined), plan.header);
  const columns = proposeColumns(current, new Map(here.map(o => [o.object, o.ext])), moved ? [plan.header.map(h => plainHeader(current, h)), ...plan.records.slice(1)] : plan.records, plan.header.map((_, i) => i), company);
  return {
    also: here.flatMap(({ object, columns }) => object === current ? [] : [{ object, columns }]),
    columns: columns.map(c => ({ ...c, unknown: c.type !== null && !matched.has(c.column) && !(moved && isAnothers(current, plan.header[c.column])) })),
  };
}

const reviewArgs = {
  /** Restore the archived companies and people the file names (preview's `archived`), and import their rows. */
  restoreArchived: v.optional(v.boolean()),
  /** `to` is an option's value or label; empty leaves the cell out (a deal with that stage is not imported). */
  valueMap: v.optional(v.array(v.object({ field: v.string(), from: v.string(), to: v.string() }))),
  stageMap: v.optional(v.record(v.string(), v.string())),
  defaults: v.optional(v.object({ closeDate: v.optional(v.string()), stage: v.optional(v.string()) })),
  /** Columns with no field to keep as new custom fields. The import makes each with the first row that fills it. */
  newFields: v.optional(v.array(newColumnArg)),
  /** The CRM the file was exported from, by its key (lib/objects/csvMove.ts moveKey): its ids then say which record a row is. */
  source: v.optional(v.string()),
  /** The file's amounts are in cents. */
  cents: v.optional(v.boolean()),
  /** How a column is written, by its position, where the file doesn't settle it (preview's `formats`): "comma" reads 12.000 as twelve thousand. */
  formats: v.optional(v.array(v.object({ column: v.number(), as: v.union(v.literal("dot"), v.literal("comma"), v.literal("dayFirst"), v.literal("monthFirst")) }))),
};

/** The file's columns, their mapping (auto-matched when none is given; empty for a column kept as a new field, as start takes it), and what the import would do. Nothing is written. */
export const preview = action({
  args: {
    object: objectArg, storageId: v.id("_storage"), mapping: v.optional(mappingArg), createCompanies: v.optional(v.boolean()),
    kind: v.optional(v.string()), allowUntargeted: v.optional(v.boolean()), skipUnknownOwners: v.optional(v.boolean()), ...reviewArgs,
  },
  handler: async (ctx, args): Promise<Omit<ImportPreview, "problems"> & { unknownStages: Array<{ value: string; rows: number }>; problems: Array<ImportPreview["problems"][number] & { name?: string }>; archived: { count: number; names: string[]; mayRestore: boolean }; also: Array<{ object: ImportObject; columns: number[] }>; columns: Array<ColumnProposal & { unknown: boolean }>; cameIn: string[]; kept: string[]; encodingWarning?: string; newOwners: string[]; header: string[]; mapping: ImportMapping; fields: Column[]; formats: FormatReading[]; notes: string[] }> => {
    const plan = await planImport(ctx, args);
    const encodingWarning = plan.encoding === "windows-1252"
      ? READ_AS_WINDOWS
      : undefined;
    const summary = summarize(plan.outcomes);
    const problems = summary.problems.map(p => ({ ...p, name: plan.nameOf(p.row) }));
    const { access } = await ctx.runQuery(internal.csvImports.importer, { object: args.object });
    const archived = { count: plan.archived.size, names: [...plan.archived.values()].slice(0, 5), mayRestore: may(access, "account", "delete") && may(access, "contact", "delete") };
    // A page opened before a release reads a deal's stages here, not in `unknownValues`.
    const unknownStages = summary.unknownValues.filter((u) => u.field === "stage").map(({ value, rows }) => ({ value, rows }));
    return { ...summary, unknownStages, archived, problems, ...await alsoIn(ctx, plan, args.source !== undefined), cameIn: await ctx.runQuery(internal.csvImports.cameIn, { storageId: args.storageId }), kept: plan.kept, encodingWarning, newOwners: newOwnerEmails(plan), header: plan.header, mapping: plan.mapping.map((m) => plan.fields.some((f) => f.field.apiName === m) ? null : m), fields: plan.columns, formats: formatReadings(plan.formats), notes: [...plan.notes, ...updatedByName(plan)] };
  },
});

const startArgs = {
  object: objectArg, storageId: v.id("_storage"), mapping: mappingArg, createCompanies: v.optional(v.boolean()),
  kind: v.optional(v.string()), allowUntargeted: v.optional(v.boolean()), skipUnknownOwners: v.optional(v.boolean()),
  ...reviewArgs, addOwners: v.optional(v.array(v.string())),
  /** What the person calls the file, shown under Past imports. With `source`: also the CRM's name, as the move's page lists it. */
  fileName: v.optional(v.string()), sourceLabel: v.optional(v.string()),
};

export const start = action({
  args: startArgs,
  handler: async (ctx, args): Promise<{ jobId: Id<"backgroundJobs"> }> => {
    await requireWritableAgent(ctx);
    return ctx.runMutation(internal.csvImports.enqueue, args);
  },
});

/** Claim and schedule together so a lost response or double submit follows the same job. */
export const enqueue = internalMutation({
  args: startArgs,
  handler: async (ctx, args): Promise<{ jobId: Id<"backgroundJobs"> }> => {
    const { actor: who } = await requireImporter(ctx, args.object, undefined, !!args.newFields?.length);
    const target = targetOf(args.object);
    if (args.addOwners) {
      if (!can(who, "members.manage")) throw new ConvexError(refusal("members.manage"));
      if (target.kind !== "deal" || args.skipUnknownOwners) throw new ConvexError("Invalid owner choice");
    }
    const claim = await ctx.db.query("csvUploads").withIndex("by_storageId", q => q.eq("storageId", args.storageId)).unique();
    if (!claim || claim.orgId !== who.orgId) throw new ConvexError("Upload not found");
    if (claim.jobId) {
      const job = await ctx.db.get(claim.jobId);
      const scheduled = claim.scheduledId && await ctx.db.system.get(claim.scheduledId);
      if (job && (job.status === "completed" || (job.status !== "failed" && scheduled && scheduled.state.kind !== "failed" && scheduled.state.kind !== "canceled"))) {
        return { jobId: job._id };
      }
      // Its records are saved, so there is nothing left to run.
      if (job && importSaved(job)) {
        const now = Date.now();
        await ctx.db.patch(job._id, { ...abandonedOutcome(job), updatedAt: now, completedAt: now });
        return { jobId: job._id };
      }
      if (job?.status === "processing") {
        await ctx.db.patch(job._id, {
          status: "failed", error: "The background import was interrupted.", updatedAt: Date.now(), completedAt: Date.now(),
          phases: job.phases.map(phase => ({ ...phase, status: "failed" as const })),
        });
      }
    }
    if (await undoRunning(ctx, who.orgId)) throw new ConvexError("An import is being undone. Start this one when that finishes.");
    const label = args.object === ACTIVITY ? "activities" : STANDARD_OBJECTS[args.object as StandardObjectName].pluralLabel.toLowerCase();
    const now = Date.now();
    const jobId = await ctx.db.insert("backgroundJobs", {
      orgId: who.orgId, csvObject: args.object, kind: "contact_sweep", title: `Import ${label}`, detail: "Reading the file…",
      href: target.kind === "deal" ? "/dashboard/deals" : `/dashboard/records/${args.object === ACTIVITY ? args.kind ?? "task" : args.object}`,
      phases: [{ key: "rows", label: "Rows", status: "processing" }], status: "processing", startedAt: now, updatedAt: now,
    });
    // One file taken through companies, people and deals is one entry under Past imports, so its content names it.
    const fileId = (await ctx.db.system.get(args.storageId))?.sha256 ?? args.storageId;
    const runId = await ctx.db.insert("csvImportRuns", {
      orgId: who.orgId, jobId, userId: who._id, object: args.object, fileId, ...(args.fileName?.trim() ? { fileName: args.fileName.trim().slice(0, 200) } : {}),
      reading: importIdOf(args.object, JSON.stringify([args.kind ?? null, args.mapping, args.valueMap ?? [], args.stageMap ?? [], args.defaults ?? null, ...(args.newFields?.length ? [args.newFields] : []), ...(args.formats?.length ? [args.formats] : []), ...(args.source === undefined ? [] : [args.source])])),
      startedAt: now, membersAdded: 0, created: {}, changed: {},
    });
    const scheduledId = await ctx.scheduler.runAfter(0, internal.csvImports.run, { ...args, jobId, runId, orgId: who.orgId, userId: who._id });
    await ctx.db.patch(claim._id, { jobId, scheduledId });
    await ctx.db.patch(runId, { scheduledId });
    if (args.source !== undefined) {
      if (!isMoveKey(args.source)) throw new ConvexError("Name the CRM this file came from");
      await rememberFile(ctx, {
        orgId: who.orgId, source: args.source, label: args.sourceLabel, choices: args.valueMap ?? [],
        file: { object: args.object, ...(args.kind ? { kind: args.kind } : {}), name: (args.fileName ?? label).slice(0, 200), jobId, at: now },
      });
    }
    return { jobId };
  },
});

/**
 * Close an import whose action died while it waited for the record lists. Scheduled in the transaction that records the
 * wait, so every reader of the job learns it from the job. An import that recorded its own outcome is left alone.
 */
export const closeAbandoned = internalMutation({
  args: { jobId: v.id("backgroundJobs") },
  handler: async (ctx, { jobId }) => {
    const job = await ctx.db.get(jobId);
    if (!job || !importSaved(job)) return;
    const now = Date.now();
    await ctx.db.patch(jobId, { ...abandonedOutcome(job), updatedAt: now, completedAt: now });
  },
});

/** Record that every row is saved and the import now waits for the record lists, and schedule the close in case it dies there. */
export const waitForLists = internalMutation({
  args: { jobId: v.id("backgroundJobs"), detail: v.string(), total: v.number(), failuresIncomplete: v.boolean() },
  handler: async (ctx, { jobId, detail, total, failuresIncomplete }) => {
    await ctx.db.patch(jobId, {
      detail, updatedAt: Date.now(), ...(failuresIncomplete ? { csvFailuresIncomplete: true } : {}),
      phases: [
        { key: "rows", label: "Rows", status: "completed", done: total, total },
        { key: "sync", label: "Record lists", status: "processing" },
      ],
    });
    await ctx.scheduler.runAfter(LISTS_CLOSE_MS, internal.csvImports.closeAbandoned, { jobId });
  },
});

const values = v.record(v.string(), fieldValue);
// `prior`: what the register showed for the fields the row writes, by API name.
const matchArg = v.object({ recordId: v.string(), stream: v.union(v.string(), v.null()), snapshot: v.record(v.string(), v.union(v.string(), v.number())), prior: v.optional(values) });
const sourceArg = v.object({ company: v.string(), companies: v.string() });
const instruction = v.union(
  v.object({ field: v.literal("company"), op: v.literal("promote"), targets: v.array(v.string()) }),
  v.object({ field: v.union(v.literal("company"), v.literal("companies")), op: v.literal("add"), targets: v.array(v.string()) }),
);
const fieldCheck = v.object({
  field: v.union(v.literal("company"), v.literal("companies")), provider: v.string(),
  targets: v.array(v.string()), streams: v.array(v.string()), create: v.array(v.string()),
});
type FieldCheck = typeof fieldCheck.type;
const linkCheck = v.optional(v.object({ priorAccountId: v.optional(v.string()), fields: v.array(fieldCheck) }));
/** The old CRM's id of a moved row, claimed with the write. */
const sourceId = v.optional(v.object({ provider: v.string(), externalId: v.string() }));
const writeRow = v.union(
  v.object({ kind: v.literal("create"), row: v.number(), key: v.union(v.string(), v.null()), values, link: linkCheck, source: sourceId }),
  v.object({ kind: v.literal("update"), row: v.number(), key: v.union(v.string(), v.null()), values, match: matchArg, link: linkCheck, source: sourceId }),
);
const dealValues = v.record(v.string(), v.union(v.string(), v.number(), v.boolean(), v.null()));
const companyArg = v.union(v.string(), v.null());
// `ownerId`: the member the row's Owner cell names (a new deal is the importer's without one). `columns`: values the
// deals row holds and the ledger doesn't (DealColumns), written on the row.
const dealColumns = v.optional(v.object({
  revenueType: v.optional(v.union(v.literal("one_time"), v.literal("recurring"))), contractLengthMonths: v.optional(v.number()), products: v.optional(v.array(v.string())),
}));
const dealRow = v.union(
  v.object({ kind: v.literal("create"), row: v.number(), values: dealValues, companyId: companyArg, companyStream: v.optional(v.string()), ownerId: v.optional(v.string()), columns: dealColumns, hasMembers: v.optional(v.boolean()), source: sourceId, createdAt: v.optional(v.number()) }),
  v.object({ kind: v.literal("update"), row: v.number(), values: dealValues, companyId: companyArg, companyStream: v.optional(v.string()), dealId: v.string(), ownerId: v.optional(v.string()), columns: dealColumns, source: sourceId, byId: v.optional(v.boolean()) }),
);
type DealRow = typeof dealRow.type;
type Tally = { created: number; updated: number; unchanged: number; failed: Array<{ row: number; message: string }> };

const ownerRequest = v.object({ email: v.string(), input: dealRow, create: v.optional(v.string()) });
type OwnerRequest = typeof ownerRequest.type;

export const resolveOwners = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), requests: v.array(ownerRequest),
    jobId: v.id("backgroundJobs"), offset: v.number(), total: v.number(), previouslyAdded: v.number(),
  },
  handler: async (ctx, a) => {
    const { actor, access } = await requireImporter(ctx, "deal", a);
    if (!can(actor, "members.manage")) throw new ConvexError(refusal("members.manage"));
    const rights = { access, ownership: await importOwnership(ctx, a.orgId) };
    const pipelines = await orgPipelines(ctx, a.orgId), currency = await workspaceCurrency(ctx, a.orgId);
    const resolved = [];
    for (const request of a.requests) {
      const message = dealWriteError(rights, pipelines, currency, request.input, request.create, true);
      if (message) throw new ConvexError(message);
      const email = normalizeEmail(request.email);
      const existing = await ctx.db.query("users").withIndex("by_orgId_email", q => q.eq("orgId", a.orgId).eq("email", email)).take(2);
      if (existing.length) {
        if (existing.length !== 1 || !await userBelongsToOrg(ctx, existing[0], a.orgId)) {
          throw new ConvexError(`Check the inactive or duplicate member ${email} in Settings before retrying.`);
        }
        resolved.push({ email, id: existing[0]._id, added: false });
      } else {
        const name = email.split("@")[0].split(/[._-]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(" ");
        const id = await addNoLoginMember(ctx, actor, { name: name || email, email });
        resolved.push({ email, id, added: true });
      }
    }
    const added = a.previouslyAdded + resolved.filter(owner => owner.added).length;
    const run = await ctx.db.query("csvImportRuns").withIndex("by_jobId", q => q.eq("jobId", a.jobId)).unique();
    if (run && added > run.membersAdded) await ctx.db.patch(run._id, { membersAdded: added });
    await ctx.db.patch(a.jobId, {
      detail: `Resolved ${a.offset + resolved.length} of ${a.total} owners. Added ${added} ${added === 1 ? "member" : "members"} without login. Preparing deals.`,
      updatedAt: Date.now(),
    });
    return resolved;
  },
});

function dealWriteError(rights: ImportRights, pipelines: readonly Pipeline[], currency: string, row: DealRow, createCompany?: string, assignOwner = false): string | null {
  const { access } = rights;
  // Name and company are match keys, never edited. Roles govern explicit inputs. Ownership also governs defaults.
  const byId = row.kind === "update" && row.byId;
  const fields = Object.keys(row.values).filter(key => row.kind === "create" || byId || (key !== "name" && key !== "companyId"));
  fields.push(...Object.keys(row.columns ?? {}));
  if (row.ownerId || assignOwner) fields.push("ownerId");
  if (byId && row.companyId) fields.push("companyId");
  if (row.kind === "create") {
    if (createCompany || row.companyId) fields.push("companyId");
    if (row.hasMembers && !may(access, "deal", "edit")) return "Your role cannot add people to deals";
  }
  const denied = importWriteError(access, "deal", row.kind === "create" ? "create" : "edit", fields)
    ?? (createCompany ? autoError(rights, createCompany) : null);
  if (denied) return denied;
  if (row.kind === "create") {
    const plan = planDealCreate(pipelines, dealCreateInput(row.values, row.columns), currency);
    if (!plan.ok) return plan.error;
    fields.push(...Object.keys(plan.deal), "ownerId", "revenueType");
  } else {
    const edited = { ...row.values };
    if (!byId) {
      delete edited.name;
      delete edited.companyId;
    }
    fields.push(...Object.keys(withStageOutcome(pipelines, edited)));
  }
  return ownershipError(rights, "opportunity", fields);
}

async function dealOwner(ctx: QueryCtx, orgId: Id<"organizations">, id: string) {
  const ownerId = ctx.db.normalizeId("users", id);
  const owner = ownerId && await ctx.db.get(ownerId);
  return owner && await userBelongsToOrg(ctx, owner, orgId) ? owner : null;
}

const departedOwner = "The deal's owner is no longer a member of this workspace";

/** A deal row's values as the deal ledger takes them (no deal import field holds a list). */
const factValues = (values: PartyValues): Record<string, FactValue> =>
  Object.fromEntries(Object.entries(values).flatMap(([k, val]) => (typeof val === "object" && val !== null ? [] : [[k, val]])));

function dealWire(o: Extract<DealOutcome, { kind: "create" | "update" }>, companyId: string | null, provider?: string): DealRow {
  const common = {
    ...(provider && o.oldId ? { source: { provider, externalId: o.oldId } } : {}),
    row: o.row, values: factValues(o.values), companyId, ...(o.ownerId ? { ownerId: o.ownerId } : {}), ...(o.columns ? { columns: o.columns } : {}),
  };
  return o.kind === "create" ? { ...common, kind: "create", hasMembers: !!o.members?.length, ...(o.createdAt !== undefined ? { createdAt: o.createdAt } : {}) }
    : { ...common, kind: "update", dealId: o.match.dealId, ...(o.match.byId ? { byId: true } : {}) };
}

type PlannedParty = Extract<RowOutcome, { kind: "create" | "update" }>;

/** Fields the ledger settles with an address, whichever of them the file has. */
const ADDRESS_FIELDS = ["email", "additionalEmails", "emailStatus", "phone", "additionalPhones"];

function wire(row: PlannedParty, provider?: string): typeof writeRow.type {
  const values = toStored(row.values);
  const source = provider && row.oldId ? { source: { provider, externalId: row.oldId } } : {};
  const shown = row.kind === "update" ? row.match.shown ?? {} : {};
  const prior = Object.fromEntries([...new Set([...Object.keys(row.values), ...ADDRESS_FIELDS])].flatMap((field) => {
    const value = shown[field];
    return value === undefined || value === null || value === "" ? [] : [[field, value]];
  }));
  return row.kind === "create"
    ? { kind: "create", row: row.row, key: row.key, values, ...source }
    : { ...source, kind: "update", row: row.row, key: row.key, values, match: { recordId: row.match.recordId, stream: row.match.stream, snapshot: { ...row.match.snapshot }, prior: toStored(prior) } };
}

function resolveLinks(links: readonly CompanyInstruction<CompanyLink>[], created: ReadonlyMap<string, string>): (typeof instruction.type)[] | null {
  const resolved: (typeof instruction.type)[] = [];
  for (const link of links) {
    const targets = new Set<string>();
    for (const company of link.targets) {
      const id = company.kind === "linked" ? company.companyId : created.get(company.cell);
      if (!id) return null;
      targets.add(id);
    }
    resolved.push({ ...link, targets: [...targets] });
  }
  return resolved;
}

/** Keep each row atomic. A long list of companies can occupy a batch on its own. */
function* batchesByCost<T>(rows: T[], cost: (row: T) => number, limit = WRITE_BATCH) {
  let batch: T[] = [];
  let used = 0;
  for (const row of rows) {
    const size = Math.max(1, cost(row));
    if (batch.length && used + size > limit) {
      yield batch;
      batch = [];
      used = 0;
    }
    batch.push(row);
    used += size;
  }
  if (batch.length) yield batch;
}

// Keep checks attached to their instruction until the transaction knows which fields still need a write.
function fieldChecks(plan: PartyPlan, links: readonly CompanyInstruction<CompanyLink>[], created?: ReadonlyMap<string, string>): FieldCheck[] {
  const sources = linkSources(plan.importId, plan.mapping);
  return links.map(({ field, targets }) => {
    const ids = targets.flatMap(t => t.kind === "linked" ? t.companyId : created?.get(t.cell) ?? []);
    return { field, provider: sources[field], targets: ids, streams: accountStreams(plan, ids),
      create: created ? [] : targets.flatMap(t => t.kind === "created" ? [t.cell] : []) };
  });
}

async function pendingChecks(ctx: MutationCtx, orgId: Id<"organizations">, row: number, fields: FieldCheck[]) {
  const facts = partyStores(ctx).facts;
  const pending: FieldCheck[] = [];
  for (const field of fields) {
    if (!await facts.findEntityByExternalId(orgId, field.provider, String(row))) pending.push(field);
  }
  return pending;
}

const checkCost = (fields: FieldCheck[]) => fields.reduce((sum, f) => sum + f.targets.length + f.streams.length, 0);

/** What every write of a started import carries: the run its receipts belong to, and whether it restores what it matches. */
const duringArgs = { runId: v.optional(v.id("csvImportRuns")), restoreArchived: v.optional(v.boolean()) };
type During = { runId?: Id<"csvImportRuns">; restoreArchived?: boolean };
type ImportRun = ImportScope & During;
const during = (a: During): During => ({ ...(a.runId ? { runId: a.runId } : {}), ...(a.restoreArchived ? { restoreArchived: true } : {}) });

const autoRow = v.object({
  row: v.number(), cell: v.string(),
  origin: v.union(
    v.object({ object: v.literal("contact"), input: writeRow, field: v.union(v.literal("company"), v.literal("companies")), fields: v.array(fieldCheck) }),
    v.object({ object: v.literal("deal"), input: dealRow }),
  ),
});
const companyKey = (cell: string) => importIdOf("company", cellDomain(cell) ?? cell);

/** A spreadsheet row can create several companies. Bind each cell to the stream actually accepted for its name or domain. */
async function createCompanies(ctx: ActionCtx, client: RecordClient, a: ImportRun, plan: Plan) {
  const ids = new Map<string, string>();
  const failures = new Map<number, string>();
  const completed = { company: new Set<number>(), companies: new Set<number>() };
  const requests: (typeof autoRow.type)[] = [];
  if (plan.object === "deal") {
    for (const o of plan.outcomes) {
      if ((o.kind === "create" || o.kind === "update") && o.company?.kind === "created") {
        requests.push({ row: requests.length, cell: o.company.cell, origin: { object: "deal", input: dealWire(o, null) } });
      }
    }
  } else if (plan.object === "contact") {
    for (const o of plan.outcomes) {
      if ((o.kind !== "create" && o.kind !== "update") || !o.links?.length) continue;
      const fields = fieldChecks(plan, o.links);
      const input = wire(o, plan.move);
      for (const { field, targets: companies } of o.links) for (const link of companies) {
        if (link.kind === "created") requests.push({
          row: requests.length, cell: link.cell, origin: { object: "contact", input, field, fields },
        });
      }
    }
  }
  if (plan.object === "records" || !requests.length) return { ids, failures, completed };
  const accepted = new Map<string, string>();
  for (const batch of batchesByCost(requests, r => r.origin.object === "contact" ? checkCost(r.origin.fields) : 1)) {
    const wanted = batch.filter(r => !accepted.has(companyKey(r.cell)));
    if (!wanted.length) continue;
    await writeSplitting(wanted, async rows => {
      const out = await withoutLost(rows, (rows) => ctx.runMutation(internal.csvImports.writeAutoCompanies, { orgId: a.orgId, userId: a.userId, importId: plan.importId, rows, ...during(a) }));
      for (const { row, field } of out.completed) completed[field].add(row);
      for (const { row, streamId } of out.streams) accepted.set(companyKey(requests[row].cell), streamId);
      for (const { row, message } of out.failed) failures.set(requests[row].origin.input.row, message);
      const retry = new Set(out.unprocessed.map(row => companyKey(requests[row].cell)));
      return rows.filter(r => retry.has(companyKey(r.cell)));
    });
  }
  const cells = [...new Set(requests.map(r => r.cell).filter(cell => accepted.has(companyKey(cell))))];
  const resolve = async (pending: string[]) => {
    await settle(ctx, client, a.orgId);
    const companies = await lookupCompanies(client, a.orgId, pending);
    const streams = new Map(companies.map(c => [c.id, c.stream]));
    for (const [cell, match] of matchCompanies(pending, companies, false)) {
      const stream = accepted.get(companyKey(cell));
      if (match.kind === "linked" && stream && streams.get(match.companyId) === stream) {
        ids.set(cell, match.companyId);
        plan.companyStreams.set(match.companyId, stream);
      }
    }
  };
  if (cells.length) await resolve(cells);
  if (ids.size < cells.length) await resolve(cells.filter(cell => !ids.has(cell)));
  return { ids, failures, completed };
}

/** Check the originating row in the transaction that can create its company. An existing account is never edited here. */
export const writeAutoCompanies = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), importId: v.string(), rows: v.array(autoRow), ...duringArgs },
  handler: (ctx, a) => recorded(ctx, a.runId, async (rec) => {
    const rights = await importRights(ctx, a.rows.some(r => r.origin.object === "deal") ? "deal" : "contact", a);
    const { access } = rights;
    const pipelines = a.rows.some(r => r.origin.object === "deal") ? await orgPipelines(ctx, a.orgId) : [], currency = await workspaceCurrency(ctx, a.orgId);
    const importId = `${a.importId}.company`;
    const rows: PartyBatch["rows"] = [];
    const failed: Tally["failed"] = [];
    const completed: { row: number; field: "company" | "companies" }[] = [];
    const seen = new Set<string>();
    for (const { row, cell, origin } of a.rows) {
      const key = companyKey(cell);
      if (seen.has(key)) continue;
      let denied = autoError(rights, cell);
      if (origin.object === "deal") {
        denied ??= dealWriteError(rights, pipelines, currency, origin.input, cell);
        if (origin.input.ownerId && !await dealOwner(ctx, a.orgId, origin.input.ownerId)) denied ??= departedOwner;
      } else {
        const input = origin.input;
        const pending = await pendingChecks(ctx, a.orgId, input.row, origin.fields);
        for (const { field } of origin.fields) {
          if (!pending.some(f => f.field === field)) completed.push({ row: input.row, field });
        }
        if (!pending.some(f => f.field === origin.field)) continue;
        const match = input.kind === "update" ? input.match : undefined;
        const { stream, conflict, archived } = await partyIdentity(ctx, a.orgId, "contact", a.importId, partyKeyOf("contact", input, match));
        const restoring = archived !== undefined && a.restoreArchived;
        const fields = Object.keys(input.values);
        denied ??= importWriteError(access, "contact", match || stream ? "edit" : "create", fields)
          ?? ownershipError(rights, "contact", fields) ?? linkError(rights);
        if (pending.some(f => f.create.some(cell => cellDomain(cell)))) denied ??= importWriteError(access, "account", "create", ["domain"]) ?? ownershipError(rights, "account", ["domain"]);
        if (conflict) denied ??= changedParty;
        denied ??= await unavailableParty(ctx, a.orgId, "contact", [...(match ? [match.recordId] : []), ...(stream && !restoring ? [stream] : [])]);
        denied ??= await unavailableParty(ctx, a.orgId, "account", pending.flatMap(f => [...f.targets, ...f.streams]));
      }
      if (denied) {
        failed.push({ row, message: denied });
        continue;
      }
      seen.add(key);
      const domain = cellDomain(cell);
      rows.push({ kind: "create", row, key: domain, createOnce: key, values: domain ? { name: cell, domain } : { name: cell } });
    }
    const out = await writePartyBatch(ctx, { orgId: a.orgId, userId: a.userId, object: "account", importId, rows, ...during(a) }, access, rec);
    out.failed.push(...failed);
    return { ...out, completed };
  }),
});

/** Ask the projector to catch up and check its reply against the same snapshot, even if other writes arrive. */
export async function settle(ctx: ActionCtx, client: RecordClient, orgId: Id<"organizations">, signal?: AbortSignal): Promise<boolean> {
  if (client.mode !== "http") return true;
  const heads = await ctx.runQuery(internal.ledgerFeed.shardHeadsOf, { orgId });
  const through = await client.nudgeProjector(orgId, heads, process.env.CONVEX_SITE_URL, { wait: true, signal });
  return !!through && typeof through === "object" && !Array.isArray(through) &&
    Object.entries(heads).every(([shard, seq]) => Number.isSafeInteger(through[shard]) && through[shard] >= seq);
}

type PartyPlan = Extract<Plan, { object: PartyObject }>;
const accountStreams = (plan: PartyPlan, ids: string[]) => ids.flatMap(id => plan.companyStreams.get(id) ?? []);

// An upsert stamps accountId in fieldUpdatedAt. The projector's domain match
// leaves it unstamped. Only check rows where this import could have filled it.
async function verifySeeds<T extends { row: number; contactId: string; seed?: string; seedVisible?: boolean; accountStreams: Record<string, string>; verifyAssignment: boolean }>(
  client: RecordClient, orgId: string, rows: T[], automatic: Set<string>, fail: (row: number, message: string) => void,
) {
  const checked = await Promise.all(rows.map(async ({ verifyAssignment, ...row }) => {
    if (!row.seed || !row.seedVisible || (!verifyAssignment && !automatic.has(row.accountStreams[row.seed]))) return row;
    const contact = await client.getContact(orgId, row.contactId);
    if (!contact?.fieldUpdatedAt || contact.accountId !== row.seed) {
      fail(row.row, "The previous company could not be verified. Refresh the contact and retry.");
      return null;
    }
    return { ...row, inferred: contact.fieldUpdatedAt.accountId === undefined };
  }));
  return checked.filter(r => r !== null);
}

type PendingLink = SavedParty & { email: string | null; name: string; recordId?: string; original: PlannedParty };

/** An email, or the record or name of someone with none, locates candidates. Only the stream the party writer accepted can receive the links. */
async function linkCompanies(
  ctx: ActionCtx, client: RecordClient, a: ImportRun, plan: PartyPlan,
  rows: PendingLink[], companies: Awaited<ReturnType<typeof createCompanies>> | null, fail: (row: number, message: string) => void,
) {
  let linked = 0;
  if (!rows.length) return linked;
  const people = new Map<number, RegisterListRow>();
  const resolve = async (pending: PendingLink[]) => {
    await settle(ctx, client, a.orgId);
    for (let i = 0; i < pending.length; i += LOOKUP_BATCH) {
      const batch = pending.slice(i, i + LOOKUP_BATCH);
      const emails = batch.flatMap(r => r.email ?? []);
      // Someone who was matched is found by their record: a CRM's name for them can stand over the file's.
      const ids = batch.flatMap(r => !r.email && r.recordId ? [r.recordId] : []);
      const names = [...new Set(batch.flatMap(r => r.email || r.recordId ? [] : [r.name]))];
      const rows = emails.length ? await matchingRows(client, a.orgId, "contact", "email", emails) : [];
      const namesakes = names.length ? await matchingRows(client, a.orgId, "contact", "fullName", names) : [];
      if (ids.length) namesakes.push(...await matchingRows(client, a.orgId, "contact", "id", ids));
      const candidates = new Map<string, RegisterListRow[]>();
      for (const p of rows) for (const email of allValuesOf(p.values.email, p.values.additionalEmails)) {
        const key = normalizeEmail(email);
        const found = candidates.get(key);
        if (found) found.push(p);
        else candidates.set(key, [p]);
      }
      for (const r of batch) {
        const matches = (r.email ? candidates.get(r.email) ?? [] : namesakes).filter(p => (!r.recordId || p.id === r.recordId)
          && (p.stream === r.streamId || (p.stream === null && p.id === r.recordId)));
        if (matches.length === 1) people.set(r.row, matches[0]);
      }
    }
  };
  await resolve(rows);
  if (people.size < rows.length) await resolve(rows.filter(r => !people.has(r.row)));
  const live = rows.flatMap(r => {
    const person = people.get(r.row);
    if (!person) {
      fail(r.row, `${r.email ?? r.name} is not in the register yet, so its companies were not linked`);
      return [];
    }
    const links = r.original.links!.filter(l => l.field !== "company" || (!plan.legacyContacts.has(person.id) && !plan.legacyContacts.has(r.streamId)));
    if (!links.length) return [];
    return [{ ...r, person, links }];
  });
  const { ids: created, failures, completed } = companies ?? await createCompanies(ctx, client, a, {
    ...plan,
    // With no email, the file row still finds the person this import saved.
    outcomes: live.map(({ original, email, person, streamId, links }): PlannedParty => email === null ? { ...original, links } : {
      ...original, kind: "update", key: email, links, match: { recordId: person.id, stream: streamId, snapshot: snapshotOf("contact", person) },
    }),
  });
  const linkable = live.flatMap(r => {
    const remaining = r.links.filter(l => !completed[l.field].has(r.row));
    if (!remaining.length) return [];
    const links = resolveLinks(remaining, created);
    if (!links || failures.has(r.row)) {
      fail(r.row, failures.get(r.row) ?? "The new company is not in the register yet");
      return [];
    }
    const populated = plan.populated.get(r.row) ?? "";
    // Visibility and inference use the displayed company. Seed its original edge only after those checks.
    const seed = r.person.accountId || undefined;
    const verifyAssignment = !!r.unlinked || seed !== r.seed;
    return [{ row: r.row, contactId: r.person.id, streamId: r.streamId, verifyAssignment, ...(seed ? { seed, via: r.person.viaAccountId } : {}), links, populated }];
  });
  const sources = linkSources(plan.importId, plan.mapping);
  for (let i = 0; i < linkable.length; i += LOOKUP_BATCH) {
    const batch = linkable.slice(i, i + LOOKUP_BATCH);
    const ids = (r: typeof batch[number]) => [...r.links.flatMap(l => l.targets), ...(r.seed ? [r.seed] : [])];
    const domains = new Map<string, string>();
    const visible = await registerTargets(client, a.orgId, batch.flatMap(ids), domains);
    const admitted = batch.flatMap(r => {
      // A former company may have been deleted. Only requested targets are mandatory.
      const seed = r.seed && visible.has(r.seed) ? r.seed : undefined;
      const accounts = r.links.flatMap(l => l.targets);
      const missing = accounts.filter(id => !visible.has(id) || (plan.companyStreams.has(id) && visible.get(id) !== plan.companyStreams.get(id)));
      if (seed) accounts.push(seed);
      const accountStreams = Object.fromEntries(accounts.flatMap(id => {
        const stream = visible.get(id);
        return stream ? [[id, stream] as const] : [];
      }));
      return [{ ...r, seedVisible: !!seed, accountStreams, missing }];
    });
    const keys = new Set(admitted.flatMap(r => {
      const domain = r.seed && domains.get(r.seed);
      return domain ? [companyKey(domain)] : [];
    }));
    const claims = await lookupClaims(ctx, a.orgId, `csv:${plan.importId}.company`, [...keys], true);
    const automatic = new Set([...claims.values()].filter(stream => stream !== null));
    for (const group of batchesByCost(admitted, r => r.links.reduce((n, l) => n + l.targets.length, 0))) {
      const rows = await verifySeeds(client, a.orgId, group, automatic, fail);
      if (!rows.length) continue;
      await writeSplitting(rows, async rows => {
        const out = await ctx.runMutation(internal.csvImports.writeCompanyLinks, { orgId: a.orgId, userId: a.userId, ...(a.runId ? { runId: a.runId } : {}), sources, rows, history: plan.history, ...(plan.move ? { keepPrimary: true } : {}) });
        linked += out.linked;
        for (const f of out.failed) fail(f.row, f.message);
      });
    }
  }
  return linked;
}

export const run = internalAction({
  args: {
    jobId: v.id("backgroundJobs"), orgId: v.id("organizations"), userId: v.id("users"), runId: v.optional(v.id("csvImportRuns")), ...startArgs,
  },
  handler: async (ctx, a) => {
    // Leave 30 seconds of the action's ten minutes to record the outcome and release the upload.
    const syncDeadline = Date.now() + 9.5 * 60_000;
    const failuresByRow: { row: number; message: string; name?: string; kind?: "skip" | "warn" }[] = [];
    let saved: { summary: string; total: number } | null = null;
    let added = 0;
    const described = (detail: string) => (added ? `Added ${added} ${added === 1 ? "member" : "members"} without login · ` : "") + detail;
    const update = ({ detail, done, total, sync }: { detail: string; done: number; total: number; sync?: "completed" | "failed" }) =>
      ctx.runMutation(internal.backgroundJobs.update, {
        jobId: a.jobId, detail: described(detail),
        status: sync ? "completed" : "processing",
        ...(sync && failuresByRow.length ? { csvFailuresIncomplete: true } : {}),
        phases: [
          { key: "rows", label: "Rows", status: sync ? "completed" : "processing", done, total },
          ...(sync ? [{ key: "sync", label: "Record lists", status: sync }] : []),
        ],
      });
    /** Progress is only shown: losing an update must not fail an import whose rows are saved, or a retry would write them again. */
    const progress = (at: { detail: string; done: number; total: number }) => update(at).catch(() => console.warn("Could not show CSV import progress", a.jobId));
    /** Tries a write that a retry of the whole file depends on up to three times. */
    const persist = async (write: () => Promise<unknown>) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await write();
        } catch (error) {
          if (attempt === 3) throw error;
          await new Promise(resolve => setTimeout(resolve, 250 * attempt));
        }
      }
    };
    try {
      const plan = await planImport(ctx, a, { orgId: a.orgId, userId: a.userId });
      if (a.addOwners && plan.object === "deal") {
        const approved = new Set(a.addOwners);
        const emails = newOwnerEmails(plan);
        if (plan.unavailable.some(email => approved.has(email)) || emails.some(email => !approved.has(email))) throw new ConvexError("The owner list changed. Review the file again.");
        const ids = new Map<string, string>();
        for (let i = 0; i < emails.length || i === 0; i += WRITE_BATCH) {
          const batch = await ctx.runMutation(internal.csvImports.resolveOwners, {
            orgId: a.orgId, userId: a.userId, requests: emails.slice(i, i + WRITE_BATCH).map(email => plan.invitations.get(email)!),
            jobId: a.jobId, offset: i, total: emails.length, previouslyAdded: added,
          });
          for (const owner of batch) {
            ids.set(owner.email, owner.id);
            if (owner.added) added++;
          }
        }
        for (const o of plan.outcomes) {
          if ((o.kind === "create" || o.kind === "update") && o.ownerMiss) o.ownerId = ids.get(normalizeEmail(o.ownerMiss));
        }
      }
      const client = clientFor(ctx);
      const total = plan.outcomes.length;
      const t = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
      // A row can be unchanged and still gain the link an earlier file could not make: a move says so.
      let linked = 0;
      const firstFailures: string[] = [];
      const fail = (row: number, message: string, showInTray = true) => {
        t.failed++;
        if (showInTray && firstFailures.length < 5) firstFailures.push(`row ${row}: ${message.slice(0, 500)}`);
        failuresByRow.push({ row, message: message.slice(0, 500), name: plan.nameOf(row) });
      };
      // A move lists what each file left out, a row skipped or a link it could not make included.
      const note = (row: number, kind: "skip" | "warn", message: string) => {
        if (plan.move) failuresByRow.push({ row, kind, message: message.slice(0, 500), name: plan.nameOf(row) });
      };
      const tally = (out: Tally) => {
        t.created += out.created;
        t.updated += out.updated;
        t.unchanged += out.unchanged;
        for (const f of out.failed) fail(f.row, f.message);
      };
      for (const o of plan.outcomes) {
        if (o.kind === "skip") {
          t.skipped++;
          note(o.row, "skip", o.reason);
        } else if (o.kind !== "error") {
          if (o.warnings?.length) note(o.row, "warn", o.warnings.join("; "));
        } else if (o.kind === "error") {
          fail(o.row, o.errors.map(e => e.message).join("; "), o.errors[0]?.field === "permission");
        }
      }
      const detail = () => `${t.created.toLocaleString("en-US")} created · ${t.updated.toLocaleString("en-US")} updated · ${t.unchanged.toLocaleString("en-US")} unchanged · ${t.skipped} skipped · ${t.failed} failed${plan.move && linked ? ` · ${linked.toLocaleString("en-US")} ${linked === 1 ? "link" : "links"} added` : ""}`;
      const started = Date.now();

      // A historical receipt can first become identifiable when a new contact reaches the register.
      const defer = plan.object === "contact" && plan.legacyContacts.size > 0 && plan.outcomes.some(o =>
        (o.kind === "create" || (o.kind === "update" && !o.match.stream)) && o.links?.some(l => l.field === "company" && l.targets.some(t => t.kind === "created")));
      const companies = defer ? null : await createCompanies(ctx, client, a, plan);
      const { ids: newCompanies, failures } = companies ?? { ids: new Map<string, string>(), failures: new Map<number, string>() };
      // A row's company id: null when it names none, undefined when the company it creates did not reach the register.
      const companyIdOf = (link: CompanyLink | null) => (!link ? null : link.kind === "linked" ? link.companyId : newCompanies.get(link.cell));
      let done = plan.outcomes.filter((o) => o.kind === "skip" || o.kind === "error").length;
      let written = 0;

      if (plan.object === "deal") {
        const rows: DealRow[] = [];
        for (const o of plan.outcomes) {
          if (o.kind !== "create" && o.kind !== "update") continue;
          const companyId = companyIdOf(o.company);
          if (companyId === undefined || failures.has(o.row)) {
            fail(o.row, failures.get(o.row) ?? "The new company is not in the register yet");
            done++;
            continue;
          }
          const row = dealWire(o, companyId, plan.move);
          if (companyId) row.companyStream = plan.companyStreams.get(companyId);
          rows.push(row);
        }
        const membersOf = new Map(plan.outcomes.flatMap((o) => ((o.kind === "create" || o.kind === "update") && o.members ? [[o.row, o.members] as const] : [])));
        for (let i = 0; i < rows.length; i += WRITE_BATCH) {
          const batch = rows.slice(i, i + WRITE_BATCH);
          const streams: { row: number; streamId: string }[] = [];
          await writeSplitting(batch, async rows => {
            const out = await withoutLost(rows, (rows) => ctx.runMutation(internal.csvImports.writeDeals, { orgId: a.orgId, userId: a.userId, runId: a.runId, importId: plan.importId, rows, newFields: toStored(plan.fields) }));
            tally(out);
            streams.push(...out.streams);
          });
          // The people on a deal's Contacts cell, in their roles, once its stream exists.
          const people = streams.flatMap(({ row, streamId }) => {
            const members = membersOf.get(row);
            if (!members?.length) return [];
            return [{ row, streamId, members: members.map(m => ({ ...m, contactStream: plan.contactStreams.get(m.contactId) })) }];
          });
          if (people.length) await writeSplitting(people, async rows => {
            const out = await ctx.runMutation(internal.csvImports.writeDealMembers, { orgId: a.orgId, userId: a.userId, runId: a.runId, rows });
            linked += out.linked;
            for (const f of out.failed) fail(f.row, f.message);
          });
          done += batch.length;
          written += batch.length;
          await progress({ detail: detail(), done, total });
        }
      } else if (plan.object === "records") {
        const creates = plan.outcomes.filter((o): o is Extract<RecordOutcome, { kind: "create" }> => o.kind === "create");
        for (let i = 0; i < creates.length; i += RECORD_BATCH) {
          const batch = creates.slice(i, i + RECORD_BATCH);
          const admitted = Object.fromEntries(await registerTargets(client, a.orgId, batch.flatMap(o => o.targets)));
          const rows = batch.map((o) => ({
            ...(plan.move && o.oldId ? { source: { provider: plan.move, externalId: o.oldId } } : {}), row: o.row, object: o.object, createdAt: o.createdAt, targets: o.targets,
            values: Object.fromEntries(Object.entries(o.values).map(([k, x]) => [k, typeof x === "object" && x !== null ? [...x] : x])),
          }));
          await writeSplitting(rows, async rows => tally(await withoutLost(rows, (rows) => ctx.runMutation(internal.csvImports.writeRecords, { orgId: a.orgId, userId: a.userId, runId: a.runId, importId: plan.importId, admitted, rows }))));
          done += batch.length;
          written += batch.length;
          await progress({ detail: detail(), done, total });
        }
      } else {
        const object = plan.object;
        const writes: (typeof writeRow.type)[] = [];
        const originals = new Map<number, PlannedParty>();
        for (const o of plan.outcomes) {
          if (o.kind !== "create" && o.kind !== "update") continue;
          const row = wire(o, plan.move);
          const links = o.links?.filter(l => !companies?.completed[l.field].has(o.row));
          if (links?.length) {
            const targets = links.flatMap(l => l.targets);
            const ids = targets.flatMap(t => companyIdOf(t) ?? []);
            if ((!defer && ids.length !== targets.length) || failures.has(o.row)) {
              fail(o.row, failures.get(o.row) ?? "The new company is not in the register yet");
              done++;
              continue;
            }
            row.link = {
              fields: fieldChecks(plan, links, companies?.ids),
              ...(o.kind === "update" && o.match.priorAccountId ? { priorAccountId: o.match.priorAccountId } : {}),
            };
            originals.set(o.row, { ...o, links });
          }
          writes.push(row);
        }
        const pending: PendingLink[] = [];
        for (const batch of batchesByCost(writes, row => row.link ? checkCost(row.link.fields) : 1)) {
          await writeSplitting(batch, async rows => {
            const out = await withoutLost(rows, (rows) => ctx.runMutation(internal.csvImports.writeBatch, { orgId: a.orgId, userId: a.userId, object, importId: plan.importId, rows, newFields: toStored(plan.fields), ...during(a) }));
            tally(out);
            for (const saved of out.streams) {
              const accepted = originals.get(saved.row);
              if (accepted) pending.push({
                ...saved, email: accepted.key, name: String(accepted.values.fullName ?? ""), original: accepted,
                ...(accepted.kind === "update" ? { recordId: accepted.match.recordId } : {}),
              });
            }
            const left = new Set(out.unprocessed);
            done += rows.length - left.size;
            return rows.filter(r => left.has(r.row));
          });
          written += batch.length;
          await progress({ detail: detail(), done, total });
        }
        linked += await linkCompanies(ctx, client, a, plan, pending, companies, fail);
      }
      const seconds = (Date.now() - started) / 1000;
      console.log(`csv import ${plan.importId}: ${written} rows written in ${seconds.toFixed(1)} s (${Math.round(written / Math.max(seconds, 0.001))} rows/s)`);
      saved = { summary: `${detail()}${firstFailures.length ? `. ${firstFailures.join("; ")}` : ""}`, total };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await ctx.runMutation(internal.backgroundJobs.update, {
        jobId: a.jobId, status: "failed", csvFailuresIncomplete: failuresByRow.length > 0,
        error: message.slice(0, 500), phases: [{ key: "rows", label: "Rows", status: "failed" }],
      });
    }

    let unrecorded: unknown;
    if (saved) {
      // Every write, including links, has committed. Nothing from here on may invite a second write pass:
      // the sync phase recorded before the wait is what says so if this action dies (lib/csvImportJob.ts importSaved).
      const { summary, total } = saved;
      let confirmed = true;
      await persist(() => ctx.runMutation(internal.csvImports.waitForLists, {
        jobId: a.jobId, detail: described(`${LISTS_UPDATING} ${summary}`), total, failuresIncomplete: failuresByRow.length > 0,
      })).catch(() => console.warn("Could not record that a CSV import's rows are saved", a.jobId));
      const client = clientFor(ctx);
      if (client.mode === "http") {
        try {
          const waitMs = Math.min(30_000, syncDeadline - Date.now());
          confirmed = waitMs > 0 && await settle(ctx, client, a.orgId, AbortSignal.timeout(waitMs));
        } catch {
          confirmed = false;
        }
      }
      try {
        await persist(() => update({ detail: confirmed ? summary : `${LISTS_BEHIND} ${summary}`, sync: confirmed ? "completed" : "failed", done: total, total }));
      } catch (error) {
        unrecorded = error;
      }
    }

    // Publish diagnostics only after the outcome is durable. Even a killed action
    // leaves a completed import non-retryable and its partial list marked incomplete.
    if (failuresByRow.length) {
      try {
        for (let i = 0; i < failuresByRow.length; i += FAILURE_PAGE_SIZE) {
          await ctx.runMutation(internal.csvImports.saveFailures, {
            orgId: a.orgId, jobId: a.jobId, page: i / FAILURE_PAGE_SIZE,
            failures: failuresByRow.slice(i, i + FAILURE_PAGE_SIZE),
          });
        }
        await ctx.runMutation(internal.backgroundJobs.update, { jobId: a.jobId, csvFailuresIncomplete: false });
      } catch {
        console.warn("Could not save CSV failures", a.jobId);
      }
    }
    // The row failures are kept above. Failing the action keeps the upload, so the same file finds this job again.
    if (unrecorded) throw unrecorded;
    if (saved) {
      await ctx.runMutation(internal.csvImports.releaseUpload, { storageId: a.storageId }).catch(() => {
        console.warn("Completed CSV import could not release its upload", a.jobId);
      });
    }
  },
});

type PartyRow = typeof writeRow.type;
type PartyBatch = ImportRun & {
  object: PartyObject;
  importId: string;
  rows: Array<Extract<PartyRow, { kind: "update" }> | (Extract<PartyRow, { kind: "create" }> & { createOnce?: string })>;
};
type SavedParty = { row: number; streamId: string; seed?: string; unlinked?: boolean };
/** `saved`: the rows whose values reached the ledger, one that then failed for another reason included. */
type PartyTally = Tally & { unprocessed: number[]; streams: SavedParty[]; saved: number[] };

export async function writePartyBatch(ctx: MutationCtx, a: PartyBatch, access: Access, rec: ImportRecorder | null = null): Promise<PartyTally> {
  refuseNarrowed(access, "a company or person import");
  if (access.userId !== a.userId) throw new ConvexError("The import reviewer changed");
  return persistPartyBatch(ctx, a, access, rec);
}

type Written = Pick<PartyWriteResult, "result" | "rejected">;
const problemsOf = ({ result, rejected }: Written) => result.status === "invalid" ? result.errors : rejected;
/** Whether nothing of a row was saved. */
const unsaved = (res: Written) => ["invalid", "conflict"].includes(res.result.status) || (res.result.status === "unchanged" && res.rejected.length > 0);

async function persistPartyBatch(ctx: MutationCtx, a: PartyBatch, access: Access | null, rec: ImportRecorder | null): Promise<PartyTally> {
  // Bringing an archived record back and writing the row take ledger positions from one store.
  const edges = edgeStore(ctx);
  const s = partyStores(ctx, undefined, edges);
  const stores: UndoStores = { edges, party: s, deal: dealStores(ctx, edges) };
  const unique = a.object === "contact" ? ID.email : ID.domain;
  const partyDef = access ? await s.defWith(a.orgId, a.object, {}) : null;
  let accountSaved = false;
  const out: PartyTally = { created: 0, updated: 0, unchanged: 0, failed: [], unprocessed: [], streams: [], saved: [] };
  const { unprocessed } = await syncPartyBatch(a.rows, {
    hasBudget: () => partySyncHasBudget(ctx),
    visit: async (row) => {
      const fail = (message: string) => out.failed.push({ row: row.row, message });
      const once = row.kind === "create" && row.createOnce;
      const importId = once ? `${a.importId}.${once}` : a.importId;
      const outcome: ImportWrite = row.kind === "update"
        ? { ...row, match: { ...row.match, snapshot: row.match.snapshot as ImportMatch["snapshot"] } }
        : once ? { ...row, row: 0 } : row;
      const linked = row.kind === "update" && row.match.stream ? ctx.db.normalizeId("canonEntities", row.match.stream) : null;
      const entity = linked ? await ctx.db.get(linked) : null;
      const streamId = entity && entity.orgId === a.orgId && entity.entityType === a.object ? entity._id : undefined;
      let edit = row.kind === "update";
      /** The stream an undo or a person had archived, brought back for this row. */
      let back: Id<"canonEntities"> | undefined;
      let wasArchived = false;
      // Whether the row brought its record back before its own values are saved: then some are saved, or all of it goes.
      let touched = false;
      // The values freed on other records for it: its record holds them in the end, or all of it goes.
      const freed: Freed[] = [];
      if (access) {
        if (row.kind === "update") {
          const { recordId, stream } = row.match;
          if (!recordId.startsWith(a.object === "account" ? "acc_" : "con_") || (stream !== null && !streamId)) {
            return fail("The matched record changed. Review it again.");
          }
          const problem = await unavailableParty(ctx, a.orgId, a.object, [recordId]);
          if (problem) return fail(problem);
        }
        const identity = importRowIdentity(a.object, importId, outcome);
        const found = streamId ?? await findEntity(s.facts, { orgId: a.orgId, ...identity });
        if (found) {
          const target = entity ?? await ctx.db.get(found as Id<"canonEntities">);
          if (!target || target.orgId !== a.orgId || target.entityType !== a.object || target.mergedInto) {
            return fail("The matched record is no longer available");
          }
          const state = await matched(ctx, a.orgId, found);
          const hot = await s.objects.getHotRow(found);
          if (state.kind === "live" && hot && hot.lifecycle.status !== "active") return fail("The matched record is no longer active");
          if (state.kind !== "live") {
            const restores = state.kind === "archived";
            if (restores && !(a.restoreArchived && may(access, a.object, "delete"))) return fail(archivedMessage(state.name));
            const refused = importWriteError(access, a.object, restores ? "edit" : "create", Object.keys(row.values));
            if (refused) return fail(refused);
            back = state.streamId;
            wasArchived = restores;
            rec?.begin();
            const subject = { streamId: state.streamId, object: a.object };
            if (state.kind === "free") {
              await revive(ctx, stores, a.orgId, a.userId, subject, state.receipts);
            } else await restoreFor(stores, { orgId: a.orgId, userId: a.userId, ...subject, now: Date.now() });
            touched = true;
            const claim = { provider: `csv:${importId}`, externalId: String(outcome.row) };
            if ((await s.objects.findByExternalId(a.orgId, claim.provider, claim.externalId)) === null) await s.objects.addExternalId(a.orgId, back, claim.provider, claim.externalId);
          }
          if (once && wasArchived) {
            // The row only names this company. Restoring it is all there is to do: its own values stand.
            await rec?.mark(found, a.object, { wasArchived });
            out.updated++;
            out.streams.push({ row: row.row, streamId: found });
            return;
          }
          if (once && !back) {
            if (!hot || (target.projectionId !== identity.projectionId
              && await s.objects.findByExternalId(a.orgId, `csv:${importId}`, String(outcome.row)) !== found)) {
              return fail("A different record matched. Review it again.");
            }
            out.unchanged++;
            out.streams.push({ row: row.row, streamId: found });
            return;
          }
          edit = !back || wasArchived;
        }
        const message = importWriteError(access, a.object, edit ? "edit" : "create", Object.keys(row.values));
        if (message) {
          if (touched) throw rowLost(row.row, message);
          return fail(message);
        }
        // An address an undone record still holds is free for this one.
        const addresses = a.object === "contact" ? partyKeyOf("contact", row).aliases.concat(row.key ?? []) : row.key ? [row.key] : [];
        for (const address of addresses) {
          const holder = await s.objects.findByExternalId(a.orgId, unique, address);
          const held = holder && holder !== found && holder !== back ? await matched(ctx, a.orgId, holder) : null;
          if (held?.kind !== "free") continue;
          await revive(ctx, stores, a.orgId, a.userId, { streamId: held.streamId, object: a.object }, held.receipts, a.object === "contact" ? "email" : "domain");
          freed.push({ provider: unique, externalId: address });
        }
        freed.push(...await releaseUnique(ctx, s.objects, { orgId: a.orgId, userId: a.userId, def: partyDef!, object: a.object, values: row.values, own: back ?? found, stores: () => stores }));
      }
      const claimed = row.source ? await s.objects.findByExternalId(a.orgId, row.source.provider, row.source.externalId) : null;
      const prior = row.kind === "update" ? row.match.prior : undefined;
      const def = rec && prior ? await s.defWith(a.orgId, a.object, {}) : null;
      rec?.begin(def ? { prior: Object.fromEntries(Object.entries(prior!).map(([name, value]) => [def.byApiName.get(name)?.fieldId ?? name, value])) } : {});
      const res = await writeImportRow(s, { orgId: a.orgId, object: a.object, importId, actorId: a.userId, now: Date.now(), outcome, ...(back ?? streamId ? { streamId: back ?? streamId } : {}) });
      const problems = problemsOf(res);
      const why = problems.map((p) => p.message).join("; ");
      if (touched && unsaved(res)) throw rowLost(row.row, why || "The record could not be saved. Review it again.");
      if (!await tookAll(s.objects, a.orgId, freed, res.entityId)) throw rowLost(row.row, why || NOT_TAKEN);
      await rec?.mark(res.entityId, a.object, {
        created: !edit && res.result.status === "applied", wasArchived,
        ...(res.result.status === "deferred" ? { blocked: "Its history is too long to put back" } : {}),
      });
      if (!["invalid", "conflict"].includes(res.result.status)) out.saved.push(row.row);
      if (row.source && !claimed) await rec?.claim(res.entityId, a.object, { stream: res.entityId, ...row.source });
      if (why) return fail(why);
      if (access && (res.result.status === "conflict" || (once && res.result.status !== "applied"))) {
        return fail("The record could not be saved. Review it again.");
      }
      // Projection can fill an empty company from the email domain before linkCompanies runs.
      // Remember the absence with the contact write so even an interrupted retry ignores that guess.
      const seed = row.link?.priorAccountId;
      let unlinked = false;
      if (row.link && a.object === "contact" && (row.key || row.kind === "update")) {
        const provider = `csv:${importId}:unlinked:${row.row}:${importIdOf("email", row.key ?? "")}`;
        const prior = await s.firstUnder(a.orgId, provider);
        if (prior?.entityId === res.entityId) unlinked = true;
        else if (!prior && !seed) {
          await s.objects.addExternalId(a.orgId, res.entityId, provider, "none");
          await rec?.claim(res.entityId, a.object, { stream: res.entityId, provider, externalId: "none" });
        }
      }
      out.streams.push({ row: row.row, streamId: res.entityId, ...(seed ? { seed } : {}), ...(unlinked ? { unlinked } : {}) });
      if (res.result.status === "unchanged") out.unchanged++;
      else {
        if (a.object === "account" && res.result.status === "applied") accountSaved = true;
        out[edit ? "updated" : "created"]++;
      }
    },
  });
  if (accountSaved) await markOnboardingStep(ctx, a.orgId, "add_records");
  out.unprocessed = unprocessed.map((r) => r.row);
  return out;
}

/** Write up to WRITE_BATCH planned company or person rows. Rows past the transaction's read budget come back to resubmit. */
export const writeBatch = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), object: partyArg, importId: v.string(), rows: v.array(writeRow), newFields: v.optional(v.array(plannedFieldArg)), ...duringArgs },
  handler: (ctx, { newFields, ...a }) => recorded(ctx, a.runId, async (rec) => {
    const rights = await importRights(ctx, a.object, a);
    const rows: (typeof writeRow.type)[] = [];
    const failed: Tally["failed"] = [];
    const keys = a.rows.map(row => partyKeyOf(a.object, row, row.kind === "update" ? row.match : undefined));
    const conflicts = a.object === "contact" ? competingEmails(keys) : new Set<number>();
    const gate = idGate(ctx);
    for (const [index, row] of a.rows.entries()) {
      const key = keys[index];
      let denied = ownershipError(rights, a.object, Object.keys(row.values));
      if (conflicts.has(row.row)) denied ??= sharedAddress;
      let live = row.kind === "update" ? row.match.stream ?? undefined : null;
      if (!denied && (row.kind === "update" || key.aliases.length)) {
        const result = await partyIdentity(ctx, a.orgId, a.object, a.importId, key);
        if (result.conflict) denied = changedParty;
        if (row.kind === "update") live ??= result.stream ?? undefined;
      }
      if (!denied && row.source && typeof row.values.ownerId === "string" && !await dealOwner(ctx, a.orgId, row.values.ownerId)) denied = "The record's owner is no longer a member of this workspace";
      if (!denied && row.source) {
        const leads = await claimedParty(ctx, a.orgId, row.source);
        denied = await gate(row.source, leads, row.kind === "update" ? live ?? row.match.recordId : null, live);
        // A new record's address was free when the file was read. Whoever took it since is someone else.
        if (!denied && row.kind === "create") {
          const holder = row.key ? await partyLookup(ctx, a.orgId).findEntityByExternalId(a.orgId, a.object === "contact" ? ID.email : ID.domain, row.key) : null;
          denied = await gate(row.source, leads, holder, holder);
        }
      }
      if (row.link) {
        const fields = await pendingChecks(ctx, a.orgId, row.row, row.link.fields);
        if (fields.length) denied ??= linkError(rights);
        for (const field of fields) {
          for (const cell of field.create) denied ??= autoError(rights, cell);
          denied ??= await unavailableParty(ctx, a.orgId, "account", [...field.targets, ...field.streams]);
          if (a.object !== "contact" || (row.kind === "create" && !row.key && !row.values.fullName) || field.targets.some(id => !id.startsWith("acc_"))) denied ??= "Invalid company link";
        }
      }
      if (denied) failed.push({ row: row.row, message: denied });
      else rows.push(row);
    }
    const keepFilled = await openNewFields(ctx, { ...a, rows }, newFields);
    const out = await writePartyBatch(ctx, { ...a, rows }, rights.access, rec);
    await keepFilled(out.saved);
    return { ...out, failed: [...failed, ...out.failed] };
  }),
});

/** What only the deals row holds, so an undo puts it back itself. */
const DEAL_ROW_ONLY = ["contractLengthMonths", "products", "revenueType", "closedAt", "primaryRepId"] as const;

/**
 * Write up to WRITE_BATCH planned deal rows as their importer, through the
 * deal save path: a new deal as deals.create makes one (owned by the
 * importer), a matched one as a record edit changes it.
 */
export const writeDeals = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), importId: v.string(), rows: v.array(dealRow), newFields: v.optional(v.array(plannedFieldArg)), runId: v.optional(v.id("csvImportRuns")) },
  handler: (ctx, { newFields, ...a }): Promise<Tally & { streams: Array<{ row: number; streamId: string }> }> => recorded(ctx, a.runId, async (rec) => {
    const rights = await importRights(ctx, "deal", a);
    const out: Tally & { streams: Array<{ row: number; streamId: string }> } = { created: 0, updated: 0, unchanged: 0, failed: [], streams: [] };
    const pipelines = await orgPipelines(ctx, a.orgId), currency = await workspaceCurrency(ctx, a.orgId);
    const keepFilled = await openNewFields(ctx, { ...a, object: "deal" }, newFields);
    const saved: number[] = [];
    const def = await dealDef(ctx, a.orgId);
    const reads = edgeStore(ctx);
    const gate = idGate(ctx);
    for (const row of a.rows) {
      const message = dealWriteError(rights, pipelines, currency, row)
        ?? await unavailableParty(ctx, a.orgId, "account", [row.companyId, row.companyStream].flatMap(id => id ? [id] : []));
      if (message) {
        out.failed.push({ row: row.row, message });
        continue;
      }
      const source = { kind: "csv", ref: `csv:${a.importId}:${row.row}`, actorId: a.userId } as const;
      // The Owner cell's member, checked again here: still in this workspace.
      const owner = row.ownerId ? await dealOwner(ctx, a.orgId, row.ownerId) : null;
      if (row.ownerId && !owner) {
        out.failed.push({ row: row.row, message: departedOwner });
        continue;
      }
      const now = Date.now();
      // The day a closed deal closed. Never ahead of now, nor of what an edit already recorded.
      const closed = parseDateCell(String(row.values.closeDate ?? ""));
      const closedAt = closed === null ? now : Math.min(closed, now);
      const release = () => releaseUnique(ctx, reads, { orgId: a.orgId, userId: a.userId, def, object: "deal", values: row.values, own: null, stores: () => undoStores(ctx) });
      let freed: Freed[] = [];
      const vals: Record<string, FactValue> = { ...row.values, ...(row.companyId ? { companyId: row.companyId } : {}), ...(owner ? { ownerId: owner._id } : {}) };
      let res;
      let before: Doc<"deals"> | null = null;
      if (row.kind === "create") {
        const plan = planDealCreate(pipelines, dealCreateInput(row.values, row.columns), currency);
        if (!plan.ok) {
          out.failed.push({ row: row.row, message: plan.error });
          continue;
        }
        const taken = row.source && await claimedDeal(ctx, a.orgId, row.source);
        if (taken) {
          out.failed.push({ row: row.row, message: "This deal came in while the file was imported. Import the file again." });
          continue;
        }
        freed = await release();
        res = await insertDeal(ctx, {
          orgId: a.orgId, repId: owner?._id ?? a.userId, plan, values: { ...vals, ...plan.deal }, source, closedAt,
          ...(row.createdAt !== undefined ? { createdAt: Math.min(row.createdAt, now) } : {}),
        });
        if (row.source) await claimDeal(ctx, a.orgId, row.source, res.entityId, rec);
        // Revenue type went in with the plan; contract length and products go on the new row.
        const { contractLengthMonths, products } = row.columns ?? {};
        if (contractLengthMonths !== undefined || products) await ctx.db.patch(res.dealId, { ...(contractLengthMonths !== undefined ? { contractLengthMonths } : {}), ...(products ? { products } : {}) });
      } else {
        const dealId = ctx.db.normalizeId("deals", row.dealId);
        const deal = dealId ? await ctx.db.get(dealId) : null;
        if (!deal || deal.orgId !== a.orgId || deal.archivedAt !== undefined) {
          out.failed.push({ row: row.row, message: "Deal not found" });
          continue;
        }
        before = deal;
        const current = row.source ? await claimedDeal(ctx, a.orgId, row.source) : null;
        const stream = row.source ? await partyLookup(ctx, a.orgId).findEntityByProjection(a.orgId, deal._id) : null;
        const denied = row.source && (row.byId && !current ? "This deal changed while the file was imported. Import the file again." : await gate(row.source, current, deal._id, stream));
        if (denied) {
          out.failed.push({ row: row.row, message: denied });
          continue;
        }
        if (!row.byId && ((row.values.name !== undefined && row.values.name !== deal.name) || (row.companyId !== null && row.companyId !== deal.companyId))) {
          out.failed.push({ row: row.row, message: "The deal no longer matches this row" });
          continue;
        }
        // Its old id says which deal this is, so its name and company are values like the others.
        if (!row.byId) {
          delete vals.name;
          delete vals.companyId;
        }
        freed = await release();
        res = await saveDealEdit(ctx, deal, source, vals, { closedOn: closedAt });
        if (row.source && !current && res.result.status !== "invalid" && !res.rejected.length) await claimDeal(ctx, a.orgId, row.source, res.entityId, rec);
        // The row's own columns change on the row; a change to one alone still counts as an update.
        const changed = Object.fromEntries(Object.entries(row.columns ?? {}).filter(([k, x]) => JSON.stringify(deal[k as keyof typeof deal]) !== JSON.stringify(x)));
        if (Object.keys(changed).length) {
          await ctx.db.patch(deal._id, { ...changed, updatedAt: Date.now() });
          if (res.result.status === "unchanged") res = { ...res, result: { ...res.result, status: "applied" } } as typeof res;
        }
      }
      if (!["invalid", "conflict"].includes(res.result.status)) saved.push(row.row);
      const problems = problemsOf(res);
      if (!await tookAll(reads, a.orgId, freed, res.entityId)) throw rowLost(row.row, problems.map((p) => p.message).join("; ") || NOT_TAKEN);
      const after = before && await ctx.db.get(before._id);
      await rec?.mark(res.entityId, "deal", {
        created: row.kind === "create",
        ...(before && after ? { columns: DEAL_ROW_ONLY.flatMap((column) => JSON.stringify(before[column]) === JSON.stringify(after[column]) ? [] : [{ column, before: before[column] ?? null, after: after[column] ?? null }]) } : {}),
        ...(res.result.status === "deferred" ? { blocked: "Its history is too long to put back" } : {}),
      });
      if (problems.length) out.failed.push({ row: row.row, message: problems.map((p) => p.message).join("; ") });
      else {
        out.streams.push({ row: row.row, streamId: res.entityId });
        if (res.result.status === "unchanged") out.unchanged++;
        else out[row.kind === "create" ? "created" : "updated"]++;
      }
    }
    await keepFilled(saved);
    return out;
  }),
});

/** The deal an old CRM's id leads to, or null when none does or it is gone. */
async function claimedDeal(ctx: QueryCtx, orgId: Id<"organizations">, source: ExternalId): Promise<Id<"deals"> | null> {
  const claim = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", q =>
    q.eq("orgId", orgId).eq("provider", source.provider).eq("externalId", source.externalId)).first();
  const entity = claim && await ctx.db.get(claim.entityId);
  const dealId = entity ? ctx.db.normalizeId("deals", entity.projectionId) : null;
  return dealId && await ctx.db.get(dealId) ? dealId : null;
}

/** Put the people a deal's Contacts cell names on the deals just written, in their roles (`deal_contact` edges). */
export const writeDealMembers = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), runId: v.optional(v.id("csvImportRuns")),
    rows: v.array(v.object({ row: v.number(), streamId: v.string(), members: v.array(v.object({ contactId: v.string(), contactStream: v.optional(v.string()), role: v.string(), keep: v.optional(v.literal(true)) })) })),
  },
  handler: (ctx, a) => recorded(ctx, a.runId, async () => {
    const { access } = await requireImporter(ctx, "deal", a);
    if (!may(access, "deal", "edit")) throw new ConvexError("Your role cannot add people to deals");
    const failed: Array<{ row: number; message: string }> = [];
    let linked = 0;
    for (const r of a.rows) {
      // A single-role assignment can demote its previous holder. Validate the whole cell first.
      const contacts = r.members.flatMap(m => m.contactStream ? [m.contactId, m.contactStream] : [m.contactId]);
      const problem = await unavailableParty(ctx, a.orgId, "contact", contacts);
      if (problem) {
        failed.push({ row: r.row, message: problem });
        continue;
      }
      const res = await setDealRoles(ctx, a.orgId, a.userId, r.streamId, r.members as Array<{ contactId: string; role: DealRole; keep?: true }>);
      linked += res.changed;
      if (res.error) failed.push({ row: r.row, message: res.error });
    }
    return { failed, linked };
  }),
});

/** Link people to their companies with `contact_account` edges, as the person's page does (see `linkCompanies`). */
export const writeCompanyLinks = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), runId: v.optional(v.id("csvImportRuns")), sources: sourceArg,
    history: linkHistory,
    /** A person who has a company keeps it as their primary one, and a link someone removed stays removed. */
    keepPrimary: v.optional(v.boolean()),
    rows: v.array(v.object({
      inferred: v.optional(v.boolean()), missing: v.optional(v.array(v.string())),
      row: v.number(), populated: v.string(), contactId: v.string(), streamId: v.string(), seed: v.optional(v.string()), via: v.optional(v.string()), seedVisible: v.optional(v.boolean()), accountStreams: v.record(v.string(), v.string()), links: v.array(instruction),
    })),
  },
  handler: (ctx, a) => recorded(ctx, a.runId, async (rec) => {
    const denied = linkError(await importRights(ctx, "contact", a));
    if (denied) return { failed: a.rows.map(r => ({ row: r.row, message: denied })), linked: 0 };
    const store = edgeStore(ctx);
    // Every current list run remembers its column before writing links. Read that
    // email-scoped history here. Only the planner decodes older file-wide receipts.
    const promotes = a.rows.some(r => r.links.some(l => l.op === "promote"));
    const { importId, emailColumn, companyColumn } = a.history;
    const columns = promotes ? (await companyListHistory(ctx, { orgId: a.orgId, importId, emailColumn }))?.columns ?? [] : [];
    const mayPromote = async (link: typeof instruction.type, row: string, populated: string, edges: readonly { streamId: string }[]) => {
      if (link.op !== "promote") return false;
      const intent = companyIntent(a.history.lists.concat(columns), companyColumn, i => populated[i] === "1");
      if (intent !== "checkReceipts") return intent === "promote";
      for (const provider of a.history.composite) {
        // Composite receipts cannot identify the email column. Their edge must belong to this contact.
        const stream = await store.findByExternalId(a.orgId, provider, row);
        if (stream && edges.some(edge => edge.streamId === stream)) return false;
      }
      return true;
    };
    const edgeCtx = { orgId: a.orgId, source: { kind: "user" as const, ref: `user:${a.userId}` }, actor: { kind: "user" as const, id: a.userId }, now: Date.now() };
    const failed: Tally["failed"] = [];
    let linked = 0;
    for (const r of a.rows) {
      rec?.subject(r.contactId, r.streamId);
      const externalId = String(r.row);
      const pending = [];
      for (const link of r.links) {
        if (!await store.findByExternalId(a.orgId, a.sources[link.field], externalId)) pending.push(link);
      }
      if (!pending.length) continue;
      const ids = pending.flatMap(l => l.targets);
      if (r.missing?.some(id => ids.includes(id))) {
        failed.push({ row: r.row, message: "A company is no longer in the register" });
        continue;
      }
      if (!ctx.db.normalizeId("canonEntities", r.streamId) || !r.contactId.startsWith("con_")
        || pending.some(l => !l.targets.length || (l.field === "company" && l.targets.length !== 1)) || ids.some(id => !id.startsWith("acc_"))) {
        failed.push({ row: r.row, message: "Contact or company not found" });
        continue;
      }
      const streams = ids.flatMap(id => r.accountStreams[id] ?? []);
      const problem = await unavailableParty(ctx, a.orgId, "contact", [r.contactId, r.streamId])
        ?? await unavailableParty(ctx, a.orgId, "account", [...ids, ...streams]);
      if (problem) {
        failed.push({ row: r.row, message: problem });
        continue;
      }
      // The association writer's bounded read includes tombstones. A primary outside that window would be invisible.
      const all = await store.edgesFrom(a.orgId, "contact_account", r.contactId, EDGES_PER_RECORD_MAX + 1);
      // Any existing edge, including a tombstone, supersedes the register's former company.
      const candidate = all.length ? undefined : r.seed;
      const seedStream = candidate && r.accountStreams[candidate];
      const prior = candidate ? await partyProblem(ctx, a.orgId, "account", seedStream ? [candidate, seedStream] : [candidate]) : null;
      if (prior?.refuseSeed) {
        failed.push({ row: r.row, message: prior.message });
        continue;
      }
      const seed = prior || r.seedVisible === false || r.inferred ? undefined : candidate;
      // Keyed by the company each link was made to. After a merge two links can show the same company, and both can be demoted.
      const links = new Map(all.map(edge => [edge.originalToId ?? edge.toId, edge]));
      const linkTo = (id: string) => edgeShowing([...links.values()], id);
      const writes = [];
      const settled = a.keepPrimary && (!!seed || all.some(edge => edge.active && edge.primary));
      for (const link of pending) {
        const primary = await mayPromote(link, externalId, r.populated, all);
        writes.push({ link, primary: primary && !settled && !(a.keepPrimary && link.targets.some(linkTo)) });
      }
      const ends = new Set([...links.keys(), ...writes.flatMap(w => w.link.targets.filter(id => w.primary ? !linkTo(id)?.active : !linkTo(id)))]);
      if (seed) ends.add(seed);
      if (all.length > EDGES_PER_RECORD_MAX || ends.size > EDGES_PER_RECORD_MAX) {
        failed.push({ row: r.row, message: "Too many company links to safely update this contact" });
        continue;
      }
      // Re-reading the entire list for each added company can exceed a transaction's document budget.
      // Keep the complete set current through the same edge writer, including seeds and primary changes.
      const current: typeof store = {
        ...store,
        async edgesFrom(orgId, association, fromId, limit) {
          if (orgId === a.orgId && association === "contact_account" && fromId === r.contactId) return [...links.values()].slice(0, limit);
          return store.edgesFrom(orgId, association, fromId, limit);
        },
        async putEdge(orgId, edge) {
          await store.putEdge(orgId, edge);
          if (orgId === a.orgId && edge.association === "contact_account" && edge.fromId === r.contactId) {
            links.set(edge.toId, await displayedCompanyEdge(ctx, a.orgId, edge));
          }
        },
      };
      for (const { link, primary } of writes) {
        for (const toId of link.targets) {
          // A removed edge on a legacy mixed row is a seller decision. Only a fresh singular instruction can restore it.
          // One an undo removed is nobody's decision.
          const had = linkTo(toId);
          if (!primary && had && (had.active || !await undoRemoved(store, had.streamId))) continue;
          const res = await applyEdgeCommand(current, edgeCtx, { op: "link", fromId: r.contactId, toId, primary }, seed && (r.via ?? seed));
          if (res.status === "invalid") throw new ConvexError(res.message);
          if (res.status === "applied") linked++;
          const edge = linkTo(toId);
          if (!edge?.active || (primary && !edge.primary)) throw new ConvexError("Could not verify the saved Company link.");
        }
        if (link.op === "promote" && !primary) continue;
        const first = linkTo(link.targets[0])!;
        await store.addExternalId(a.orgId, first.streamId, a.sources[link.field], externalId);
        await rec?.claim(r.streamId, "contact", { stream: first.streamId, provider: a.sources[link.field], externalId });
      }
    }
    return { failed, linked };
  }),
});

/**
 * Write up to RECORD_BATCH planned rows of leads, products, activities or any other registry object, through the object
 * API's `save`: a row is created with its original `createdAt`, found again on a re-run by its file row (external id
 * `csv:<importId>:<object>` / row) and then saved over itself, which changes nothing. An activity then gets an
 * `activity_target` edge to each record it is about.
 */
export const writeRecords = internalMutation({
  args: {
    orgId: v.id("organizations"), userId: v.id("users"), runId: v.optional(v.id("csvImportRuns")), importId: v.string(), admitted: v.record(v.string(), v.union(v.string(), v.null())),
    rows: v.array(v.object({ source: sourceId, row: v.number(), object: v.string(), values, createdAt: v.union(v.number(), v.null()), targets: v.array(v.string()) })),
  },
  handler: (ctx, a): Promise<Tally> => recorded(ctx, a.runId, async (rec) => {
    const { access } = await requireImporter(ctx, undefined, a);
    const admitted = new Set(Object.keys(a.admitted));
    const out: Tally = { created: 0, updated: 0, unchanged: 0, failed: [] };
    // Records and their links must allocate ledger positions from the same shard-head cache.
    const store = edgeStore(ctx);
    const stores: UndoStores = { edges: store, party: partyStores(ctx, undefined, store), deal: dealStores(ctx, store) };
    const defs = new Map<string, ResolvedObjectDef>();
    const fail = (row: number, message: string) => out.failed.push({ row, message });
    for (const r of a.rows) {
      if (!isRecordObject(r.object) && !isActivityObject(r.object)) {
        fail(r.row, `${r.object} cannot be imported`);
        continue;
      }
      let def = defs.get(r.object);
      if (!def) defs.set(r.object, def = await loadDef(ctx, a.orgId, r.object as StandardObjectName));
      if (def.fields.some(f => f.required && f.type === "lookup" && f.archivedAt === undefined)) {
        fail(r.row, `${r.object} cannot be imported because it requires a linked record`);
        continue;
      }
      const now = Date.now();
      const { provider, externalId } = r.source ?? { provider: `csv:${a.importId}:${r.object}`, externalId: String(r.row) };
      const saveCtx: SaveContext = {
        orgId: a.orgId, def, source: { kind: "import", ref: `csv:${a.importId}:${r.row}` }, actor: { kind: "user", id: a.userId }, now,
        alwaysKeepHotRow: def.residency === "all",
      };
      const found = await store.findByExternalId(a.orgId, provider, externalId);
      const undone = found ? await matched(ctx, a.orgId, found) : null;
      const isNew = !found || undone?.kind === "free";
      if (undone?.kind === "archived") {
        fail(r.row, archivedMessage(undone.name));
        continue;
      }
      const message = recordWriteError(access, r, !isNew);
      if (message) {
        fail(r.row, message);
        continue;
      }
      const missingTarget = isActivityObject(r.object) && ["accountId", "contactId", "dealId"].some(key => {
        const id = r.values[key];
        return typeof id === "string" && id && !r.targets.includes(id);
      });
      if (missingTarget || r.targets.some(id => !isActivityObject(r.object) || !id || r.values[`${targetObjectOf(id)}Id`] !== id
        || (targetObjectOf(id) !== "deal" && !admitted.has(id)))) {
        fail(r.row, "Invalid activity target");
        continue;
      }
      const errors = await referenceErrors(ctx, { orgId: a.orgId, access, admitted }, def, r.values);
      for (const id of r.targets) {
        const object = targetObjectOf(id);
        const stream = a.admitted[id];
        const problem = object !== "deal" && await unavailableParty(ctx, a.orgId, object, stream ? [id, stream] : [id]);
        if (problem) errors.push({ field: `${object}Id`, message: problem });
      }
      if (errors.length) {
        fail(r.row, errors.map(e => e.message).join("; "));
        continue;
      }
      if (undone?.kind === "free") await revive(ctx, stores, a.orgId, a.userId, { streamId: undone.streamId, object: r.object }, undone.receipts);
      const freed = await releaseUnique(ctx, store, { orgId: a.orgId, userId: a.userId, def, object: r.object, values: r.values, own: found, stores: () => stores });
      const cmd: SaveCommand = found
        ? { op: "update", streamId: found, values: r.values }
        : { op: "create", values: r.values, externalId: { provider, externalId }, ...(r.createdAt !== null ? { createdAt: r.createdAt } : {}) };
      const res = await save(store, saveCtx, cmd);
      if (res.status === "invalid" || res.status === "conflict") {
        const why = res.status === "invalid" ? res.errors.map((e) => e.message).join("; ") : "The record changed while it was imported";
        if (freed.length || undone?.kind === "free") throw rowLost(r.row, why);
        fail(r.row, why);
        continue;
      }
      if (!await tookAll(store, a.orgId, freed, res.streamId)) throw rowLost(r.row, NOT_TAKEN);
      if (isNew) await rec?.mark(res.streamId, r.object, { created: true });
      let changed = res.status !== "unchanged";
      if (r.targets.length) {
        const edgeCtx = { orgId: a.orgId, source: { kind: "user" as const, ref: `user:${a.userId}` }, actor: { kind: "user" as const, id: a.userId }, now };
        const edge = await applyEdgeCommand(store, edgeCtx, { op: "target", activityId: res.streamId, toIds: r.targets });
        if (edge.status === "invalid") throw new ConvexError(edge.message);
        changed ||= edge.status === "applied";
      }
      if (!changed) out.unchanged++;
      else out[isNew ? "created" : "updated"]++;
    }
    return out;
  }),
});
