/**
 * Merge duplicate companies or people, and undo it (CP15a, lib/canon/partyMerge.ts).
 *
 * `preview` reads the records side by side with each value's source and the default pick per field. `merge`
 * and `undo` are actions: they read what the register knows (the people at a company, the activities that
 * name a record in a lookup), run the merge or its undo in one transaction, and return once it commits. The
 * record service projects it after: the pages that show a merge hold its losers off their lists and the
 * survivor's values on its page until their reads have it (src/components/records/pending-edits.ts). Only
 * admins and managers merge.
 */
import { can, refusal } from "./lib/capabilities";
import { ConvexError, v, type Infer } from "convex/values";
import { action, internalMutation, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getCurrentUser } from "./lib";
import { accessFor, dealVisible, sightJudge } from "./permissions";
import { dealOfStream } from "./dealCommittee";
import { joinRefusal, split } from "./dealTwins";
import { visibleIds } from "./lib/scopedRecordClient";
import { FACTS_PER_ATTRIBUTE, dealDef, dealEntity, dealStores, identitySeed, partyStores } from "./canon";
import { edgeStore, settleAfterCommit } from "./associations";
import { mergedAway } from "./lib/mergedAway";
import { callerClient, clientFor, contactSnapshotOf, recordSnapshotOf, requireCaller, type ActionCaller } from "./records";
import { hiddenFields, lockedFields, may } from "./lib/access";
import { foldAll, project } from "./lib/objects/fold";
import { DEAL_ATTRIBUTES } from "./lib/canon/attributes";
import { ensureDealStream } from "./lib/canon/dealLedger";
import { isPersonFact, winningFact } from "./lib/canon/personHold";
import { materialize, save, StreamTooLongError, WRITE_FOLD_CAP } from "./lib/objects/write";
import { resolveObjectDef, STANDARD_OBJECTS, type OrgObjectExtension } from "./lib/objects/registry";
import { fromStored } from "./lib/objects/validators";
import { moveEnrollment } from "./lib/sequences/lifecycle";
import { fieldClaimStore } from "./lib/fieldClaimStore";
import { linkedActivities } from "./lib/activities";
import { writtenRows } from "./lib/syncUnchanged";
import { asEntry, asState, registerStreamOf } from "./objects";
import {
  defaultPicks, encodeUndo, MergeError, mergeableFields, mergePreviewFields, mergeParties, MERGE_RECORDS_MAX, unmergeParties,
  type MergeCell, type MergeStores, type MergeUndo,
} from "./lib/canon/partyMerge";
import { standing } from "./lib/canon/partyLedger";
import type { RecordClient } from "./lib/recordClient";
import type { AccountRow, ContactRow } from "./lib/recordContract";
import type { RegisterListRow } from "./lib/objects/listSpec";

const object = v.union(v.literal("account"), v.literal("contact"));
/** What a merge here may be of: a deal joined with its CRM's too (dealTwins.ts), undone from the same place. */
const mergedObject = v.union(object, v.literal("deal"));
type PartyObject = "account" | "contact";
/** People checked for visibility per losing company. */
const PEOPLE_PER_COMPANY = 200;

const accountSnapshot = v.object({
  id: v.string(), domain: v.string(), name: v.string(), updatedAt: v.number(),
  industry: v.optional(v.string()), employees: v.optional(v.number()), country: v.optional(v.string()),
  linkedinUrl: v.optional(v.string()), status: v.optional(v.string()), ownerId: v.optional(v.string()),
});
const contactSnapshot = v.object({
  id: v.string(), fullName: v.string(), updatedAt: v.number(),
  email: v.optional(v.string()), title: v.optional(v.string()), linkedinUrl: v.optional(v.string()), emailStatus: v.optional(v.string()),
});
const party = v.object({ recordId: v.string(), streamId: v.optional(v.string()), snapshot: v.optional(v.union(accountSnapshot, contactSnapshot)) });

function boundedFacts(facts: MergeStores["facts"]): MergeStores["facts"] {
  return {
    ...facts,
    async factsFor(entityId, field) {
      const rows = await facts.factsFor(entityId, field);
      if (rows.length >= FACTS_PER_ATTRIBUTE) throw new MergeError("A field has too much history to merge safely.");
      return rows;
    },
  };
}

async function existingDealStream(ctx: MutationCtx, deal: Doc<"deals">) {
  const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) =>
    q.eq("orgId", deal.orgId).eq("projectionId", deal._id)).first();
  return entity?.entityType === "opportunity" && !entity.mergedInto ? entity._id : null;
}

