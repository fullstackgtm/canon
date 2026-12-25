/**
 * Taking a spreadsheet import back, one record at a time (docs/import-undo.md). `judge` says whether a record the
 * import created may go, `fieldsBack` which values of a record it changed may, and `undoGroup` does it. The import
 * uses the same pieces to bring a record an undo archived back when a corrected file names it again (`revive`).
 * convex/importUndo.ts runs these over a whole file.
 */
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { edgeStore } from "../associations";
import { dealDef, dealStores, partyStores } from "../canon";
import { loadDef, registerIdOf, registerStreamOf } from "../objects";
import { may, type Access } from "./access";
import { contactWork } from "./contactWork";
import { writeDealLifecycle, projectDealRow, type DealStores } from "./canon/dealLedger";
import { ID } from "./canon/identity";
import type { PartyStores } from "./canon/partyLedger";
import { resolveAttribute } from "./canon/policy";
import { importWriteError } from "./csvImportAccess";
import { ImportRecorder, joined, unitOf, type EdgeChange, type ReceiptUndo } from "./importReceipts";
import { edgeStateOf, edgeUnchanged, restoreEdges, type EdgeStore } from "./objects/associations";
import type { Fact, FieldFold, FoldState, LedgerEntry, RevertedField } from "./objects/fold";
import { claimsUnique, type FieldValue, type ResolvedObjectDef } from "./objects/registry";
import { claimKey, heldElsewhere, materialize, save, uniqueProvider, WRITE_FOLD_CAP, type ObjectStore, type SaveContext } from "./objects/write";

type OrgId = Id<"organizations">;
type StreamId = Id<"canonEntities">;
export type Receipt = Doc<"csvImportReceipts">;

/** An undo's own writes carry this in their source ref; the `:unmerge:` part keeps them out of the CRM outbox. */
const MARK = ":unmerge:import:";
export const undoRef = (userId: string, undoId: string) => `user:${userId}${MARK}${undoId}`;

/** Entries by others an undo reads on one record. A record with more has been worked on. */
const OTHERS_MAX = 50;
/** Links to one record an undo checks. */
const LINKS_MAX = 500;

export const CHANGED = "A person changed it since";
export const REIMPORTED = "Another import changed it since";
const LINKS_CHANGED = "Its links changed since";
const MERGED = "It was merged with another record";
export const HAS_ACTIVITY = "It has activity";
export const HAS_PEOPLE = "It has people";
const HAS_DEALS = "It has deals";
export const NO_RIGHT = "Your role can't change these fields";
const NO_ARCHIVE = "Your role can't archive it";
const NO_CREATE = "Your role can't add or take back these records";
const TAKEN = "Another record uses the earlier value now";
const ERASED = "It was erased";
const TOO_LONG = "Its history is too long to put back";
/** The record service answered, but does not list a record the import created yet. */
export const NOT_LISTED = "The record lists had not caught up with it. Try again in a minute";

/** Something that keeps a record, unless one of the records or links in `on` goes too. `placed`: a person the register alone puts at a company. */
export type Wait = { on: string[]; reason: string; placed?: string };
export type Judged = { reason: string | null; waits: Wait[] };
/** Queries spent, so a batch stops before a transaction's limit. */
export type Meter = { queries: number };

/** The receipts of one record that an undo of `runs` takes together, oldest first. A preview counts the kept ones too: the undo takes them up again. */
export async function groupOfReceipts(ctx: QueryCtx, orgId: OrgId, streamId: StreamId, runs: ReadonlySet<string>, states: ReadonlyArray<Receipt["state"]> = ["active"]) {
  const all = await ctx.db.query("csvImportReceipts").withIndex("by_orgId_and_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).collect();
  const group = all.filter((r) => runs.has(r.runId) && states.includes(r.state)).sort((a, b) => a._creationTime - b._creationTime);
  return { all, group };
}

export const undoOf = (receipts: readonly Receipt[]): ReceiptUndo => receipts.map((r) => JSON.parse(r.undo) as ReceiptUndo).reduce(joined);
/** The empty value an undo leaves in a field that had none is no value: an earlier import's undo must not see a change in it. */
const real = (ids: readonly string[]) => ids.filter((id) => !id.includes("@unmerge:import:"));
const idsOf = (facts: readonly Fact[] | undefined) => real((facts ?? []).map((f) => f.factId));
const equal = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const CRM_NAME: Record<string, string> = { hubspot: "HubSpot", salesforce: "Salesforce" };

/** Who a value or an entry came from, as the reason a record or value is kept; null for Canon's own background work. */
function changedBy(source: { kind: string; ref: string }, person: boolean): string | null {
  if (source.ref.startsWith("csv:")) return REIMPORTED;
  if (CRM_NAME[source.kind]) return `${CRM_NAME[source.kind]} updated it since`;
  if (["call", "email", "linkedin"].includes(source.kind)) return HAS_ACTIVITY;
  return person && !source.ref.includes("automation:") ? CHANGED : null;
}

function workIn(e: LedgerEntry): string | null {
  if (e.source.ref.includes(MARK) || e.body.kind === "confirm") return null;
  if (e.body.kind === "assert" && e.body.status === "proposed") return null;
  if (e.body.kind === "lifecycle" && e.body.op === "absorb") return MERGED;
  return changedBy(e.source, e.actor.kind === "user");
}

/** Whether a record or link another one waits on is still there. */
async function standing(ctx: QueryCtx, orgId: OrgId, id: string, meter: Meter): Promise<boolean> {
  const party = id.startsWith("con_") ? "contact" as const : id.startsWith("acc_") ? "account" as const : null;
  meter.queries += party ? 3 : 2;
  const streamId = party ? await registerStreamOf(ctx, orgId, party, id) : ctx.db.normalizeId("canonEntities", id);
  if (!streamId) return true;
  const edge = party ? null : await ctx.db.query("associations").withIndex("by_streamId", (q) => q.eq("streamId", streamId)).unique();
  if (edge) return edge.active;
  const row = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).unique();
  return !row || row.lifecycle.status === "active";
}

