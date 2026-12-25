/**
 * What a spreadsheet import did to each record, kept so it can be taken back (docs/import-undo.md).
 *
 * An import writes through the savers everything else uses, so nothing here asks a writer what it changed: while a
 * recorder is registered for a transaction, every object store made in it reports each entry it appends
 * (convexObjectStore), and `save` writes one receipt per record in the same transaction. The undo that reads the
 * receipts is lib/importUndo.ts.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { groupFields, groupOf } from "./canon/personHold";
import type { FieldValue } from "./objects/registry";
import { fold, type Fact, type FoldState } from "./objects/fold";
import { edgeStateOf, type EdgeState, type EdgeStore, type TouchedEdge } from "./objects/associations";
import { foldStream, type ObjectStore, type StoredEntry } from "./objects/write";

/** A field the import asserted: its candidates before, and the ids of its candidates right after. */
export type FieldChange = { field: string; before: readonly Fact[]; after: string[] };
export type EdgeChange = TouchedEdge & { after: EdgeState };
export type Claim = { stream: string; provider: string; externalId: string };
export type ReceiptUndo = {
  /** The stream's version before this run first wrote it; 0 when the run started it. */
  since: number;
  /** The versions this run's transactions added to the stream. */
  own: number[];
  /** The source refs the run wrote under. */
  refs: string[];
  /** The run's rows in the `facts` mirror. */
  facts: Array<{ ref: string; at: number }>;
  fields: FieldChange[];
  edges: EdgeChange[];
  /** What the link writer remembers a row by, so the same file can link again. */
  claims: Claim[];
  /** Columns only the deals row holds. Null: the column was empty. */
  columns?: Array<{ column: string; before: unknown; after: unknown }>;
};

/** Above this the receipt keeps only that it can't be put back; a document holds 1 MiB. */
const RECEIPT_BYTES_MAX = 900_000;
const RANK: Record<string, number> = { deal: 1, contact: 2, account: 3 };
/** The order an undo works in: what refers to a record goes before it. */
export const rankOf = (object: string) => RANK[object] ?? 0;
export const RANKS = [0, 1, 2, 3] as const;

/**
 * The fields that go back together. An email's checked status belongs to the address, on top of the groups a person's
 * value holds.
 */
export function unitOf(object: string, field: string): { key: string; fields: readonly string[] } {
  const key = object === "contact" && field === "emailStatus" ? "email" : groupOf(object, field);
  const fields = groupFields(object, key);
  return { key, fields: object === "contact" && key === "email" ? [...fields, "emailStatus"] : fields };
}

/** Whether the import wrote this entry's values: its own source, or the check it cleared because it changed the address. */
const asserts = (e: StoredEntry) => e.source.ref.startsWith("csv:") || e.source.ref === "canon:email-changed";
const idsOf = (candidates: readonly Fact[] | undefined) => (candidates ?? []).map((c) => c.factId);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

type Log = {
  object: string;
  state: FoldState | null;
  since: number;
  own: number[];
  refs: Set<string>;
  facts: ReceiptUndo["facts"];
  fields: Map<string, readonly Fact[]>;
  columns: Array<{ column: string; before: unknown; after: unknown }>;
  claims: Claim[];
  created: boolean;
  wasArchived: boolean;
  blocked?: string;
};

/** What the writer knows about the record it writes next, which the ledger can't tell. */
export type RowNotes = {
  /** What the register or the deals row showed for a field the ledger may never have held. */
  prior?: Readonly<Record<string, FieldValue | undefined>>;
};

const recorders = new WeakMap<object, ImportRecorder>();
export const importRecorder = (ctx: object): ImportRecorder | null => recorders.get(ctx) ?? null;

export class ImportRecorder {
  private readonly logs = new Map<string, Log>();
  private readonly edges = new Map<string, { from: string; before: EdgeState | null }>();
  /** The stream of a record a link names by its register id. */
  private readonly subjects = new Map<string, string>();
  private notes: RowNotes = {};
  private readonly base: EdgeStore;
  private readonly run: Doc<"csvImportRuns">;
  private readonly startedAt = Date.now();

  /** `base`: a store made before the recorder was registered, so reading through it records nothing. */
  constructor(base: EdgeStore, run: Doc<"csvImportRuns">) {
    this.base = base;
    this.run = run;
  }