function mergeStores(ctx: MutationCtx, orgId: Id<"organizations">, undo?: Doc<"recordMerges">): MergeStores {
  const edges = edgeStore(ctx, orgId);
  const deals = dealStores(ctx, edges);
  if (!undo) deals.facts = boundedFacts(deals.facts);
  const rowsById = new Map<string, { row: Doc<"deals">; stream: Id<"canonEntities"> | null }>();
  let initializationReads = 0;
  let definition: ReturnType<typeof dealDef> | undefined;
  const party = partyStores(ctx);
  return {
    ...party,
    facts: undo ? party.facts : boundedFacts(party.facts),
    objects: edges, edges, fieldClaims: fieldClaimStore(ctx, !undo),
    async setMergedInto(entityId, into) {
      await ctx.db.patch(entityId as Id<"canonEntities">, { mergedInto: into ? (into as Id<"canonEntities">) : undefined });
    },
    get dealInitReads() { return initializationReads; },
    async dealsOfCompany(orgId, companyId) {
      const rows = await ctx.db.query("deals").withIndex("by_orgId_companyId", (q) => q.eq("orgId", orgId as Id<"organizations">).eq("companyId", companyId)).take(201);
      // A deal the sync has reserved but not written gets its company when that write lands.
      const written = writtenRows(rows);
      if (rows.length <= 200 && rowsById.size + written.length <= 200) for (const row of written) {
        const stream = await existingDealStream(ctx, row);
        // ensureDealStream reads every deal attribute plus company and owner. Allow for identity,
        // mirror and ledger lookups too when this is the first write to an older deal.
        if (!stream || !await edges.getHotRow(stream)) initializationReads += DEAL_ATTRIBUTES.length + 10;
        rowsById.set(row._id, { row, stream });
      }
      return (rows.length > 200 ? rows : written).map((d) => d._id);
    },
    async setDealCompany(dealId, from, to, change) {
      const cached = rowsById.get(dealId);
      const deal = cached?.row ?? await ctx.db.get(dealId as Id<"deals">);
      if (!deal || deal.companyId !== from) {
        if (change.undo) return null;
        throw new MergeError("A deal changed company. Try the merge again.");
      }
      definition ??= dealDef(ctx, orgId);
      const stream = cached ? cached.stream : await existingDealStream(ctx, deal);
      return moveDealCompany(deals, await definition, stream ?? await dealEntity(ctx, deal), deal, to, change, undo);
    },
    async supersedeFact(factId) {
      await ctx.db.patch(factId as Id<"facts">, { status: "superseded" });
    },
  };
}

// companyId is a ledger-only lookup. Retarget its winner without dating it ahead of a later CRM snapshot.
// Keep the original observation so a repeated CRM snapshot still confirms the same value.
async function moveDealCompany(
  stores: ReturnType<typeof dealStores>, def: Awaited<ReturnType<typeof dealDef>>, streamId: string,
  deal: Doc<"deals">, to: string, change: Parameters<MergeStores["setDealCompany"]>[3], legacy?: Doc<"recordMerges">,
) {
  const ref = `user:${change.userId}:${change.undo ? "unmerge" : "merge"}:${change.mergeId}`;
  const orgId = deal.orgId;
  const now = Date.now();
  if (!change.undo && !await stores.objects.getHotRow(streamId)) {
    const init = await ensureDealStream(stores, { dealId: deal._id, row: deal, orgId, streamId, def, now });
    if (init.status === "deferred") throw new MergeError("A deal has too much history to move safely.");
  }
  const current = await materialize(stores.objects, streamId, WRITE_FOLD_CAP);
  if (change.undo && (!current?.complete || !["active", "deleted"].includes(current.state.lifecycle.status))) return null;
  if (current && !current.complete) throw new MergeError("A deal has too much history to move safely.");
  const state = current?.state;
  let field = state?.fields.companyId;
  // Old merges wrote the company as a user assertion in the merge transaction. Recover the preceding fold
  // only when that exact assertion still wins. A later personal edit stays personal.
  if (legacy && !change.expected) {
    const last = winningFact(field?.candidates ?? []);
    if (!legacy.mergedBy || last?.sourceRef !== `user:${legacy.mergedBy}:${deal._id}` || last.observedAt !== legacy.mergedAt) return null;
    const entries = await stores.objects.readEntries(streamId, 0, WRITE_FOLD_CAP + 1);
    if (entries.length > WRITE_FOLD_CAP) return null;
    const index = entries.findIndex((e) => e.observedAt === last.observedAt && e.source.ref === last.sourceRef);
    if (index < 0) return null;
    field = foldAll(entries.slice(0, index))?.fields.companyId;
  }
  const winner = winningFact(field?.candidates ?? []);
  if (change.expected && winner?.factId !== change.expected && (!winner || isPersonFact(winner) || winner.value !== deal.companyId)) return null;
  const fieldId = def.byApiName.get("companyId")!.fieldId;
  const factId = winner?.factId ?? `${streamId}@${(state?.version ?? 0) + 1}#0`;
  const fold = winner && field ? {
    ...field, candidates: field.candidates.map((c) => c === winner ? { ...c, value: to } : c),
  } : {
    candidates: [{ factId, fieldId, value: to, sourceKind: "import" as const, sourceRef: ref, observedAt: 0, confidence: 1 }],
    pending: [], observed: [],
  };
  const result = await save(stores.objects, {
    orgId, def, now, actor: { kind: "user", id: change.userId }, source: { kind: "import", ref },
  }, { op: "revert", streamId, mergeId: change.mergeId, fields: [{ fieldId, fold }], archived: true });
  if (change.undo && result.status !== "applied") return null;
  if (result.status !== "applied") throw new MergeError("A deal could not move. Try the merge again.");
  await stores.patchRow(deal._id, { companyId: to, updatedAt: now });
  return factId;
}