const POINTING: Record<string, ReadonlyArray<readonly [association: string, reason: string]>> = {
  contact: [["deal_contact", "It is on a deal"], ["activity_target", HAS_ACTIVITY]],
  account: [["contact_account", HAS_PEOPLE], ["account_parent", "It has child companies"], ["activity_target", HAS_ACTIVITY]],
};

/**
 * Whether an undo may archive a record its import created. `reason`: it stays whatever else goes. `waits`: it stays
 * while what they name does. `recordId` is the register's id of a company or person; `outside` is what only the record
 * service knows about it.
 */
export async function judge(
  ctx: QueryCtx, edges: EdgeStore,
  a: { orgId: OrgId; streamId: StreamId; object: string; undo: ReceiptUndo; others: readonly Receipt[]; recordId: string | null; outside: readonly Wait[]; meter: Meter },
): Promise<Judged> {
  const { orgId, streamId, object, undo, meter } = a;
  const stay = (reason: string): Judged => ({ reason, waits: [] });
  meter.queries += 4;
  const row = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).unique();
  if (row && (row.lifecycle.status === "deleted" || row.lifecycle.status === "erased")) return { reason: null, waits: [] };
  if (row?.lifecycle.status === "merged") return stay(MERGED);

  // What an undone import of the same record wrote was the import's too.
  const own = new Set([undo, ...a.others.filter((r) => r.state === "undone").map((r) => JSON.parse(r.undo) as ReceiptUndo)].flatMap((u) => u.own));
  const entries = await edges.readEntries(streamId, undo.since, own.size + OTHERS_MAX + 1);
  const others = entries.filter((e) => !own.has(e.version));
  if (others.length > OTHERS_MAX) return stay(CHANGED);
  for (const e of others) {
    const reason = workIn(e);
    if (reason) return stay(reason);
  }

  for (const e of undo.edges) {
    meter.queries += 3;
    const now = await edgeStateOf(edges, orgId, e.streamId);
    if (now && !edgeUnchanged(now, e.after)) return stay(LINKS_CHANGED);
  }

  const waits: Wait[] = [];
  const mine = new Set(undo.edges.map((e) => e.streamId));
  // Links from the record that the import did not make: only someone working on the record adds one.
  const from = object === "account" || object === "contact" ? a.recordId : streamId;
  if (from) {
    for (const association of object === "contact" ? ["contact_account"] : object === "account" ? ["account_parent"] : object === "deal" ? ["deal_contact"] : ["activity_target"]) {
      meter.queries++;
      const rows = await ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", orgId).eq("association", association).eq("fromId", from)).take(LINKS_MAX);
      for (const e of rows) {
        if (!e.active || mine.has(e.streamId)) continue;
        meter.queries++;
        const first = (await edges.readEntries(e.streamId, 0, 1))[0];
        // A link seeded from the register says what Canon already showed, not that someone worked on it.
        if (first?.source.kind !== "import" && first?.source.kind !== "enrichment") return stay(LINKS_CHANGED);
      }
    }
    for (const [association, reason] of POINTING[object] ?? [["activity_target", HAS_ACTIVITY] as const]) {
      meter.queries++;
      const rows = await ctx.db.query("associations").withIndex("by_orgId_association_toId", (q) => q.eq("orgId", orgId).eq("association", association).eq("toId", from)).take(LINKS_MAX + 1);
      if (rows.length > LINKS_MAX) return stay("It has more links than Canon can check");
      waits.push(...rows.filter((e) => e.active).map((e) => ({ on: [e.fromId, e.streamId], reason })));
    }
  }

  if (object === "contact" && a.recordId) {
    const work = contactWork(ctx, orgId, a.recordId);
    meter.queries += work.length + 1;
    const found = await Promise.all(work.map((w) => w.found));
    const at = found.findIndex(Boolean);
    if (at >= 0) return stay(work[at].reason);
  }
  if (object === "account" && a.recordId) {
    meter.queries++;
    const deals = await ctx.db.query("deals").withIndex("by_orgId_companyId", (q) => q.eq("orgId", orgId).eq("companyId", a.recordId!)).take(LINKS_MAX + 1);
    if (deals.length > LINKS_MAX) return stay(HAS_DEALS);
    for (const deal of deals) {
      if (deal.archivedAt !== undefined) continue;
      meter.queries++;
      const entity = await ctx.db.query("canonEntities").withIndex("by_orgId_projectionId", (q) => q.eq("orgId", orgId).eq("projectionId", deal._id)).first();
      if (!entity) return stay(HAS_DEALS);
      waits.push({ on: [entity._id], reason: HAS_DEALS });
    }
  }
  if (object === "deal") {
    const reason = await dealWork(ctx, orgId, streamId, meter);
    if (reason) return stay(reason);
  }

  for (const wait of a.outside) {
    // Once a person has a company link on the ledger, the links say where they are: the register trails them.
    if (wait.placed) {
      meter.queries++;
      if (await ctx.db.query("associations").withIndex("by_orgId_association_fromId_toId", (q) => q.eq("orgId", orgId).eq("association", "contact_account").eq("fromId", wait.placed!)).first()) continue;
    }
    waits.push(wait);
  }
  // A wait on something already gone is over.
  const live: Wait[] = [];
  for (const wait of waits) {
    if ((await Promise.all(wait.on.map((id) => standing(ctx, orgId, id, meter)))).every(Boolean)) live.push(wait);
  }
  return { reason: null, waits: live };
}