  watch(store: ObjectStore): ObjectStore {
    return {
      ...store,
      appendEntry: async (orgId, entry, replay) => {
        if (entry.object === "association") await this.onEdge(entry, replay !== undefined);
        else await this.onEntry(entry, replay !== undefined);
        return store.appendEntry(orgId, entry, replay);
      },
    };
  }

  /** Called before each row is written. */
  begin(notes: RowNotes = {}) {
    this.notes = notes;
  }

  /** What the writer decided about the record it just wrote. */
  async mark(streamId: string, object: string, m: { created?: boolean; wasArchived?: boolean; blocked?: string; columns?: Log["columns"] } = {}) {
    const log = await this.logOf(streamId, object);
    log.created ||= m.created === true;
    log.wasArchived ||= m.wasArchived === true;
    if (m.blocked) log.blocked = m.blocked;
    if (m.columns) log.columns.push(...m.columns);
  }

  /** `recordId` names `streamId` in links. */
  subject(recordId: string, streamId: string) {
    this.subjects.set(recordId, streamId);
  }

  async claim(streamId: string, object: string, claim: Claim) {
    (await this.logOf(streamId, object)).claims.push(claim);
  }

  private async logOf(streamId: string, object: string, state?: FoldState | null): Promise<Log> {
    let log = this.logs.get(streamId);
    if (!log) {
      const now = state !== undefined ? state : await this.base.getHotRow(streamId) ?? await foldStream(this.base, streamId);
      log = { object, state: now, since: now?.version ?? 0, own: [], refs: new Set(), facts: [], fields: new Map(), columns: [], claims: [], created: false, wasArchived: false };
      this.logs.set(streamId, log);
    }
    return log;
  }

  private async onEntry(e: StoredEntry, history: boolean) {
    const log = await this.logOf(e.streamId, e.object, e.version === 1 ? null : undefined);
    log.own.push(e.version);
    if (!history && e.body.kind === "assert" && asserts(e)) {
      if (e.source.ref.startsWith("csv:")) log.refs.add(e.source.ref);
      for (const { fieldId } of e.body.assertions) {
        if (e.source.ref.startsWith("csv:")) log.facts.push({ ref: `${e.source.ref}:${fieldId}`, at: e.observedAt });
        for (const field of unitOf(e.object, fieldId).fields) {
          if (!log.fields.has(field)) log.fields.set(field, this.before(e, log.state, field));
        }
      }
    }
    log.state = fold(log.state, e);
  }

  /** A field's candidates before the import. One only the register or the deals row held becomes a candidate that any later value beats. */
  private before(e: StoredEntry, state: FoldState | null, field: string): readonly Fact[] {
    const candidates = state?.fields[field]?.candidates ?? [];
    const value = this.notes.prior?.[field];
    if (candidates.length || value === undefined || value === null || value === "") return candidates;
    const ref = `record:${e.object}:${e.streamId}`;
    return [{ factId: `${e.streamId}@${ref}#${field}`, fieldId: field as Fact["fieldId"], value, sourceKind: "import", sourceRef: ref, observedAt: 0, confidence: 1 }];
  }

  /** A link is the import's when its importer wrote it now. A seeded one says what the record already had. */
  private async onEdge(e: StoredEntry, history: boolean) {
    if (history || this.edges.has(e.streamId) || e.source.ref !== `user:${this.run.userId}` || e.observedAt < this.startedAt) return;
    const before = e.version === 1 ? null : await edgeStateOf(this.base, this.run.orgId, e.streamId);
    const opening = e.body.kind === "assert" ? e.body.assertions.find((a) => a.fieldId === "fromId")?.value : undefined;
    const from = typeof opening === "string" ? opening : (await this.base.getHotRow(e.streamId))?.fields.fromId?.candidates[0]?.value;
    if (typeof from === "string") this.edges.set(e.streamId, { from, before });
  }