async function dismissed(ctx: QueryCtx, orgId: Id<"organizations">, object: Doc<"recordMerges">["object"], left: string, right: string) {
  const [a, b] = [left, right].sort();
  return ctx.db.query("duplicateDismissals").withIndex("by_orgId_object_pair", (q) =>
    q.eq("orgId", orgId).eq("object", object).eq("a", a).eq("b", b)).unique();
}

export class DismissedPair extends MergeError {}
/** What a merge of two records someone marked separate says. */
export const KEPT_APART = "These records were marked as separate.";

export async function checkDismissals(ctx: QueryCtx, merge: Pick<MergeWrite, "orgId" | "object" | "survivor" | "losers">) {
  const groups: string[][] = [];
  let reads = 0;
  let total = merge.losers.length;
  for (const p of [merge.survivor, ...merge.losers]) {
    const stream = (p.streamId && ctx.db.normalizeId("canonEntities", p.streamId)) || await registerStreamOf(ctx, merge.orgId, merge.object, p.recordId);
    const ids = [p.recordId];
    const pending = stream ? [{ stream, depth: 1 }] : [];
    for (const node of pending) {
      const children = await ctx.db.query("recordMerges").withIndex("by_orgId_survivorStream_undoneAt", (q) =>
        q.eq("orgId", merge.orgId).eq("survivorStream", node.stream).eq("undoneAt", undefined)).take(51);
      for (const child of children.flatMap((m) => m.losers)) {
        if (++total > 50 || node.depth >= 8) throw new MergeError("Undo an earlier merge before combining more records.");
        ids.push(child.recordId);
        pending.push({ stream: child.stream, depth: node.depth + 1 });
      }
    }
    for (const group of groups) for (const left of group) for (const right of ids) {
      reads++;
      if (await dismissed(ctx, merge.orgId, merge.object, left, right)) throw new DismissedPair(KEPT_APART);
    }
    groups.push(ids);
  }
  return reads;
}

/** A failure the person can act on, as a ConvexError; anything else is a bug and stays one. */
async function asMergeError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    if (cause instanceof StreamTooLongError) throw new ConvexError("This record is missing its current values. Ask an admin to rebuild it.");
    if (cause instanceof MergeError) throw new ConvexError(cause.message);
    throw cause;
  }
}

/** A merge as its transaction writes it: the parties as the register named them, the picks, and what moves. */
export const mergeWriteArgs = v.object({
  orgId: v.id("organizations"), userId: v.id("users"), object, mergeId: v.string(),
  survivor: party, losers: v.array(party), picks: v.record(v.string(), v.string()),
  seeds: v.array(v.object({ contactId: v.string(), accountId: v.string() })), activityIds: v.array(v.string()),
});
export type MergeWrite = Infer<typeof mergeWriteArgs>;

type StoredUndo = MergeUndo & {
  enrollment?: Awaited<ReturnType<typeof moveEnrollment>>;
  steps?: Array<{ id: Id<"dealPlaySteps">; contactId: string }>;
};