async function dealWork(ctx: QueryCtx, orgId: OrgId, streamId: StreamId, meter: Meter): Promise<string | null> {
  const db = ctx.db;
  const dealId = db.normalizeId("deals", (await db.get(streamId))?.projectionId ?? "");
  if (!dealId) return null;
  meter.queries += 7;
  const reads: Array<[string, Promise<unknown>]> = [
    ["It has a deal play", db.query("dealPlays").withIndex("by_orgId_and_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).first()],
    ["It has call recordings", db.query("callRecordings").withIndex("by_dealId", (q) => q.eq("dealId", dealId)).first()],
    ["It has a contract", db.query("revenueContracts").withIndex("by_dealId", (q) => q.eq("dealId", dealId)).first()],
    ["It has commissions", db.query("commissionLineItems").withIndex("by_dealId", (q) => q.eq("dealId", dealId)).first()],
    ["It has a win or loss review", db.query("winLossRecords").withIndex("by_dealId", (q) => q.eq("dealId", dealId)).first()],
    ["It has a partner", db.query("partnerDeals").withIndex("by_dealId", (q) => q.eq("dealId", dealId)).first()],
    ["It has line items", db.query("recordRows").withIndex("by_orgId_object_parentStreamId_lifecycleStatus", (q) => q.eq("orgId", orgId).eq("object", "lineItem").eq("parentStreamId", streamId).eq("lifecycle.status", "active")).first()],
  ];
  const found = await Promise.all(reads.map(([, read]) => read));
  return reads[found.findIndex(Boolean)]?.[0] ?? null;
}

export type KeptUnit = { fields: string[]; reason: string };
export type FieldPlan = { units: Array<{ key: string; fields: Array<{ field: string; before: readonly Fact[] }> }>; kept: KeptUnit[] };

/**
 * Which values of a record an import changed go back. A field goes back only while the import's value is still the last
 * word on it, and fields that mean one thing together go back together. `whatever`: later values go too, on a record
 * nobody worked on.
 */
export function fieldsBack(object: string, state: FoldState, undo: Pick<ReceiptUndo, "fields">, refuse: (field: string) => string | null = () => null, whatever = false): FieldPlan {
  const units = new Map<string, ReceiptUndo["fields"]>();
  for (const f of undo.fields) {
    const { key } = unitOf(object, f.field);
    units.set(key, [...units.get(key) ?? [], f]);
  }
  const plan: FieldPlan = { units: [], kept: [] };
  for (const [key, fields] of units) {
    const now = (field: string) => idsOf(state.fields[field]?.candidates);
    const changed = fields.filter((f) => !equal(idsOf(f.before), whatever ? now(f.field) : real(f.after)));
    if (!changed.length) continue;
    const names = changed.map((f) => f.field);
    const later = whatever ? [] : fields.flatMap((f) => {
      const now = state.fields[f.field]?.candidates ?? [];
      return equal(idsOf(now), real(f.after)) ? [] : [now.find((c) => !f.after.includes(c.factId))];
    });
    const by = later.length ? later.find(Boolean) : undefined;
    const denied = names.map(refuse).find(Boolean);
    if (later.length) plan.kept.push({ fields: names, reason: (by && changedBy({ kind: by.sourceKind, ref: by.sourceRef }, by.sourceKind === "user")) ?? "It changed since" });
    else if (denied) plan.kept.push({ fields: names, reason: denied });
    else plan.units.push({ key, fields: changed.map((f) => ({ field: f.field, before: f.before })) });
  }
  return plan;
}

export type UndoStores = { edges: EdgeStore; party: PartyStores; deal: DealStores };

/** Every store of one transaction shares one object store: ledger positions come from its shard heads. */
export function undoStores(ctx: MutationCtx): UndoStores {
  const edges = edgeStore(ctx);
  return { edges, party: partyStores(ctx, undefined, edges), deal: dealStores(ctx, edges) };
}

const defFor = (ctx: MutationCtx, s: UndoStores, orgId: OrgId, object: string): Promise<ResolvedObjectDef> =>
  object === "account" || object === "contact" ? s.party.defWith(orgId, object, {}) : object === "deal" ? dealDef(ctx, orgId) : loadDef(ctx, orgId, object);

export type By = { orgId: OrgId; userId: Id<"users">; undoId: string; now: number };
type Subject = { streamId: StreamId; object: string };

function saveCtx(by: By, def: ResolvedObjectDef): SaveContext {
  return { orgId: by.orgId, def, source: { kind: "user", ref: undoRef(by.userId, by.undoId) }, actor: { kind: "user", id: by.userId }, now: by.now };
}

/** Put a record's values, links and claims back as they were before the import. Returns what stays, and why. */
async function putBack(
  ctx: MutationCtx, s: UndoStores, by: By, r: Subject, undo: ReceiptUndo,
  opts: { access?: Access; only?: ReadonlySet<string>; archived?: true; whatever?: true } = {},
): Promise<{ kept: KeptUnit[]; links: string[]; done: Pick<ReceiptUndo, "fields" | "edges"> & { columns: string[] } }> {
  const def = await defFor(ctx, s, by.orgId, r.object);
  const current = await materialize(s.edges, r.streamId, WRITE_FOLD_CAP);
  const state = current?.complete ? current.state : null;
  const done: { fields: ReceiptUndo["fields"]; edges: EdgeChange[]; columns: string[] } = { fields: [], edges: [], columns: [] };
  const kept: KeptUnit[] = [];
  const refuse = opts.access && refuser(opts.access, r.object, def);
  if (!state) kept.push({ fields: [], reason: TOO_LONG });
  const fields = opts.only ? undo.fields.filter((f) => opts.only!.has(unitOf(r.object, f.field).key)) : undo.fields;
  const plan = state ? fieldsBack(r.object, state, { fields }, refuse, opts.whatever) : { units: [], kept: [] };
  kept.push(...plan.kept);
  const refs = new Set(undo.refs);
  const foldOf = (field: string, before: readonly Fact[]): RevertedField => {
    const now = state!.fields[field];
    // Not "no fold at all": the register leaves a field the ledger never resolved as the row has it, which is the imported value.
    const empty: Fact = { factId: `${r.streamId}@unmerge:import:${by.undoId}#${field}`, fieldId: field as Fact["fieldId"], value: null, sourceKind: "import", sourceRef: undoRef(by.userId, by.undoId), observedAt: 0, confidence: 1 };
    const fold: FieldFold = { candidates: before.length ? before : [empty], pending: now?.pending ?? [], observed: (now?.observed ?? []).filter((o) => !refs.has(o.sourceRef)) };
    return { fieldId: field as RevertedField["fieldId"], fold };
  };
  let units = plan.units;
  while (units.length) {
    const res = await save(s.edges, saveCtx(by, def), {
      op: "revert", streamId: r.streamId, mergeId: `import:${by.undoId}`, ...(opts.archived ? { archived: true } : {}),
      fields: units.flatMap((u) => u.fields.map((f) => foldOf(f.field, f.before))),
    });
    if (res.status !== "invalid") break;
    // Another record took a unique value this one had. That unit stays; the rest go back.
    const refused = new Set(res.errors.flatMap((e) => unitOf(r.object, def.byApiName.get(e.field)?.fieldId ?? e.field).key));
    const left = units.filter((u) => !refused.has(u.key));
    if (left.length === units.length) throw new Error(`Import undo of ${r.streamId} failed: ${res.errors.map((e) => e.message).join("; ")}`);
    kept.push(...units.filter((u) => refused.has(u.key)).map((u) => ({ fields: u.fields.map((f) => f.field), reason: TAKEN })));
    units = left;
  }
  const back = new Set(units.flatMap((u) => u.fields.map((f) => f.field)));
  // A field the import wrote without changing it leaves nothing to put back.
  const settled = (f: ReceiptUndo["fields"][number]) => back.has(f.field) || equal(idsOf(f.before), real(f.after));
  done.fields = fields.filter(settled);
  await forgetFacts(ctx, s, by, r.streamId, undo, back);

  if (r.object === "deal" && !opts.archived) {
    const dealId = ctx.db.normalizeId("deals", (await ctx.db.get(r.streamId))?.projectionId ?? "");
    if (dealId) {
      if (back.size) await projectDealRow(s.deal, { def, dealId, streamId: r.streamId, stamp: by.now });
      const row = await ctx.db.get(dealId);
      const columns = columnsBack(row, undo, back, refuse);
      done.columns = columns.done;
      kept.push(...columns.kept);
      if (Object.keys(columns.patch).length) await ctx.db.patch(dealId, { ...columns.patch, updatedAt: by.now });
    }
  }

  let links: string[] = [];
  if (!opts.only) {
    const c = saveCtx(by, def);
    const denied = opts.access && undo.edges.length ? linksRefused(opts.access, r.object) : null;
    if (denied) kept.push({ fields: [], reason: denied });
    links = denied ? undo.edges.map((e) => e.streamId) : (await restoreEdges(s.edges, { orgId: by.orgId, source: c.source, actor: c.actor, now: by.now }, undo.edges)).map((k) => k.replace(/^link:/, ""));
    done.edges = undo.edges.filter((e) => !links.includes(e.streamId));
    if (links.length && !denied) kept.push({ fields: [], reason: LINKS_CHANGED });
    await dropClaims(s, by.orgId, undo);
  }
  return { kept, links, done };
}

/** Which of the columns only the deals row holds go back: those that still have what the import left. `back`: the fields that do. */
function columnsBack(row: Doc<"deals"> | null, undo: Pick<ReceiptUndo, "columns" | "fields">, back: ReadonlySet<string>, refuse: (field: string) => string | null = () => null) {
  const out = { patch: {} as { [column: string]: unknown }, done: [] as string[], kept: [] as KeptUnit[] };
  for (const c of row ? undo.columns ?? [] : []) {
    const now = row![c.column as keyof Doc<"deals">];
    // The owner and the closed date follow a field: they go back only with it.
    const with_ = c.column === "primaryRepId" ? "ownerId" : c.column === "closedAt" ? "isClosed" : null;
    if (with_ && undo.fields.some((f) => f.field === with_) && !back.has(with_)) continue;
    const denied = refuse(with_ ?? c.column);
    if (equal(now, c.before)) out.done.push(c.column);
    else if (!equal(now, c.after)) out.kept.push({ fields: [c.column], reason: "It changed since" });
    else if (denied) out.kept.push({ fields: [c.column], reason: denied });
    else {
      out.patch[c.column] = c.before ?? undefined;
      out.done.push(c.column);
    }
  }
  return out;
}

/** Why the member may not put back a record's links. A person's companies follow their company field. */
const linksRefused = (access: Access, object: string) =>
  importWriteError(access, object, "edit", object === "contact" ? ["accountId"] : []) ? "Your role can't change its links" : null;

/** The link writer's memory of a row goes whatever stays, so the same file can link again. */
async function dropClaims(s: UndoStores, orgId: OrgId, undo: ReceiptUndo) {
  for (const c of undo.claims) await s.edges.removeExternalId(orgId, c.stream, c.provider, c.externalId);
}

/** The `facts` mirror forgets the import's values too, so ownership and receipts resolve as before. */
async function forgetFacts(ctx: MutationCtx, s: UndoStores, by: By, streamId: StreamId, undo: ReceiptUndo, back: ReadonlySet<string>) {
  const touched = new Set<string>();
  for (const { ref, at } of undo.facts) {
    const field = [...back].find((f) => ref.endsWith(`:${f}`));
    if (!field) continue;
    const rows = await ctx.db.query("facts").withIndex("by_orgId_sourceRef_observedAt", (q) => q.eq("orgId", by.orgId).eq("sourceRef", ref).eq("observedAt", at)).take(10);
    for (const row of rows) {
      if (row.entityId !== streamId || row.status === "superseded") continue;
      await ctx.db.patch(row._id, { status: "superseded" });
      touched.add(field);
    }
  }
  for (const attribute of touched) {
    const resolution = resolveAttribute(await s.party.facts.factsFor(streamId, attribute));
    await s.party.facts.upsertFieldState({ entityId: streamId, attribute, ...resolution, updatedAt: by.now });
  }
}

/** Archive a record as its page does. Returns the stream's version after. */
async function archive(ctx: MutationCtx, s: UndoStores, by: By, r: Subject, op: "delete" | "restore" = "delete"): Promise<number> {
  const def = await defFor(ctx, s, by.orgId, r.object);
  const dealId = r.object === "deal" ? ctx.db.normalizeId("deals", (await ctx.db.get(r.streamId))?.projectionId ?? "") : null;
  const res = dealId
    ? await writeDealLifecycle(s.deal, { orgId: by.orgId, def, dealId, streamId: r.streamId, op, by: { userId: by.userId }, now: by.now })
    : await save(s.edges, saveCtx(by, def), { op, streamId: r.streamId });
  if (res.status === "invalid" || res.status === "conflict") throw new Error(res.status === "invalid" ? res.errors.map((e) => e.message).join("; ") : "The record changed while it was undone");
  return res.version;
}

export type Outcome = { kind: "archived" | "restored" | "nothing" } | { kind: "kept"; reason: string; detail?: string };

/** Fields the member's role can't edit stay as the import left them. */
const refuser = (access: Access, object: string, def: ResolvedObjectDef) => (field: string) =>
  importWriteError(access, object, "edit", [def.byFieldId.get(field as never)?.apiName ?? field]) ? NO_RIGHT : null;

const statusOf = async (ctx: QueryCtx, orgId: OrgId, streamId: StreamId) =>
  (await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).unique())?.lifecycle.status ?? "active";

/** What an undo would do to one record. `waits`: an archive that happens only if what they name goes too. `gone`: what goes with it. `partly`: kept, but some of what the import changed goes back. */
export type Outlook = { streamId: string; object: string; kind: "archive" | "restore" | "keep" | "nothing"; reason?: string; waits: Wait[]; gone: string[]; partly?: boolean };

const goneWith = (a: { streamId: StreamId; recordId: string | null }, links: string[]) => [a.streamId as string, ...(a.recordId ? [a.recordId] : []), ...links];

/** The judgement `undoGroup` makes, without its writes. A unique value taken since only shows when the undo writes. */
export async function outlook(
  ctx: QueryCtx, orgId: OrgId, access: Access, a: { streamId: StreamId; runs: ReadonlySet<string>; recordId: string | null; outside: readonly Wait[]; meter: Meter },
): Promise<Outlook> {
  // The stores type their context as a mutation's; nothing below writes through them.
  const s = undoStores(ctx as MutationCtx);
  const { all, group } = await groupOfReceipts(ctx, orgId, a.streamId, a.runs, ["active", "kept"]);
  a.meter.queries++;
  const out = { streamId: a.streamId as string, object: group[0]?.object ?? "", waits: [], gone: [] };
  if (!group.length) return { ...out, kind: "nothing" };
  const undo = undoOf(group);
  const blocked = group.find((g) => g.blocked)?.blocked;
  const created = group.some((g) => g.created);
  const unlinked = undo.edges.filter((e) => !e.before?.active).map((e) => e.streamId);
  const status = await statusOf(ctx, orgId, a.streamId);
  if (created && (status === "deleted" || status === "erased")) return { ...out, kind: "nothing", gone: goneWith(a, unlinked) };
  if (created && !may(access, out.object, "create")) return { ...out, kind: "keep", reason: NO_CREATE };
  if (!created && group[0].wasArchived && !may(access, out.object, "delete")) return { ...out, kind: "keep", reason: NO_ARCHIVE };
  if (created || (group[0].wasArchived && !blocked && status !== "deleted" && status !== "erased")) {
    const judged = await judge(ctx, s.edges, { orgId, streamId: a.streamId, object: out.object, undo, others: all, recordId: a.recordId, outside: a.outside, meter: a.meter });
    if (judged.reason) return { ...out, kind: "keep", reason: judged.reason };
    return { ...out, kind: "archive", waits: judged.waits, gone: goneWith(a, unlinked) };
  }
  if (blocked) return { ...out, kind: "keep", reason: blocked };
  a.meter.queries += 4 + undo.edges.length * 3;
  if (status === "merged" || status === "erased") return { ...out, kind: "keep", reason: status === "merged" ? MERGED : ERASED };
  const current = await materialize(s.edges, a.streamId, WRITE_FOLD_CAP);
  if (!current?.complete) return { ...out, kind: "keep", reason: TOO_LONG };
  const refuse = refuser(access, out.object, await defFor(ctx as MutationCtx, s, orgId, out.object));
  const plan = fieldsBack(out.object, current.state, undo, refuse);
  const back = new Set(plan.units.flatMap((u) => u.fields.map((f) => f.field)));
  const dealId = out.object === "deal" && undo.columns?.length ? ctx.db.normalizeId("deals", (await ctx.db.get(a.streamId))?.projectionId ?? "") : null;
  const columns = columnsBack(dealId && status !== "deleted" ? await ctx.db.get(dealId) : null, undo, back, refuse);
  const linksDenied = undo.edges.length ? linksRefused(access, out.object) : null;
  const moved = new Set<string>(linksDenied ? undo.edges.map((e) => e.streamId) : []);
  for (const e of linksDenied ? [] : undo.edges) {
    const now = await edgeStateOf(s.edges, orgId, e.streamId);
    if (now && !edgeUnchanged(now, e.after)) moved.add(e.streamId);
  }
  // What can go back does, on a record that is kept for the rest too.
  const gone = unlinked.filter((id) => !moved.has(id));
  const reason = plan.kept[0]?.reason ?? columns.kept[0]?.reason ?? linksDenied ?? (moved.size ? LINKS_CHANGED : null);
  if (reason) return { ...out, kind: "keep", reason, gone, partly: plan.units.length > 0 || undo.edges.some((e) => !moved.has(e.streamId)) || Object.keys(columns.patch).length > 0 };
  return { ...out, kind: "restore", gone };
}

/** Keep a record whose undo failed on its own, so one bad record never holds up the rest. */
export async function keepFailed(ctx: MutationCtx, orgId: OrgId, undoId: Id<"csvImportUndos">, streamId: StreamId, runs: ReadonlySet<string>): Promise<Outcome> {
  const reason = "Canon couldn't undo it";
  for (const receipt of (await groupOfReceipts(ctx, orgId, streamId, runs)).group) await ctx.db.patch(receipt._id, { state: "kept", undoId, reason, detail: undefined });
  return { kind: "kept", reason };
}

const listed = (labels: string[]) => labels.length > 6 ? `${labels.slice(0, 6).join(", ")} and ${labels.length - 6} more` : labels.join(", ");
const label = (def: ResolvedObjectDef, field: string) => (def.byFieldId.get(field as never) ?? def.byApiName.get(field))?.label ?? field;

/** Undo what one import, or several of the same file, did to one record. Writes each receipt's outcome with it. */
export async function undoGroup(
  ctx: MutationCtx, s: UndoStores, by: By, access: Access,
  a: { undoId: Id<"csvImportUndos">; streamId: StreamId; runs: ReadonlySet<string>; recordId: string | null; outside: readonly Wait[]; meter: Meter },
): Promise<Outcome> {
  const { all, group } = await groupOfReceipts(ctx, by.orgId, a.streamId, a.runs);
  if (!group.length) return { kind: "nothing" };
  const r: Subject = { streamId: a.streamId, object: group[0].object };
  const undo = undoOf(group);
  const settle = async (state: "undone" | "kept", extra: Partial<Receipt> = {}, done?: Awaited<ReturnType<typeof putBack>>["done"]) => {
    for (const receipt of group) {
      const u = JSON.parse(receipt.undo) as ReceiptUndo;
      const left: ReceiptUndo = done ? {
        ...u, claims: [],
        fields: u.fields.filter((f) => !done.fields.some((d) => d.field === f.field)),
        edges: u.edges.filter((e) => !done.edges.some((d) => d.streamId === e.streamId)),
        ...(u.columns ? { columns: u.columns.filter((c) => !done.columns.includes(c.column)) } : {}),
      } : state === "undone" ? { ...u, claims: [] } : u;
      await ctx.db.patch(receipt._id, { undo: JSON.stringify(left), state, undoId: a.undoId, reason: undefined, detail: undefined, ...extra });
    }
  };
  const keep = async (reason: string, detail?: string, done?: Awaited<ReturnType<typeof putBack>>["done"]): Promise<Outcome> => {
    await settle("kept", { reason, ...(detail ? { detail } : {}) }, done);
    return { kind: "kept", reason, ...(detail ? { detail } : {}) };
  };
  const blocked = group.find((g) => g.blocked)?.blocked;
  const created = group.some((g) => g.created);
  const wasArchived = !created && group[0].wasArchived === true;
  if (a.recordId && (r.object === "account" || r.object === "contact")) {
    // The ledger learns the register's id, so what waits on this record can find it.
    const provider = r.object === "account" ? ID.recordAccount : ID.recordContact;
    if ((await s.edges.findByExternalId(by.orgId, provider, a.recordId)) === null) await s.edges.addExternalId(by.orgId, r.streamId, provider, a.recordId);
  }

  const status = await statusOf(ctx, by.orgId, r.streamId);
  // Someone archived it since. It stays theirs: no `archivedVersion`, so a later import asks before it restores it.
  if (created && (status === "deleted" || status === "erased")) {
    await settle("undone", {}, { fields: [], edges: [], columns: [] });
    return { kind: "nothing" };
  }
  if (created && !may(access, r.object, "create")) return keep(NO_CREATE);
  if (wasArchived && !may(access, r.object, "delete")) return keep(NO_ARCHIVE);
  if (created || (wasArchived && status !== "deleted" && status !== "erased")) {
    const judged = await judge(ctx, s.edges, { orgId: by.orgId, ...r, undo, others: all, recordId: a.recordId, outside: a.outside, meter: a.meter });
    const reason = judged.reason ?? judged.waits[0]?.reason;
    if (reason) return keep(reason);
    if (created) {
      const version = await archive(ctx, s, by, r);
      await dropClaims(s, by.orgId, undo);
      await settle("undone", { archivedVersion: version });
      return { kind: "archived" };
    }
    if (!blocked) {
      const { kept, done } = await putBack(ctx, s, by, r, undo, { access });
      await archive(ctx, s, by, r);
      await settle("undone", kept.length ? { detail: kept[0].reason } : {}, done);
      return { kind: "archived" };
    }
  }
  if (blocked) return keep(blocked);

  meterFor(a.meter, undo);
  if (status === "merged") return keep(MERGED);
  if (status === "erased") return keep(ERASED);
  const def = await defFor(ctx, s, by.orgId, r.object);
  const { kept, done } = await putBack(ctx, s, by, r, undo, { access, ...(status === "deleted" ? { archived: true } : {}) });
  if (kept.length) return keep(kept[0].reason, listed(kept.flatMap((k) => k.fields.map((f) => label(def, f)))) || undefined, done);
  await settle("undone", {}, done);
  return { kind: "restored" };
}

const meterFor = (meter: Meter, undo: ReceiptUndo) => void (meter.queries += 20 + undo.fields.length * 6 + undo.edges.length * 12);

// ───────────────────────────── Importing again ─────────────────────────────

/** The receipts of a record that an undo archived and nobody has touched since; null for any other record. */
export async function undoneReceipts(ctx: QueryCtx, orgId: OrgId, streamId: StreamId): Promise<Receipt[] | null> {
  const receipts = await ctx.db.query("csvImportReceipts").withIndex("by_orgId_and_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).collect();
  const undone = receipts.filter((r) => r.state === "undone");
  const last = undone.reduce((n, r) => Math.max(n, r.archivedVersion ?? 0), 0);
  if (!last || !undone.some((r) => r.created)) return null;
  const row = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).unique();
  return row?.lifecycle.status === "deleted" && row.version === last ? undone : null;
}

/**
 * Empty a record an undo archived and bring it back, so an import that names it again writes it as new. `only`
 * releases one field group's values and leaves it archived: another record is about to use one.
 */
export async function revive(ctx: MutationCtx, s: UndoStores, orgId: OrgId, userId: Id<"users">, r: Subject, receipts: readonly Receipt[], only?: string): Promise<void> {
  const by: By = { orgId, userId, undoId: receipts[receipts.length - 1].undoId ?? "again", now: Date.now() };
  const undo = undoOf([...receipts].sort((a, b) => a._creationTime - b._creationTime));
  const { done } = await putBack(ctx, s, by, r, undo, { archived: true, whatever: true, ...(only ? { only: new Set([only]) } : {}) });
  if (!only) await archive(ctx, s, by, r, "restore");
  const version = (await s.edges.getHotRow(r.streamId))?.version;
  for (const receipt of receipts) {
    const u = JSON.parse(receipt.undo) as ReceiptUndo;
    const left: ReceiptUndo = { ...u, fields: u.fields.filter((f) => !done.fields.some((d) => d.field === f.field)), edges: u.edges.filter((e) => !done.edges.some((d) => d.streamId === e.streamId)) };
    await ctx.db.patch(receipt._id, { undo: JSON.stringify(left), ...(receipt.archivedVersion !== undefined && version !== undefined ? { archivedVersion: version } : {}) });
  }
}

const ROW_LOST = "csvRowLost";

/**
 * Bringing a record back, or taking a value off one, is only for a row that is then saved. Thrown when it can't be, so
 * the transaction leaves nothing of it; `withoutLost` tries the other rows again.
 */
export const rowLost = (row: number, message: string) => new ConvexError({ code: ROW_LOST, row, message });

/** Submit a batch, again without each row that `rowLost` names, which counts as failed. */
export async function withoutLost<R extends { row: number }, T extends { failed: Array<{ row: number; message: string }> }>(rows: readonly R[], submit: (rows: R[]) => Promise<T>): Promise<T> {
  const lost: T["failed"] = [];
  for (let left = [...rows]; ; left = left.filter((r) => !lost.some((l) => l.row === r.row))) {
    try {
      const out = await submit(left);
      return { ...out, failed: [...lost, ...out.failed] };
    } catch (error) {
      const data = error instanceof ConvexError ? error.data as { code?: string; row?: number; message?: string } : null;
      if (data?.code !== ROW_LOST || !left.some((r) => r.row === data.row)) throw error;
      lost.push({ row: data.row!, message: data.message! });
    }
  }
}

/** A unique value (a product's SKU, a custom order number) that an undone record still holds is free for an import's row. Says which it freed. */
export async function releaseUnique(
  ctx: MutationCtx, reads: ObjectStore, a: { orgId: OrgId; userId: Id<"users">; def: ResolvedObjectDef; object: string; values: Readonly<Record<string, unknown>>; own: string | null; stores: () => UndoStores },
): Promise<Freed[]> {
  const freed: Freed[] = [];
  for (const [name, value] of Object.entries(a.values)) {
    const field = a.def.byApiName.get(name);
    if (!field || !claimsUnique(field) || value === null || value === undefined) continue;
    const holder = await heldElsewhere(reads, a, field.fieldId, value as FieldValue, a.own);
    const held = holder ? await matched(ctx, a.orgId, holder) : null;
    if (held?.kind !== "free") continue;
    await revive(ctx, a.stores(), a.orgId, a.userId, { streamId: held.streamId, object: a.object }, held.receipts, unitOf(a.object, field.fieldId).key);
    freed.push({ provider: uniqueProvider(a.def, field.fieldId), externalId: claimKey(a.def, field.fieldId, value as FieldValue) });
  }
  return freed;
}

/** A value taken off an undone record, as the claim that says who holds it. */
export type Freed = { provider: string; externalId: string };
export const NOT_TAKEN = "An archived record has a value of this row, and the row could not take it over. Nothing was changed.";

/** Whether the row's record holds every value freed for it. A write's own answer can't tell: it may be put off, or a source that outranks the file may win. */
export async function tookAll(reads: Pick<ObjectStore, "findByExternalId">, orgId: OrgId, freed: readonly Freed[], streamId: string): Promise<boolean> {
  for (const f of freed) if (await reads.findByExternalId(orgId, f.provider, f.externalId) !== streamId) return false;
  return true;
}

/** Whether an undo removed this link and nobody has decided it since, so an import may make it again. */
export async function undoRemoved(edges: EdgeStore, streamId: string): Promise<boolean> {
  const state = await edges.getHotRow(streamId);
  if (!state || state.lifecycle.status !== "deleted") return false;
  const last = (await edges.readEntries(streamId, state.version - 1, 1))[0];
  return !!last?.source.ref.includes(MARK);
}

/** The register's id of a company's or person's stream, when the ledger knows it. */
export async function knownRecordId(ctx: QueryCtx, streamId: StreamId, object: string): Promise<string | null> {
  if (object !== "account" && object !== "contact") return null;
  const entity = await ctx.db.get(streamId);
  const id = entity && await registerIdOf(ctx, entity, object);
  return id && /^(acc|con)_/.test(id) ? id : null;
}

// ───────────────────────────── The import's side ─────────────────────────────

/** An import and an undo in one workspace take turns: each reads what the other writes. */
export const undoRunning = async (ctx: QueryCtx, orgId: OrgId) =>
  await ctx.db.query("csvImportUndos").withIndex("by_orgId_and_state", (q) => q.eq("orgId", orgId).eq("state", "running")).first();

export const STOPPED = "This import was stopped";

/**
 * Run one of an import's writes with its receipts: what `write` does and what it did are one transaction. Without a
 * run (an import queued before receipts, or another caller of the same writer) nothing is recorded.
 */
export async function recorded<T>(ctx: MutationCtx, runId: Id<"csvImportRuns"> | undefined, write: (rec: ImportRecorder | null) => Promise<T>): Promise<T> {
  if (!runId) return write(null);
  const run = await ctx.db.get(runId);
  const job = run && await ctx.db.get(run.jobId);
  // An import that only looked dead must not write behind its undo.
  if (!run || job?.status !== "processing" || run.undoId) throw new ConvexError(STOPPED);
  const rec = new ImportRecorder(edgeStore(ctx), run);
  rec.register(ctx);
  try {
    const out = await write(rec);
    await rec.save(ctx);
    return out;
  } finally {
    ImportRecorder.release(ctx);
  }
}

/** What an import may make of a record it matched: `live`, `free` (an undo archived it, so the row is new) or archived by someone. */
export async function matched(ctx: QueryCtx, orgId: OrgId, id: string): Promise<{ kind: "live" } | { kind: "free"; streamId: StreamId; receipts: Receipt[] } | { kind: "archived"; streamId: StreamId; name: string }> {
  const streamId = ctx.db.normalizeId("canonEntities", id);
  const row = streamId && await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).unique();
  if (!streamId || row?.lifecycle.status !== "deleted") return { kind: "live" };
  const receipts = await undoneReceipts(ctx, orgId, streamId);
  return receipts ? { kind: "free", streamId, receipts } : { kind: "archived", streamId, name: row.title || "A record" };
}

/** Restore a record a person archived, as its page does. */
export async function restoreFor(s: UndoStores, a: { orgId: OrgId; userId: Id<"users">; object: "account" | "contact"; streamId: StreamId; now: number }) {
  const res = await save(s.edges, {
    orgId: a.orgId, def: await s.party.defWith(a.orgId, a.object, {}), source: { kind: "user", ref: `user:${a.userId}` }, actor: { kind: "user", id: a.userId }, now: a.now,
  }, { op: "restore", streamId: a.streamId });
  if (res.status === "invalid") throw new ConvexError(res.errors.map((e) => e.message).join("; "));
}