  /** Write the transaction's receipts, joined with what the run already did to the same records. */
  async save(ctx: MutationCtx) {
    const links = new Map<string, EdgeChange[]>();
    for (const [streamId, { from, before }] of this.edges) {
      const now = await edgeStateOf(this.base, this.run.orgId, streamId);
      if (!now) continue;
      if (before && same(strip(before), strip(now))) continue;
      const after: EdgeState = { ...now };
      delete after.fields;
      const owner = this.subjects.get(from) ?? from;
      if (!this.logs.has(owner)) await this.logOf(owner, await this.objectOf(owner));
      links.set(owner, [...links.get(owner) ?? [], { streamId, before, after }]);
    }
    const run = await ctx.db.get(this.run._id);
    if (!run) return;
    const created = { ...run.created };
    const changed = { ...run.changed };
    for (const [streamId, log] of this.logs) {
      const next: ReceiptUndo = {
        since: log.since, own: log.own, refs: [...log.refs], facts: log.facts, claims: log.claims, edges: links.get(streamId) ?? [],
        fields: [...log.fields].map(([field, before]) => ({ field, before, after: idsOf(log.state?.fields[field]?.candidates) })),
        ...(log.columns.length ? { columns: log.columns } : {}),
      };
      const touched = log.created || log.wasArchived || log.blocked !== undefined || next.edges.length > 0 || log.columns.length > 0
        || next.fields.some((f) => !same(idsOf(f.before), f.after));
      const stream = streamId as Id<"canonEntities">;
      const existing = await ctx.db.query("csvImportReceipts").withIndex("by_runId_and_streamId", (q) => q.eq("runId", run._id).eq("streamId", stream)).unique();
      if (!touched && !(existing && (log.own.length || log.claims.length))) continue;
      const undo = JSON.stringify(existing ? joined(JSON.parse(existing.undo) as ReceiptUndo, next) : next);
      const tooLong = undo.length > RECEIPT_BYTES_MAX;
      const blocked = log.blocked ?? existing?.blocked ?? (tooLong ? "Its history is too long to put back" : undefined);
      const doc = {
        undo: tooLong ? JSON.stringify({ since: next.since, own: [], refs: [], facts: [], fields: [], edges: [], claims: [] } satisfies ReceiptUndo) : undo,
        ...(blocked ? { blocked } : {}),
      };
      if (existing) {
        await ctx.db.patch(existing._id, doc);
        continue;
      }
      await ctx.db.insert("csvImportReceipts", {
        orgId: run.orgId, runId: run._id, streamId: stream, object: log.object, rank: rankOf(log.object), name: await nameOf(ctx, run.orgId, stream),
        created: log.created, ...(log.wasArchived ? { wasArchived: true } : {}), ...doc, state: "active",
      });
      const count = log.created ? created : changed;
      count[log.object] = (count[log.object] ?? 0) + 1;
    }
    await ctx.db.patch(run._id, { created, changed });
  }

  private async objectOf(streamId: string) {
    return (await this.base.getStream(streamId))?.object ?? "record";
  }

  register(ctx: object) {
    recorders.set(ctx, this);
  }

  static release(ctx: object) {
    recorders.delete(ctx);
  }
}

const strip = ({ active, primary, decisions, link }: EdgeState) => ({ active, primary, decisions, link });

/** A name for a receipt: the record's title, else what its stream was opened as. */
async function nameOf(ctx: MutationCtx, orgId: Id<"organizations">, streamId: Id<"canonEntities">) {
  const row = await ctx.db.query("recordRows").withIndex("by_orgId_streamId", (q) => q.eq("orgId", orgId).eq("streamId", streamId)).unique();
  return (row?.title || (await ctx.db.get(streamId))?.label || "Untitled").slice(0, 200);
}

/**
 * Two transactions of one run on one record. The first `before` stands while nothing came between them; a value or a
 * link someone else set in between is what the second write replaced, so that is what goes back.
 */
export function joined(was: ReceiptUndo, next: ReceiptUndo): ReceiptUndo {
  const fields = new Map(was.fields.map((f) => [f.field, f]));
  for (const f of next.fields) {
    const prior = fields.get(f.field);
    fields.set(f.field, prior && same(prior.after, idsOf(f.before)) ? { ...f, before: prior.before } : f);
  }
  const edges = new Map(was.edges.map((e) => [e.streamId, e]));
  for (const e of next.edges) {
    const prior = edges.get(e.streamId);
    edges.set(e.streamId, prior && e.before && same(strip(prior.after), strip(e.before)) ? { ...e, before: prior.before } : e);
  }
  const columns = new Map((was.columns ?? []).map((c) => [c.column, c]));
  for (const c of next.columns ?? []) {
    const prior = columns.get(c.column);
    columns.set(c.column, prior && same(prior.after, c.before) ? { ...c, before: prior.before } : c);
  }
  return {
    since: was.since, own: [...was.own, ...next.own], refs: [...new Set([...was.refs, ...next.refs])], facts: [...was.facts, ...next.facts],
    fields: [...fields.values()], edges: [...edges.values()], claims: [...was.claims, ...next.claims], ...(columns.size ? { columns: [...columns.values()] } : {}),
  };
}