async function moveContactWork(ctx: MutationCtx, a: MergeWrite, undo: StoredUndo) {
  const ids = a.losers.map((l) => l.recordId);
  const survivor = await standing(partyStores(ctx), a.orgId, "contact", undo.survivor.streamId);
  undo.enrollment = await moveEnrollment(ctx, a.orgId, a.userId, ids, a.survivor.recordId, undefined, survivor?.values);
  const steps: NonNullable<StoredUndo["steps"]> = [];
  for (const contactId of ids) {
    const cadences = await ctx.db.query("linkedinEnrollments").withIndex("by_orgId_and_contactId", (q) =>
      q.eq("orgId", a.orgId).eq("contactId", contactId)).take(51);
    if (cadences.length > 50 || cadences.some((r) => ["queued", "invited", "connected"].includes(r.state))) {
      throw new MergeError("This person has active LinkedIn outreach or too much outreach history to merge safely.");
    }
    const rows = await ctx.db.query("dealPlaySteps").withIndex("by_orgId_and_contactId_and_state", (q) =>
      q.eq("orgId", a.orgId).eq("contactId", contactId).eq("state", "planned")).take(101 - steps.length);
    if (steps.length + rows.length > 100) throw new MergeError("A merge can move at most 100 planned deal steps.");
    for (const row of rows) {
      if (row.queuedAt !== undefined) throw new MergeError("A deal step is queued for this person. Finish it before merging.");
      steps.push({ id: row._id, contactId });
    }
  }
  // Leave the draft addressed to its original recipient. The sender hides mismatched drafts.
  for (const step of steps) await ctx.db.patch(step.id, { contactId: a.survivor.recordId });
  undo.steps = steps;
}

/** Write a merge in one transaction and keep its undo. */
export const apply = internalMutation({
  args: mergeWriteArgs.fields,
  returns: v.null(),
  handler: (ctx, a) => writeMerge(ctx, a),
});

/** A merge in the caller's transaction, so another write can commit with it (an approved account hierarchy merge). */
export async function writeMerge(ctx: MutationCtx, a: MergeWrite | (Omit<MergeWrite, "userId"> & { automatic: NonNullable<Doc<"recordMerges">["automatic"]> })): Promise<null> {
  return asMergeError(async () => {
    const now = Date.now();
    if (await mergeOf(ctx, a.orgId, a.mergeId)) throw new MergeError("This merge was already made");
    // A record merged a moment ago still lists in the register until the projector hides it. Its identities resolve to
    // its survivor, so merging it again would merge (or move things onto) that survivor instead: refused.
    const parties = [a.survivor, ...a.losers];
    const gone = await mergedAway(ctx, a.orgId, a.object, parties.map((p) => p.recordId));
    for (const p of parties) {
      const stream = p.streamId ? ctx.db.normalizeId("canonEntities", p.streamId) : null;
      if (stream && (await ctx.db.get(stream))?.mergedInto) gone.push(p.recordId);
    }
    if (gone.length) throw new MergeError(`${gone[0]} was already merged into another record; reload and try again`);
    const dismissalReads = await checkDismissals(ctx, a);
    const seed = (entityId: string) => identitySeed(ctx, entityId as Id<"canonEntities">);
    const withSeed = (p: typeof a.survivor) => ({ ...p, identitySeed: seed });
    const undo = await mergeParties(mergeStores(ctx, a.orgId), {
      orgId: a.orgId, object: a.object, userId: "automatic" in a ? null : a.userId, now, mergeId: a.mergeId,
      dismissalReads, survivor: withSeed(a.survivor), losers: a.losers.map(withSeed), picks: a.picks, seeds: a.seeds, activityIds: a.activityIds,
    });
    if (!("automatic" in a) && a.object === "contact") await moveContactWork(ctx, a, undo);
    await ctx.db.insert("recordMerges", {
      orgId: a.orgId, mergeId: a.mergeId, object: a.object, survivorStream: undo.survivor.streamId as Id<"canonEntities">, survivorId: a.survivor.recordId,
      losers: undo.losers.map((l) => ({ stream: l.streamId as Id<"canonEntities">, recordId: l.recordId, title: l.title })),
      undo: encodeUndo(undo), mergedAt: now, ...("automatic" in a ? { automatic: a.automatic, automaticAt: now } : { mergedBy: a.userId }),
    });
    return null;
  });
}

async function mergeOf(ctx: { db: QueryCtx["db"] }, orgId: Id<"organizations">, mergeId: string): Promise<Doc<"recordMerges"> | null> {
  return ctx.db.query("recordMerges").withIndex("by_orgId_and_mergeId", (q) => q.eq("orgId", orgId).eq("mergeId", mergeId)).unique();
}

export const survivorOf = internalQuery({
  args: { orgId: v.id("organizations"), mergeId: v.string() },
  handler: async (ctx, a) => {
    const merge = await mergeOf(ctx, a.orgId, a.mergeId);
    return merge ? { object: merge.object, survivorId: merge.survivorId, undone: merge.undoneAt !== undefined } : null;
  },
});

/** Undo a merge in one transaction. Names the fields, links and work that could not be put back. */
export const revert = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), mergeId: v.string() },
  returns: v.object({ kept: v.array(v.string()), object: mergedObject }),
  handler: async (ctx, a) => asMergeError(async () => {
    const merge = await mergeOf(ctx, a.orgId, a.mergeId);
    if (!merge) throw new MergeError("Merge not found");
    if (merge.undoneAt) throw new MergeError("This merge was already undone");
    // Its survivor merged into another record since: that merge comes off first, or this one would restore records
    // around a survivor that is itself gone.
    if ((await ctx.db.get(merge.survivorStream))?.mergedInto) throw new MergeError(`${merge.survivorId} was merged into another record since; undo that merge first`);
    const kept = merge.object === "deal" ? await split(ctx, merge, a.userId) : await unmerge(ctx, merge, a.userId);
    const ids = [merge.survivorId, ...merge.losers.map((l) => l.recordId)].sort();
    // Two deals again count twice again, so they are back to settle: joined another way, or said to be different (dealTwins.ts).
    if (merge.object !== "deal") for (const [i, left] of ids.entries()) for (const right of ids.slice(i + 1)) {
      if (!await dismissed(ctx, a.orgId, merge.object, left, right)) {
        await ctx.db.insert("duplicateDismissals", { orgId: a.orgId, object: merge.object, a: left, b: right, dismissedBy: a.userId, dismissedAt: Date.now() });
      }
    }
    await ctx.db.patch(merge._id, { undoneAt: Date.now(), undoneBy: a.userId });
    return { kept, object: merge.object };
  }),
});

/** Undo a merge of companies or people, with the outreach and deal steps it moved. Names what could not be put back. */
async function unmerge(ctx: MutationCtx, merge: Doc<"recordMerges">, userId: Id<"users">): Promise<string[]> {
  const undo = JSON.parse(merge.undo) as StoredUndo;
  const enrollment = undo.enrollment && await moveEnrollment(ctx, merge.orgId, userId, [merge.survivorId], undo.enrollment.contactId, undo.enrollment);
  const { kept } = await unmergeParties(mergeStores(ctx, merge.orgId, merge), { orgId: merge.orgId, userId: userId, now: Date.now(), mergeId: merge.mergeId, undo });
  if (undo.enrollment && (!enrollment || enrollment.keptPaused)) {
    kept.push(`enrollment:${undo.enrollment.id}`);
  }
  for (const step of undo.steps ?? []) {
    const row = await ctx.db.get(step.id);
    if (row?.orgId === merge.orgId && row.contactId === merge.survivorId && row.state === "planned" && row.queuedAt === undefined) {
      await ctx.db.patch(step.id, { contactId: step.contactId });
    } else kept.push(`step:${step.id}`);
  }
  return kept;
}

/** Whether a member (with the capabilities of a workspace role, lib.ts withRole) holds cleanup.run. */
const mayMerge = (who: { role: string; capabilities?: readonly string[] }) => can(who, "cleanup.run");

/** The live register rows `ids` name, in that order; a deleted, merged or unknown one is an error. */
async function liveRows(client: RecordClient, orgId: string, obj: PartyObject, ids: readonly string[]): Promise<RegisterListRow[]> {
  const page = await client.listRegister(orgId, obj, { filter: [{ field: "id", op: "in", value: [...ids] }], limit: ids.length });
  const byId = new Map(page.rows.map((r) => [r.id, r]));
  return ids.map((id) => {
    const row = byId.get(id);
    if (!row) throw new ConvexError(`${obj === "account" ? "Company" : "Person"} ${id} is not in the list; reload and try again`);
    return row;
  });
}

const checkIds = (ids: readonly string[]) => {
  if (ids.length < 2 || ids.length > MERGE_RECORDS_MAX) throw new ConvexError(`Pick 2 to ${MERGE_RECORDS_MAX} records to merge`);
  if (new Set(ids).size !== ids.length) throw new ConvexError("Pick each record once");
};

/**
 * Each record's stream values with their sources and times, as the merge dialog shows them, by record id. A record
 * the register lists with no stream may have one the projector has not linked yet (a merge or a first write just
 * promoted it): it is found as registerRowNow finds it, so a second preview never shows the values from before.
 */
export const streamCells = internalQuery({
  args: { orgId: v.id("organizations"), object, records: v.array(v.object({ id: v.string(), stream: v.union(v.string(), v.null()) })) },
  handler: async (ctx, a) => {
    const ext = await ctx.db.query("objectDefs").withIndex("by_orgId_apiName", (q) => q.eq("orgId", a.orgId).eq("apiName", a.object)).unique();
    const def = resolveObjectDef(STANDARD_OBJECTS[a.object], ext ? fromStored<OrgObjectExtension>(ext) : undefined);
    const fields = mergePreviewFields(def);
    const out: Record<string, { version: number; cells: Record<string, MergeCell> }> = {};
    for (const record of a.records) {
      const id = (record.stream ? ctx.db.normalizeId("canonEntities", record.stream) : null) ?? await registerStreamOf(ctx, a.orgId, a.object, record.id);
      const entity = id ? await ctx.db.get(id) : null;
      if (!entity || entity.orgId !== a.orgId) continue;
      const hot = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", a.orgId).eq("streamId", entity._id)).unique();
      const entries = hot ? [] : await ctx.db.query("ledgerEntries").withIndex("by_streamId_version", (q) => q.eq("streamId", entity._id)).take(WRITE_FOLD_CAP + 1);
      if (entries.length > WRITE_FOLD_CAP) throw new ConvexError("This record has too much history to preview safely.");
      const state = hot ? asState(hot) : foldAll(entries.map(asEntry));
      if (!state) continue;
      const row = project(def, state);
      const cells: Record<string, MergeCell> = {};
      for (const f of fields) {
        const meta = row.meta[f.fieldId];
        const fact = meta?.factId ? state.fields[f.fieldId]?.candidates.find((c) => c.factId === meta.factId) : undefined;
        cells[f.apiName] = { value: row.values[f.fieldId] ?? null, sourceKind: meta?.sourceKind ?? null, at: fact ? fact.validFrom ?? fact.observedAt : null };
      }
      // The version of what was read: the stream's, which can be past the register row's.
      out[record.id] = { version: state.version, cells };
    }
    return {
      streamed: out,
      listed: fields.map(({ apiName, label }) => ({ apiName, label })),
      all: mergeableFields(def).map((f) => f.apiName),
    };
  },
});

export type MergePreview = {
  object: PartyObject;
  /** The fields a merge picks values for, and the ones (a unique domain or email, an email status) that stay the survivor's. */
  fields: Array<{ apiName: string; label: string; fixed: boolean }>;
  records: Array<{ id: string; title: string; version: number; cells: Record<string, MergeCell> }>;
  /** Field -> the record whose value it keeps unless the person picks another. */
  picks: Record<string, string>;
};

/** The records side by side, each value with its source and when it became true, and the default pick per field. */
export const preview = action({
  args: { object, ids: v.array(v.string()) },
  handler: async (ctx, a): Promise<MergePreview> => {
    checkIds(a.ids);
    const caller = await requireCaller(ctx, { read: true });
    if (!mayMerge(caller)) throw new ConvexError("Only admins and managers can merge records");
    // A merge shows and picks every field of every record: not for a role with a hidden or read-only one (CP14).
    if (lockedFields(caller.access, a.object).length) throw new ConvexError("Merging needs every field visible and editable for your role; ask an admin");
    // The records as the caller sees them (CP14): one they cannot see is not in the list.
    const client = callerClient(ctx, caller);
    const rows = await liveRows(client, caller.orgId, a.object, a.ids);
    const { streamed, listed, all } = await ctx.runQuery(internal.recordMerges.streamCells, {
      orgId: caller.orgId as Id<"organizations">, object: a.object, records: rows.map((r) => ({ id: r.id, stream: r.stream ?? null })),
    });
    const records = rows.map((r) => ({
      id: r.id, title: r.title || r.id, version: streamed[r.id]?.version ?? r.version,
      // A row nobody has worked has no stream: its values are the register's, as an import from the row.
      cells: streamed[r.id]?.cells || Object.fromEntries(listed.map((f) => [f.apiName, {
        value: (r.values[f.apiName] ?? null) as MergeCell["value"], sourceKind: r.values[f.apiName] == null ? null : "import", at: r.updatedAt,
      }])),
    }));
    return {
      object: a.object,
      fields: listed.map((f) => ({ apiName: f.apiName, label: f.label, fixed: !all.includes(f.apiName) })),
      records,
      picks: defaultPicks(all, records),
    };
  },
});

/** The row a promotion starts its stream from, for a row nobody has worked yet. */
async function partyOf(client: RecordClient, orgId: string, obj: PartyObject, row: RegisterListRow) {
  if (row.stream) return { recordId: row.id, streamId: row.stream };
  const full = obj === "account" ? (await client.get(orgId, row.id))?.account ?? null : await client.getContact(orgId, row.id);
  if (!full) throw new ConvexError(`${row.id} is not in the list; reload and try again`);
  return { recordId: row.id, snapshot: obj === "account" ? recordSnapshotOf(full as AccountRow) : contactSnapshotOf(full as ContactRow) };
}

/**
 * Merge `loserIds` into `survivorId`. `picks` names, per field, the record whose value survives; a field
 * not named keeps the survivor's. Returns the merge's id, which its undo names.
 */
export const merge = action({
  args: { object, survivorId: v.string(), loserIds: v.array(v.string()), picks: v.record(v.string(), v.string()) },
  handler: async (ctx, a): Promise<{ mergeId: string; survivorId: string }> => mergeAs(ctx, await requireCaller(ctx), a),
});

/**
 * A merge as `caller`, with their role's checks and their sight of every record (CP14). `write` commits it:
 * by default its own transaction (`apply`); an approved account hierarchy merge commits its decision with it.
 * It returns at commit; `settle` also waits for the record service to project it (associations.settleAfterCommit).
 */
export async function mergeAs(
  ctx: ActionCtx, caller: ActionCaller, a: { object: PartyObject; survivorId: string; loserIds: readonly string[]; picks: Record<string, string> },
  write: (merge: MergeWrite) => Promise<unknown> = (merge) => ctx.runMutation(internal.recordMerges.apply, merge),
  opts: { settle?: boolean } = {},
): Promise<{ mergeId: string; survivorId: string }> {
  const ids = [a.survivorId, ...a.loserIds];
  checkIds(ids);
  if (!mayMerge(caller)) throw new ConvexError("Only admins and managers can merge records");
  // A merge shows and picks every field of every record: not for a role with a hidden or read-only one (CP14).
  if (lockedFields(caller.access, a.object).length) throw new ConvexError("Merging needs every field visible and editable for your role; ask an admin");
  // A merge edits the survivor and deletes the others: the caller's role does both and sees every one (CP14).
  if (!may(caller.access, a.object, "edit") || !may(caller.access, a.object, "delete")) throw new ConvexError("Your role cannot merge these records");
  const client = callerClient(ctx, caller);
  const rows = await liveRows(client, caller.orgId, a.object, ids);
  // The caller's client chose the rows; a stream starts from the whole row (lib/recordPromotion.ts).
  const parties = await Promise.all(rows.map((r) => partyOf(clientFor(ctx), caller.orgId, a.object, r)));
  // Check visibility before a company merge. Memberships follow the company without changing their original links.
  const people = a.object === "account"
    ? await Promise.all(a.loserIds.map((id) => client.listContacts(caller.orgId, { filter: { accountId: id }, limit: PEOPLE_PER_COMPANY }))) : [];
  for (const [i, page] of people.entries()) {
    const full = await clientFor(ctx).listContacts(caller.orgId, { filter: { accountId: a.loserIds[i] }, limit: 1 });
    if (full.total > page.total) throw new ConvexError("This company has people you can't see. Ask an admin to merge it.");
  }
  if (people.some((page) => page.nextCursor || page.rows.length >= PEOPLE_PER_COMPANY || page.total > page.rows.length)) throw new ConvexError("Too many people to merge safely; reduce the losing company's people first");
  const seeds = a.object === "account" ? []
    : rows.flatMap((r) => (r.accountId ? [{ contactId: r.id, accountId: r.viaAccountId ?? r.accountId }] : []));
  const lookups = await linkedActivities(client, caller.orgId, { field: a.object === "account" ? "accountId" : "contactId", id: a.loserIds });
  if (lookups.truncated) throw new ConvexError("Too many activities to merge safely; reduce the losing records’ activities first");
  const mergeId = crypto.randomUUID();
  await write({
    orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, object: a.object, mergeId,
    survivor: parties[0], losers: parties.slice(1), picks: a.picks, seeds: seeds.filter((s) => s.accountId), activityIds: lookups.activities.map((x) => x.id),
  });
  if (opts.settle) await settleAfterCommit(ctx, client, caller.orgId);
  return { mergeId, survivorId: a.survivorId };
}

async function undoTarget(ctx: ActionCtx, caller: ActionCaller, mergeId: string): Promise<{ object: Doc<"recordMerges">["object"]; survivorId: string }> {
  if (!mayMerge(caller)) throw new ConvexError("Only admins and managers can undo a merge");
  if (caller.access.preview) throw new ConvexError(`You are viewing as ${caller.access.preview.asName}: changes are off until you exit the preview`);
  // Undo restores the losers: only a merge whose survivor the caller sees (CP14).
  const merge = await ctx.runQuery(internal.recordMerges.survivorOf, { orgId: caller.orgId as Id<"organizations">, mergeId });
  const sees = merge && (merge.object === "deal" ? await ctx.runQuery(internal.dealTwins.seen, { ids: [merge.survivorId] })
    : (await visibleIds(callerClient(ctx, caller), caller.orgId, merge.object, [merge.survivorId])).has(merge.survivorId));
  if (!merge || !sees) throw new ConvexError("Merge not found");
  const refusal = merge.object === "deal" && joinRefusal(caller, caller.access);
  if (refusal) throw new ConvexError(refusal);
  if (merge.undone) throw new ConvexError("This merge was already undone");
  return { object: merge.object, survivorId: merge.survivorId };
}

/** Resolve an undo for approval with the same scoped record-service visibility as execution. */
export const prepareUndo = action({
  args: { mergeId: v.string(), id: v.optional(v.string()) },
  returns: v.object({ object: mergedObject, survivorId: v.string() }),
  handler: async (ctx, { mergeId, id }): Promise<{ object: Doc<"recordMerges">["object"]; survivorId: string }> => {
    const target = await undoTarget(ctx, await requireCaller(ctx), mergeId);
    if (id !== undefined && id.trim() !== target.survivorId && (target.object === "deal" ||
      await ctx.runQuery(internal.objects.resolvePartyTarget, { object: target.object, id: id.trim() }) !== target.survivorId)) throw new ConvexError("Merge not found");
    return target;
  },
});

/** Undo a merge from its history entry: the merged records, their edges and the survivor's values come back. */
export const undo = action({
  args: { mergeId: v.string() },
  handler: async (ctx, a): Promise<{ kept: string[] }> => undoAs(ctx, await requireCaller(ctx), a.mergeId),
});

/**
 * Undo a merge as `caller`: an admin or manager who sees its survivor. It returns at commit; `settle` as mergeAs.
 * `kept` names what stays as it is because it changed since or can't be reached: a field by its api name, anything else as
 * `link:<id>`, `deal:<id>`, `enrollment:<id>` or `step:<id>`.
 */
export async function undoAs(ctx: ActionCtx, caller: ActionCaller, mergeId: string, opts: { settle?: boolean } = {}): Promise<{ kept: string[] }> {
  const merge = await undoTarget(ctx, caller, mergeId);
  const out = await ctx.runMutation(internal.recordMerges.revert, { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users">, mergeId });
  if (merge.object === "deal") await ctx.scheduler.runAfter(0, internal.dealTwins.count, { orgId: caller.orgId as Id<"organizations"> });
  if (opts.settle) await settleAfterCommit(ctx, clientFor(ctx), caller.orgId);
  return { kept: out.kept.filter((field) => !hiddenFields(caller.access, merge.object).includes(field)) };
}

/** A merge as its history entry shows it: who merged what, and whether it was undone. */
export const get = query({
  args: { mergeId: v.string() },
  handler: async (ctx, a) => {
    const user = await getCurrentUser(ctx);
    const merge = user ? await mergeOf(ctx, user.orgId, a.mergeId) : null;
    if (!user || !merge) return null;
    // A merge names its losers: only for a caller whose role sees the survivor without an action (CP14). Unused by the
    // app; a role that sees only some companies or people reads it as missing.
    const access = await accessFor(ctx, user);
    const deal = merge.object === "deal" ? await dealOfStream(ctx, user.orgId, merge.survivorId) : null;
    if (merge.object === "deal" ? !deal || !dealVisible(access, deal) : !sightJudge(ctx, [access]).record(merge.object, merge.survivorId)) return null;
    return {
      object: merge.object, survivorId: merge.survivorId, losers: merge.losers.map((l) => ({ recordId: l.recordId, title: l.title })),
      mergedAt: merge.mergedAt, automatic: merge.automatic && { rule: merge.automatic.rule }, undoneAt: merge.undoneAt ?? null, mayUndo: merge.object === "deal" ? !joinRefusal(user, access) : mayMerge(user),
    };
  },
});
