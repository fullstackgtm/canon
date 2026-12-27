/**
 * A save (docs/cp0-object-layer.md, "A save"): coerce, gate, load, CAS, write
 * rule, append one ledger entry with its shard `seq`, fold and project into
 * the hot row, and keep the proposal queue in step. Create, delete and restore
 * take the same path.
 *
 * Written against a small store interface so the same code runs in a Convex
 * mutation (convex/objects.ts) and in unit tests (an in-memory store).
 * Everything runs inside one transaction.
 */
import { validCreationTime } from "../crmCreatedAt.ts";
import { fnv1a32 } from "../../../engine/src/portable/hash.ts";
import type { Decider } from "../canon/decider.ts";
import { AGENT_SOURCES } from "../canon/gate.ts";
import { claimFieldOf, uniqueIdentityProvider, uniqueValueIdentity } from "../canon/identity.ts";
import { crmOf, groupFields, groupOf, heldField, isPersonFact, personHeldFields, settleFieldClaims, winningFact, type FieldClaimStore } from "../canon/personHold.ts";
import {
  factIdOf, fold, foldAll, project, SNAPSHOT_SOURCES, watermarkOf, writeRule,
  type Assertion, type Decision, type EntryActor, type EntryBody, type EntrySource, type FoldState, type LedgerEntry, type MergedRecord, type ProjectedRow, type RevertedField, type WritePlan,
} from "./fold.ts";
import { linkedinKey } from "./duplicates.ts";
import { addressOf, effectiveTime, sameValue, showsNewAddress } from "../canon/policy.ts";
import { claimsUnique, coerce, PRIMARY_LISTS, ruleModeFor, type CoerceError, type FieldDef, type FieldId, type FieldValue, type ResolvedObjectDef } from "./registry.ts";

/**
 * Objects the public object API (convex/objects.ts) serves. Deals, accounts
 * and contacts are on the ledger too, but only through their own writers
 * (convex/canon.ts saveDeal and saveParty), which keep the `facts` mirror.
 */
export const LEDGER_OBJECTS = ["lead", "task", "note", "call", "meeting", "offering", "product", "lineItem"] as const;
export type LedgerObject = (typeof LEDGER_OBJECTS)[number];

export const SHARDS = 16;

/** External ids a converted history's identities are reconciled against: a record's CRM and record-service ids, its claims and its identities. */
export const EXTERNAL_IDS_MAX = 256;

/** Entries a save folds when a record has no hot row. Past it the save refuses rather than guess. */
export const WRITE_FOLD_CAP = 1000;

/** FNV-1a: stable across runtimes, so Convex and the record service agree on a stream's shard. */
export function shardOf(streamId: string): number {
  return fnv1a32(streamId) % SHARDS;
}

export type StoredEntry = LedgerEntry & { object: string; shard: number; seq: number };

export type Proposal = { streamId: string; object: string; fieldId: string; factId: string; observedAt: number };

/** What every read path needs. */
export interface ObjectReader {
  /** The stream's org and object, or null when it does not exist. */
  getStream(streamId: string): Promise<{ orgId: string; object: string } | null>;
  /** The hot row's fold state. A hot row, when present, is always current: it is written with every entry. */
  getHotRow(streamId: string): Promise<FoldState | null>;
  /** Entries with version above `afterVersion`, ascending, at most `limit`. */
  readEntries(streamId: string, afterVersion: number, limit: number): Promise<LedgerEntry[]>;
}

export interface ObjectStore extends ObjectReader {
  /** `association`: an edge stream (associations.ts), created through `save` like any record. */
  createStream(orgId: string, object: LedgerObject | "association", label: string): Promise<string>;
  findByExternalId(orgId: string, provider: string, externalId: string): Promise<string | null>;
  addExternalId(orgId: string, streamId: string, provider: string, externalId: string): Promise<void>;
  removeExternalId(orgId: string, streamId: string, provider: string, externalId: string): Promise<void>;
  /** The first `limit` external ids a stream holds (canonExternalIds by_entityId). */
  externalIdsOf(streamId: string, limit: number): Promise<Array<{ provider: string; externalId: string }>>;
  /** Bump the (org, shard) head and return the new `seq`. */
  nextSeq(orgId: string, shard: number): Promise<number>;
  appendEntry(orgId: string, entry: StoredEntry, replay?: "history"): Promise<void>;
  putHotRow(orgId: string, def: ResolvedObjectDef, state: FoldState, row: ProjectedRow, now: number): Promise<void>;
  addProposal(orgId: string, p: Proposal): Promise<void>;
  removeProposal(orgId: string, factId: string): Promise<void>;
  /** The record a stream was merged into (canonEntities.mergedInto), or null. Absent: the store has no merges. */
  survivorOf?(streamId: string): Promise<string | null>;
  /** A record's name, to say who holds a unique value a save is refused for. Absent: the refusal names no one. */
  labelOf?(streamId: string): Promise<string | null>;
}

export type SaveContext = {
  orgId: string;
  def: ResolvedObjectDef;
  source: EntrySource;
  actor: EntryActor;
  now: number;
  /** Applied to every assertion of the save (agent proposals carry their evidence). */
  evidence?: string;
  /** Field-specific receipts, keyed by API name, so history can hide a field and its evidence together. */
  evidenceByField?: Readonly<Record<string, string>>;
  confidence?: number;
  /**
   * Field ownership (lib/canon/gate.ts). Absent means every source owns every
   * field, which is the default for the objects served here.
   */
  mayWrite?: (fieldApiName: string) => boolean;
  /**
   * False for bulk import of `onDemand` objects: a record an import creates
   * gets no hot row. Any later change writes one, so a stream never grows
   * cold past its first entry and saves never fold a long history.
   */
  alwaysKeepHotRow?: boolean;
  /**
   * The person who ran an agent-class source (a work-email lookup) and accepts
   * its values as they land: its assert is accepted, not proposed.
   */
  personal?: boolean;
  acceptedBy?: Decider;
  /** For a CRM's write: the field groups (by lead field) it always wins, which a person's value never holds against (lib/canon/personHold.ts). */
  crmFollows?: (group: string) => boolean;
  /** Where an update records what a CRM says about the fields a person holds (lib/canon/personHold.ts). Absent: the hold still applies, and nothing is recorded. */
  fieldClaims?: FieldClaimStore;
};

export type SaveCommand =
  | { op: "create"; values: Record<string, unknown>; externalId?: { provider: string; externalId: string }; createdAt?: number; validFrom?: number }
  /**
   * `partial`: a snapshot with fields left out for now; its time must not mark the snapshot as seen.
   * `reassert`: the source's values are appended even where it already said them, dated `validFrom`, so they win
   * as of then (a value its source is the authority for, or one a person chose in a conflict).
   */
  | {
    op: "update"; streamId: string; values: Record<string, unknown>; expectedVersion?: number; validFrom?: number; partial?: true; reassert?: true;
    /** A valid time for some fields (by apiName) in place of `validFrom`: a field dated on another clock than the rest of the patch. */
    validFromOf?: Readonly<Record<string, number>>;
    /** Fields Canon did not always read from this source: the snapshot it has already seen may still say them, once. An older one may not. */
    reread?: readonly string[];
    /** Fields whose blank only takes back what this source record itself said: one it never gave a value for says nothing. */
    ownBlanks?: readonly string[];
    /** A CRM saying back what Canon wrote there: the entry is marked `sent` when it changes no value, so no history or listener shows the edit twice. */
    sent?: true;
  }
  | { op: "delete" | "restore"; streamId: string; expectedVersion?: number }
  /**
   * Accept or reject proposals. A decision names a pending fact, or carries a
   * fact the stream never held as pending (one decided in the `facts` gate
   * during migration); an accepted one still applies. Accepting a unique
   * value another record holds makes the whole save invalid.
   */
  | { op: "decide"; streamId: string; decisions: readonly Decision[]; expectedVersion?: number }
  /**
   * A merge (CP15a, lib/canon/partyMerge.ts): a record is merged into its survivor, or restored from that
   * (`unmerge`); the survivor records the records it took in (`absorb`) and, on undo, its fields as they were before (`revert`).
   * `archived` lets a revert change an archived record too, which stays archived.
   */
  | { op: "merge"; streamId: string; into: string; expectedVersion?: number }
  | { op: "unmerge"; streamId: string; priorClaims?: string[]; expectedVersion?: number }
  | { op: "absorb"; streamId: string; mergeId: string; from: readonly MergedRecord[]; expectedVersion?: number }
  | { op: "revert"; streamId: string; mergeId: string; fields: readonly RevertedField[]; expectedVersion?: number; archived?: true };

export type SaveResult =
  /** `held`: fields a person holds that a CRM's write left as they are (lib/canon/personHold.ts); the rest of the write landed. */
  | { status: "applied" | "proposed"; streamId: string; version: number; shard: number; seq: number; held?: string[] }
  | { status: "unchanged"; streamId: string; version: number; held?: string[] }
  | { status: "conflict"; streamId: string; version: number; expectedVersion: number }
  | { status: "invalid"; errors: CoerceError[] };

export class StreamTooLongError extends Error {
  constructor(streamId: string) {
    super(`stream ${streamId} has no hot row and more than ${WRITE_FOLD_CAP} entries`);
    this.name = "StreamTooLongError";
  }
}

const isAgentSource = (ctx: SaveContext) => (AGENT_SOURCES as readonly string[]).includes(ctx.source.kind);
const invalid = (field: string, message: string): SaveResult => ({ status: "invalid", errors: [{ field, message }] });
/** A unique value another record holds: it may be released later, so a snapshot refused for it is not consumed. */
const taken = (field: string, message: string): SaveResult => ({ status: "invalid", errors: [{ field, message, retryable: true }] });

export async function save(store: ObjectStore, ctx: SaveContext, cmd: SaveCommand): Promise<SaveResult> {
  if (cmd.op === "create") return create(store, ctx, cmd);

  const stream = await store.getStream(cmd.streamId);
  if (!stream || stream.orgId !== ctx.orgId || stream.object !== ctx.def.apiName) return invalid("streamId", `${ctx.def.label} not found`);
  if (cmd.op !== "update" && isAgentSource(ctx)) return invalid("source", "Agent sources may only propose field values");

  let assertions: Assertion[] = [];
  /** The values the update carries, as its source said them: what a CRM's disagreement records. */
  let carried = new Map<string, FieldValue>();
  if (cmd.op === "update") {
    const gated = coerceAndGate(ctx, cmd.values, "update", cmd.validFrom, cmd.validFromOf);
    if (!Array.isArray(gated)) return gated;
    carried = new Map(gated.map((a) => [a.fieldId, a.value]));
    assertions = ctx.personal ? gated : await dropAliases(store, ctx, gated, cmd.streamId);
  }

  const hot = await store.getHotRow(cmd.streamId);
  const state = hot ?? (await foldStream(store, cmd.streamId));
  if (!state) return invalid("streamId", `${ctx.def.label} has no ledger entries`);
  if (cmd.expectedVersion !== undefined && cmd.expectedVersion !== state.version) {
    return { status: "conflict", streamId: cmd.streamId, version: state.version, expectedVersion: cmd.expectedVersion };
  }
  const unchanged: SaveResult = { status: "unchanged", streamId: cmd.streamId, version: state.version };
  const current = cmd.op === "update" ? project(ctx.def, state).values : {};
  if (cmd.op === "update") assertions = primaryLists(ctx, current, assertions, state);
  if (cmd.op === "update" && cmd.ownBlanks) {
    const said = (fieldId: string) => (state.fields[fieldId]?.candidates ?? []).some((c) => c.sourceRef === ctx.source.ref && c.value !== null);
    // One a person holds goes on: the hold keeps it out and records what the source says now.
    const empty = assertions.filter((a) => a.value === null && cmd.ownBlanks!.includes(a.fieldId) && !said(a.fieldId) && !heldFields(holdWrite(ctx), [a.fieldId], foldWinner(state)).length);
    assertions = assertions.filter((a) => !empty.includes(a));
    for (const a of empty) carried.delete(a.fieldId);
  }

  if (cmd.op === "merge" || cmd.op === "unmerge" || cmd.op === "absorb" || cmd.op === "revert") {
    const status = state.lifecycle.status;
    if (cmd.op === "unmerge") {
      if (status === "active") return unchanged;
      if (status !== "merged") return invalid("streamId", `${ctx.def.label} is ${status}`);
      const conflict = await undoConflict(store, ctx, state, state.lifecycle.into, cmd.priorClaims);
      if (conflict) return conflict;
      return append(store, ctx, state, { kind: "lifecycle", op: "restore" }, true, cmd.streamId);
    }
    if (status !== "active" && !(cmd.op === "revert" && cmd.archived && status === "deleted")) return invalid("streamId", `${ctx.def.label} is ${status}`);
    if (cmd.op === "merge") {
      if (cmd.into === cmd.streamId) return invalid("into", "A record cannot be merged into itself");
      return append(store, ctx, state, { kind: "lifecycle", op: "merge", into: cmd.into }, true, cmd.streamId);
    }
    const body: EntryBody = cmd.op === "absorb"
      ? { kind: "lifecycle", op: "absorb", mergeId: cmd.mergeId, from: cmd.from }
      : { kind: "revert", mergeId: cmd.mergeId, fields: cmd.fields };
    return append(store, ctx, state, body, true, cmd.streamId);
  }

  if (cmd.op === "delete" || cmd.op === "restore") {
    const target = cmd.op === "delete" ? "deleted" : "active";
    if (state.lifecycle.status === target) return unchanged;
    if (state.lifecycle.status === "merged" || state.lifecycle.status === "erased") return invalid("streamId", `${ctx.def.label} was ${state.lifecycle.status}`);
    return append(store, ctx, state, { kind: "lifecycle", op: cmd.op }, true, cmd.streamId);
  }

  if (state.lifecycle.status !== "active") return invalid("streamId", `${ctx.def.label} is ${state.lifecycle.status}; restore it first`);
  if (cmd.op === "decide") {
    const open = cmd.decisions.filter((d) => isOpen(state, d));
    if (!open.length) return unchanged;
    // An accepted value is held to the same unique claims as a written one.
    const accepted = open.filter((d) => d.status === "accepted").map((d): Assertion => ({ fieldId: d.fact.fieldId, value: d.fact.value }));
    const taken = await uniqueConflicts(store, ctx, accepted, cmd.streamId);
    if (taken) return taken;
    return append(store, ctx, state, { kind: "decide", decisions: open }, true, cmd.streamId);
  }
  // A snapshot time orders a source's snapshots of a record. A person's or an agent's validFrom dates a patch, not a snapshot.
  const snapshotAt = cmd.op === "update" && SNAPSHOT_SOURCES.includes(ctx.source.kind) ? cmd.validFrom : undefined;
  const watermark = watermarkOf(state, ctx.source);
  // A job change retires just the transferred profile. A new profile can still fill the old job.
  let hold = ctx;
  if (ctx.def.apiName === "contact" && !isPersonFact({ sourceKind: ctx.source.kind, sourceRef: ctx.source.ref })) {
    const profile = state.fields.linkedinUrl?.candidates.find((c) => c.sourceKind === "user" && c.value === null);
    const transferred = profile?.sourceRef.split(":job-transfer:")[1]?.split(":")[0];
    if (transferred) {
      const incoming = assertions.find((a) => a.fieldId === "linkedinUrl")?.value;
      const key = typeof incoming === "string" && linkedinKey(incoming, "contact");
      if (key === transferred) assertions = assertions.filter((a) => a.fieldId !== "linkedinUrl");
      else if (key) hold = { ...ctx, crmFollows: (group) => group === "linkedinUrl" || !!ctx.crmFollows?.(group) };
    }
  }
  // A field an admin set to always follow this CRM takes its value over a person's, dated now (refollow).
  const follow = refollow(hold, state, assertions);
  let partial = cmd.op === "update" && cmd.partial === true;
  if (snapshotAt !== undefined && watermark !== undefined && watermark >= snapshotAt) {
    // The same snapshot again still takes a followed field a person changed since; an older one changes nothing.
    if (watermark !== snapshotAt) return unchanged;
    const again = cmd.op === "update" ? assertions.filter((a) => cmd.reread?.includes(a.fieldId)) : [];
    if (!follow.length && !again.length) return unchanged;
    if (!again.length) return append(store, ctx, state, { kind: "assert", status: writeRule(state, ctx.source, follow).status, assertions: follow, partial: true }, true, cmd.streamId);
    // Followed fields are added back below (withFollowed), so a write that takes one still corrects the reread ones.
    assertions = again.map((a) => ({ ...a, validFrom: correctedAt(state, ctx.source, a.fieldId, snapshotAt) }));
    partial = true;
  }
  // A CRM's value for a field a person holds is left out, reassert or not: appending it, even equal, would hand the field to the CRM.
  const held = heldFields(holdWrite(hold), assertions.map((a) => a.fieldId), foldWinner(state));
  if (held.length) assertions = assertions.filter((a) => !held.includes(a.fieldId));
  const holding = async (r: SaveResult): Promise<SaveResult> => {
    if (r.status !== "applied" && r.status !== "unchanged") return r;
    if (ctx.fieldClaims) {
      // A held field's value is the one before this write: the write left it out.
      await settleFieldClaims(ctx.fieldClaims, {
        orgId: ctx.orgId, recordId: cmd.streamId, object: ctx.def.apiName, source: ctx.source, actor: ctx.actor, values: carried, held, now: ctx.now,
        current: (field) => current[field] ?? null, def: ctx.def,
      });
    }
    return held.length ? { ...r, held } : r;
  };
  const ruled = withFollowed(await reclaim(state, ctx, assertions, { ...writeRule(state, ctx.source, assertions), ...(ctx.acceptedBy ? { status: "accepted" as const } : {}) }), follow);
  const plan = cmd.op === "update" && cmd.reassert ? { ...ruled, append: assertions, confirm: [] } : ruled;
  if (ctx.def.apiName === "contact" && plan.status === "accepted") plan.append = ownVerdict(ctx, state, carried, plan.append);
  const taken = await uniqueConflicts(store, ctx, plan.append, cmd.streamId);
  if (taken) return taken;
  if (!plan.append.length) {
    // A newer snapshot that changed nothing still moves the watermark, so an older one cannot land after it.
    if (snapshotAt === undefined || partial) return holding(unchanged);
    return holding(await append(store, ctx, state, { kind: "confirm", fieldIds: plan.confirm, validFrom: snapshotAt, ...(cmd.op === "update" && cmd.sent ? { sent: true as const } : {}) }, true, cmd.streamId));
  }
  const body = { kind: "assert" as const, status: plan.status, assertions: plan.append, ...(partial ? { partial: true as const } : {}) };
  const echo = cmd.op === "update" && cmd.sent && changesNothing(ctx, state, body, current);
  return holding(await append(store, ctx, state, echo ? { ...body, sent: true } : body, true, cmd.streamId));
}

function changesNothing(ctx: SaveContext, state: FoldState, body: EntryBody, before: Readonly<Record<string, unknown>>): boolean {
  const { values: after } = project(ctx.def, fold(state, draftOf(ctx, state, body, state.streamId)));
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].every((f) => sameValue((before[f] ?? null) as FieldValue, (after[f] ?? null) as FieldValue));
}

/**
 * A contact's write without an emailStatus that is not about the address the contact shows once it lands: the write's
 * own email did not win (a person holds the field, a CRM outranks it, it was an alias), or the write only repeats the
 * status shown for the old address, as a form or an agent sending the whole record back does. A lookup's repeat is a new check.
 */
function ownVerdict(ctx: SaveContext, state: FoldState, carried: ReadonlyMap<string, FieldValue>, append: Assertion[]): Assertion[] {
  const status = append.find((a) => a.fieldId === "emailStatus");
  if (!status || !carried.has("email")) return append;
  const { values: before } = project(ctx.def, state);
  const { values: after } = project(ctx.def, fold(state, draftOf(ctx, state, { kind: "assert", status: "accepted", assertions: append }, state.streamId)));
  const repeats = ctx.source.kind !== "enrichment" && showsNewAddress(before.email, after.email) && sameValue(before.emailStatus ?? null, status.value);
  return repeats || addressOf(after.email) !== addressOf(carried.get("email")) ? append.filter((a) => a !== status) : append;
}

/**
 * A CRM's values for fields an admin set to always follow it (SaveContext `crmFollows`) where a person's value wins now:
 * appended even where the CRM said them before, and dated now, not at the CRM's snapshot time, so they win over an edit
 * made since. Without this, a CRM repeating its value reads as a confirmation and the person's edit stays.
 */
function refollow(ctx: Pick<SaveContext, "def" | "source" | "actor" | "crmFollows">, state: FoldState, assertions: readonly Assertion[]): Assertion[] {
  if (!ctx.crmFollows || !crmOf(ctx.source, ctx.actor)) return [];
  return assertions.filter((a) => {
    if (!heldField(ctx.def.apiName, a.fieldId, ctx.def) || !ctx.crmFollows!(groupOf(ctx.def.apiName, a.fieldId))) return false;
    const winner = winningFact(state.fields[a.fieldId]?.candidates ?? []);
    return winner !== null && isPersonFact(winner) && !sameValue(winner.value, a.value);
  }).map(({ validFrom: _snapshot, ...a }) => a);
}

/** When a reread value holds from: the snapshot, or later where this source record's value was written since (a person took it), which it corrects. */
const correctedAt = (state: FoldState, source: EntrySource, fieldId: string, snapshotAt: number): number =>
  Math.max(snapshotAt, ...(state.fields[fieldId]?.candidates ?? []).filter((c) => c.sourceRef === source.ref).map(effectiveTime));

/** A plan with the followed fields appended, undated, whatever the write rule made of them. */
function withFollowed(plan: WritePlan, follow: readonly Assertion[]): WritePlan {
  if (!follow.length) return plan;
  const ids = new Set(follow.map((a) => a.fieldId));
  return { ...plan, append: [...plan.append.filter((a) => !ids.has(a.fieldId)), ...follow], confirm: plan.confirm.filter((f) => !ids.has(f)) };
}

/** A person putting back a value of a held field they set before, after a CRM took the field (reclaims): appended, not confirmed. */
async function reclaim(state: FoldState, ctx: Pick<SaveContext, "def" | "source" | "actor">, assertions: readonly Assertion[], plan: WritePlan): Promise<WritePlan> {
  const back: Assertion[] = [];
  for (const a of assertions) if (plan.confirm.includes(a.fieldId) && (await reclaims(holdWrite(ctx), a.fieldId, a.value, foldWinner(state)))) back.push(a);
  if (!back.length) return plan;
  return { ...plan, append: [...plan.append, ...back], confirm: plan.confirm.filter((f) => !back.some((a) => a.fieldId === f)) };
}

/**
 * A write as the hold against a CRM reads it (lib/canon/personHold.ts). Both ledgers' writers decide holds with the
 * functions below: `save` on a record's stream, and ingestObservations (lib/canon/ledger.ts) on `facts` for a record
 * whose stream is not converted yet.
 */
export type HoldWrite = {
  object: string;
  /** Names a field by its id, for a custom field whose id is not its `custom.<slug>`. */
  def?: Pick<ResolvedObjectDef, "byFieldId"> | undefined;
  source: { kind: string; ref: string };
  actor: { kind: string };
  /** For a CRM's write: the field groups (by lead field) it always wins. */
  crmFollows?: ((group: string) => boolean) | undefined;
};
/** The fact a field resolves to now, or null. */
export type HoldWinner = { sourceKind: string; sourceRef: string; value: unknown } | null;

const holdWrite = (ctx: Pick<SaveContext, "def" | "source" | "actor" | "crmFollows">): HoldWrite =>
  ({ object: ctx.def.apiName, def: ctx.def, source: ctx.source, actor: ctx.actor, crmFollows: ctx.crmFollows });
const foldWinner = (state: FoldState) => (field: string) => winningFact(state.fields[field]?.candidates ?? []);

/** The fields whose winners heldFields reads for a write of `fields`: their groups' fields, and none for a write that is not a CRM's own. */
export function holdReads(w: HoldWrite, fields: readonly string[]): string[] {
  if (!crmOf(w.source, w.actor)) return [];
  return [...new Set(fields.filter((f) => heldField(w.object, f, w.def)).flatMap((f) => groupFields(w.object, groupOf(w.object, f))))];
}

/** The fields of a CRM's write that a person holds: covered by the rule, with a field of their group resolved now to a person's fact. None for any other write. */
export function heldFields(w: HoldWrite, fields: readonly string[], winner: (field: string) => HoldWinner): string[] {
  return crmOf(w.source, w.actor) ? personHeldFields(w.object, fields, winner, w.def, w.crmFollows) : [];
}

/**
 * Whether a person's value of a held field, which the write rule reads as their own record repeating itself, is
 * written again: a CRM took the field since, and its value would quietly stay. `winner` is read only for a person's write of a held field.
 */
export async function reclaims(w: HoldWrite, field: string, value: unknown, winner: (field: string) => HoldWinner | Promise<HoldWinner>): Promise<boolean> {
  if (!isPersonFact({ sourceKind: w.source.kind, sourceRef: w.source.ref }) || !heldField(w.object, field, w.def)) return false;
  const won = await winner(field);
  return !(won && isPersonFact(won) && sameValue(won.value as FieldValue, value as FieldValue));
}

/** A decision still to apply: its fact is pending, or accepted here and not yet a candidate. */
function isOpen(state: FoldState, d: Decision): boolean {
  const field = state.fields[d.fact.fieldId];
  if (field?.pending.some((p) => p.factId === d.fact.factId)) return true;
  return d.status === "accepted" && !field?.candidates.some((c) => c.factId === d.fact.factId);
}

/**
 * Unique fields (registry `unique`) are claimed as external ids under
 * `unique:<object>.<fieldId>`, so a claim is one indexed lookup and two saves
 * racing for one value conflict in Convex and one retries. A deleted record
 * keeps its claims, so restoring it cannot collide. A list field's values are
 * claimed one by one, and a person's other emails share their primary's claims
 * (identity.ts claimFieldOf): one address belongs to one person.
 */
export const uniqueProvider = (def: ResolvedObjectDef, fieldId: string) => `unique:${def.apiName}.${claimFieldOf(def.apiName, fieldId)}`;
const uniqueKey = (value: FieldValue) => (typeof value === "string" ? value.trim().toLowerCase() : JSON.stringify(value));
/** A unique value's claim key. An email or domain uses its identity's normalization, so spellings of one domain share one claim. */
export const claimKey = (def: ResolvedObjectDef, fieldId: string, value: FieldValue) => uniqueValueIdentity(def.apiName, fieldId, value)?.externalId ?? uniqueKey(value);
/** A unique field's values one by one: a list field's items, else the value itself. */
const itemsOf = (value: FieldValue | undefined): FieldValue[] => (value === null || value === undefined ? [] : Array.isArray(value) ? [...value] : [value]);

/** What a claim check reads: claims and identities, and the holder's name when the store knows it. */
type ClaimReader = Pick<ObjectStore, "findByExternalId" | "survivorOf"> & Partial<Pick<ObjectStore, "labelOf">>;

async function uniqueConflicts(store: ClaimReader, ctx: Pick<SaveContext, "orgId" | "def">, assertions: readonly Assertion[], streamId: string | null): Promise<SaveResult | null> {
  for (const a of assertions) {
    const field = ctx.def.byFieldId.get(a.fieldId);
    if (!field || !claimsUnique(field)) continue;
    for (const item of itemsOf(a.value)) {
      const holder = await heldElsewhere(store, ctx, a.fieldId, item, streamId);
      if (holder) return takenValue(store, ctx.def, a.fieldId, item, holder);
    }
  }
  return null;
}

/**
 * The record other than `streamId` that holds a unique value, or null: its
 * claim, or, for a value that is an identity (a contact's email, an account's
 * domain), its identity mapping. A record with Canon identity and no stream
 * holds no claim yet, but its email or domain still names it; taking the value
 * would make two people one. The same record reached from its CRM row and its
 * TAM twin is one entity, so it never conflicts with itself.
 */
export async function heldElsewhere(store: ClaimReader, ctx: Pick<SaveContext, "orgId" | "def">, fieldId: Assertion["fieldId"], value: FieldValue, streamId: string | null): Promise<string | null> {
  const claim = await store.findByExternalId(ctx.orgId, uniqueProvider(ctx.def, fieldId), claimKey(ctx.def, fieldId, value));
  if (claim !== null && claim !== streamId && !(streamId && await mergedInto(store, claim, streamId))) return claim;
  const identity = uniqueValueIdentity(ctx.def.apiName, fieldId, value);
  const named = identity && (await store.findByExternalId(ctx.orgId, identity.provider, identity.externalId));
  return named && named !== streamId && !(streamId && await mergedInto(store, named, streamId)) ? named : null;
}

/** Whether `from` was merged into `to`, directly or through records merged in turn (canonEntities.mergedInto). */
export async function mergedInto(store: Pick<ObjectStore, "survivorOf">, from: string, to: string): Promise<boolean> {
  if (!store.survivorOf) return false;
  let current = from;
  const seen = new Set<string>();
  while (!seen.has(current)) {
    seen.add(current);
    const next = await store.survivorOf(current);
    if (next === null) return false;
    if (next === to) return true;
    current = next;
  }
  return false;
}

/**
 * Leave out unique values (a domain, an email) that a record merged into this one holds. Such a value is an
 * alias of this record (CP15a): a CSV row or CRM sync that names it is routed here by its identity, and the
 * rest of what it says lands; the record keeps its own domain or email, and the alias stays claimed by the
 * merged record, so nothing else can take it. A list keeps its other items.
 */
async function dropAliases(store: Pick<ObjectStore, "findByExternalId" | "survivorOf">, ctx: Pick<SaveContext, "orgId" | "def">, assertions: Assertion[], streamId: string): Promise<Assertion[]> {
  if (!store.survivorOf) return assertions;
  const isAlias = async (fieldId: Assertion["fieldId"], item: FieldValue) => {
    const holder = await store.findByExternalId(ctx.orgId, uniqueProvider(ctx.def, fieldId), claimKey(ctx.def, fieldId, item));
    return holder !== null && holder !== streamId && (await mergedInto(store, holder, streamId));
  };
  const out: Assertion[] = [];
  for (const a of assertions) {
    const field = ctx.def.byFieldId.get(a.fieldId);
    if (a.value === null || !field || !claimsUnique(field)) {
      out.push(a);
      continue;
    }
    if (!Array.isArray(a.value)) {
      if (!(await isAlias(a.fieldId, a.value))) out.push(a);
      continue;
    }
    const kept: string[] = [];
    for (const item of a.value as readonly string[]) if (!(await isAlias(a.fieldId, item))) kept.push(item);
    if (kept.length) out.push(kept.length === a.value.length ? a : { ...a, value: kept });
  }
  return ctx.def.apiName === "contact" && assertions.some(a => a.fieldId === "email") && !out.some(a => a.fieldId === "email")
    ? out.filter(a => a.fieldId !== "emailStatus") : out;
}

const takenValue = async (store: Partial<Pick<ObjectStore, "labelOf">>, def: ResolvedObjectDef, fieldId: Assertion["fieldId"], value: FieldValue, holder: string): Promise<SaveResult> => {
  const field = def.byFieldId.get(fieldId)!;
  // A person's other email reads as an email, as the claim it shares with their primary.
  const label = def.byFieldId.get(claimFieldOf(def.apiName, fieldId) as Assertion["fieldId"])?.label ?? field.label;
  const name = store.labelOf ? await store.labelOf(holder) : null;
  return taken(field.apiName, `${label} ${JSON.stringify(value)} is already used by another ${def.label.toLowerCase()}${name ? `: ${name}` : ""}`);
};

/**
 * Keep a primary and its other values (registry PRIMARY_LISTS) one list. A
 * write that names one of the record's other values as its primary, saying
 * nothing of the others, makes it primary and moves the old primary into the
 * others; from an import (a CSV row matched by that value) it is a match, not a
 * change, so the primary stays. The others never repeat the primary. A
 * primary the source already said (a CRM snapshot repeating its own value)
 * appends nothing (fold.ts writeRule), so it moves nothing either: the two
 * fields always change together, from one source, in one entry.
 */
function primaryLists(ctx: Pick<SaveContext, "def" | "source" | "mayWrite">, current: Readonly<Record<string, FieldValue>> | null, assertions: Assertion[], state?: FoldState): Assertion[] {
  const pairs = PRIMARY_LISTS[ctx.def.apiName];
  if (!pairs) return assertions;
  const same = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
  let out = assertions;
  for (const pair of pairs) {
    const p: FieldDef | undefined = ctx.def.byApiName.get(pair.primary);
    const o: FieldDef | undefined = ctx.def.byApiName.get(pair.others);
    if (!p || !o) continue;
    const pa = out.find((a) => a.fieldId === p.fieldId);
    const oa = out.find((a) => a.fieldId === o.fieldId);
    const curP = current?.[p.fieldId] ?? null;
    const curO = current?.[o.fieldId];
    const appends = (a: Assertion) => !state || writeRule(state, ctx.source, [a]).append.length > 0;
    if (pa && !oa && Array.isArray(curO) && curO.some((x) => same(x, pa.value)) && !same(pa.value, curP) && appends(pa)) {
      // A source that may not write the others (field ownership) cannot move the list either: its write is a match.
      if (ctx.source.kind === "import" || (ctx.mayWrite && !ctx.mayWrite(o.apiName))) {
        out = out.filter((a) => a !== pa);
        continue;
      }
      // The old primary joins the list in the list's own form (emails lowercased, registry.ts parseMultiValue).
      const moved = typeof curP === "string" && curP.trim() ? [o.type === "emails" ? curP.trim().toLowerCase() : curP.trim()] : [];
      const rest = [...moved, ...(curO as readonly string[]).filter((x) => !same(x, pa.value))];
      out = [...out, { ...pa, fieldId: o.fieldId, value: rest.length ? rest : null }];
      continue;
    }
    if (oa && Array.isArray(oa.value)) {
      const primary = pa ? pa.value : curP;
      const kept = (oa.value as readonly string[]).filter((x) => !same(x, primary));
      if (kept.length !== oa.value.length) out = out.map((a) => (a === oa ? { ...a, value: kept.length ? kept : null } : a));
    }
  }
  return out;
}

/**
 * The same change to many records of one object (a list view's bulk edit,
 * delete or restore), each through `save`. Records reached once
 * `overBudget()` is true come back `unprocessed`, to send again.
 */
export async function saveBatch<T extends string>(
  store: ObjectStore,
  ctx: SaveContext,
  change: { op: "update"; values: Record<string, unknown> } | { op: "delete" | "restore" },
  streamIds: readonly T[],
  overBudget: () => boolean,
): Promise<{ results: Array<{ streamId: T; result: SaveResult }>; unprocessed: T[] }> {
  const results: Array<{ streamId: T; result: SaveResult }> = [];
  const unprocessed: T[] = [];
  for (const streamId of new Set(streamIds)) {
    if (overBudget()) {
      unprocessed.push(streamId);
      continue;
    }
    const cmd: SaveCommand = change.op === "update" ? { op: "update", streamId, values: change.values } : { op: change.op, streamId };
    results.push({ streamId, result: await save(store, ctx, cmd) });
  }
  return { results, unprocessed };
}

/**
 * The checks an update's values must pass before anything is appended: the
 * registry's coercion, field ownership (`mayWrite`) and unique claims, as
 * `save` runs them. A caller that checks before it writes (objects.ts
 * writeParty's checkRecordEditIn) runs these beforehand, so a value the ledger
 * would refuse is refused before anything is written. `streamId` is null for a record with no
 * stream yet. Empty when the update would be accepted.
 */
export async function checkUpdate(
  store: ClaimReader,
  ctx: Pick<SaveContext, "orgId" | "def" | "source" | "mayWrite">,
  values: Record<string, unknown>,
  streamId: string | null,
): Promise<CoerceError[]> {
  const gated = coerceAndGate(ctx, values, "update", undefined);
  if (!Array.isArray(gated)) return gated.status === "invalid" ? gated.errors : [];
  const taken = await uniqueConflicts(store, ctx, gated, streamId);
  return taken?.status === "invalid" ? taken.errors : [];
}

/** The unique claims values would collide with: each value another record than `streamId` holds. */
export async function checkUnique(
  store: ClaimReader, ctx: Pick<SaveContext, "orgId" | "def">, values: readonly Assertion[], streamId: string,
): Promise<CoerceError[]> {
  const taken = await uniqueConflicts(store, ctx, values, streamId);
  return taken?.status === "invalid" ? taken.errors : [];
}

/** The external-id provider a field's unique claims are kept under. */
export const uniqueClaimProvider = uniqueProvider;

/** A unique field's claim keys for a value: one per list item, normalized as the claims are. */
export const uniqueClaimKeys = (def: ResolvedObjectDef, fieldId: string, value: FieldValue | undefined): Array<{ key: string; value: FieldValue }> =>
  itemsOf(value).map((item) => ({ key: claimKey(def, fieldId, item), value: item }));

/**
 * Claim a record's current values of one field (convex/uniqueFields.ts, when an admin turns uniqueness on): each
 * value with no claim is claimed for `streamId`; a value another record has claimed is returned with its holder.
 */
export async function claimFieldValues(
  store: ObjectStore, ctx: Pick<SaveContext, "orgId" | "def">, streamId: string, fieldId: Assertion["fieldId"],
): Promise<Array<{ value: FieldValue; holder: string }>> {
  const state = (await store.getHotRow(streamId)) ?? (await foldStream(store, streamId));
  if (!state) return [];
  const provider = uniqueProvider(ctx.def, fieldId);
  const taken: Array<{ value: FieldValue; holder: string }> = [];
  for (const { key, value } of uniqueClaimKeys(ctx.def, fieldId, project(ctx.def, state).values[fieldId])) {
    const holder = await store.findByExternalId(ctx.orgId, provider, key);
    if (holder === null) await store.addExternalId(ctx.orgId, streamId, provider, key);
    else if (holder !== streamId) taken.push({ value, holder });
  }
  return taken;
}

/**
 * The unique values a projected row shows, by claim provider and claim key: a
 * list field's items one by one, and a person's primary and other emails in one
 * set (they share claims), so moving an address between them claims nothing anew.
 */
function claimedValues(def: ResolvedObjectDef, row: ProjectedRow | null): Map<string, Map<string, { fieldId: Assertion["fieldId"]; value: FieldValue }>> {
  const out = new Map<string, Map<string, { fieldId: Assertion["fieldId"]; value: FieldValue }>>();
  for (const field of def.fields) {
    if (!claimsUnique(field)) continue;
    const provider = uniqueProvider(def, field.fieldId);
    const keys = out.get(provider) ?? new Map<string, { fieldId: Assertion["fieldId"]; value: FieldValue }>();
    out.set(provider, keys);
    for (const value of itemsOf(row?.values[field.fieldId])) {
      const key = claimKey(def, field.fieldId, value);
      if (!keys.has(key)) keys.set(key, { fieldId: field.fieldId, value });
    }
  }
  return out;
}

export function uniqueKeys(def: ResolvedObjectDef, row: ProjectedRow): string[] {
  return [...claimedValues(def, row)].flatMap(([provider, values]) => [...values.keys()].map(key => JSON.stringify([provider, key])));
}

/** Undo reads only the hot rows. Older snapshots predate the permission to take an alias. */
async function undoConflict(store: ObjectStore, ctx: SaveContext, loser: FoldState, into: string, priorClaims?: string[]) {
  const survivor = await store.getHotRow(into) ?? await foldStream(store, into);
  if (!survivor) return invalid("streamId", "The surviving record is missing");
  const restoring = claimedValues(ctx.def, project(ctx.def, loser));
  const before = new Set(priorClaims);
  const row = project(ctx.def, survivor);
  for (const [provider, values] of claimedValues(ctx.def, row)) {
    for (const [key, { fieldId }] of values) {
      const field = ctx.def.byFieldId.get(fieldId)!;
      if (field.archivedAt !== undefined || field.hidden || field.system || field.apiName === "domain") continue;
      const owner = await store.findByExternalId(ctx.orgId, provider, key);
      if (!restoring.get(provider)?.has(key) && owner !== loser.streamId && !(owner && await mergedInto(store, owner, loser.streamId))) continue;
      if (!priorClaims && loser.lifecycle.status === "merged") {
        const winner = survivor.fields[fieldId]?.candidates.find(c => c.factId === row.meta[fieldId]?.factId);
        if (!winner || winner.observedAt <= loser.lifecycle.at) continue;
      }
      if (!before.has(JSON.stringify([provider, key])))
        return invalid(field.apiName, `Change ${field.label} on the surviving record before you undo this merge.`);
    }
  }
  return null;
}

/**
 * Move each unique field's claims from the values the record showed to the
 * values it shows now. A value is claimed once. A value that is also an
 * identity (identity.ts uniqueValueIdentity) moves with its claim: released
 * with it, and linked to this record when it claims it. A save never gets here
 * with an identity another record holds (heldElsewhere refuses it); only a
 * history converted whole (appendHistory) can take one, and that is logged.
 */
async function syncUniqueClaims(store: ObjectStore, ctx: Pick<SaveContext, "orgId" | "def">, streamId: string, before: ProjectedRow | null, after: ProjectedRow) {
  const was = claimedValues(ctx.def, before);
  for (const [provider, now] of claimedValues(ctx.def, after)) {
    const had = was.get(provider) ?? new Map<string, { fieldId: Assertion["fieldId"]; value: FieldValue }>();
    for (const [key, { fieldId, value }] of had) {
      if (now.has(key)) continue;
      await store.removeExternalId(ctx.orgId, streamId, provider, key);
      const released = uniqueValueIdentity(ctx.def.apiName, fieldId, value);
      if (released) await store.removeExternalId(ctx.orgId, streamId, released.provider, released.externalId);
    }
    for (const [key, { fieldId, value }] of now) {
      if (had.has(key)) continue;
      const apiName = ctx.def.byFieldId.get(fieldId)?.apiName ?? fieldId;
      // A history converted whole (appendHistory) can show a value another record holds; its claim and identity stay with that record.
      const holder = await store.findByExternalId(ctx.orgId, provider, key);
      if (holder !== null && holder !== streamId) {
        if (await mergedInto(store, holder, streamId)) continue;
        console.warn(`${ctx.def.apiName} ${streamId}: ${apiName} ${JSON.stringify(value)} is claimed by ${holder}; not claimed twice`);
        continue;
      }
      if (holder === null) await store.addExternalId(ctx.orgId, streamId, provider, key);
      const identity = uniqueValueIdentity(ctx.def.apiName, fieldId, value);
      const named = identity && (await store.findByExternalId(ctx.orgId, identity.provider, identity.externalId));
      if (!identity || named === streamId || (named && await mergedInto(store, named, streamId))) continue;
      if (named) {
        console.warn(`${ctx.def.apiName} ${streamId}: ${apiName} ${JSON.stringify(value)} named ${named}; its converted history takes that identity`);
        await store.removeExternalId(ctx.orgId, named, identity.provider, identity.externalId);
      }
      await store.addExternalId(ctx.orgId, streamId, identity.provider, identity.externalId);
    }
  }
}

async function create(store: ObjectStore, ctx: SaveContext, cmd: Extract<SaveCommand, { op: "create" }>): Promise<SaveResult> {
  if (isAgentSource(ctx)) return invalid("source", "Agent sources may only propose values on existing records");
  const gated = coerceAndGate(ctx, cmd.values, "create", cmd.validFrom);
  if (!Array.isArray(gated)) return gated;
  // Emptying a field that was never set is not a change.
  const assertions = primaryLists(ctx, null, gated).filter((a) => a.value !== null);
  const taken = await uniqueConflicts(store, ctx, assertions, null);
  if (taken) return taken;

  const title = assertions.find((a) => a.fieldId === ctx.def.titleFieldId)?.value;
  const streamId = await store.createStream(ctx.orgId, ctx.def.apiName as LedgerObject | "association", typeof title === "string" ? title : "");
  if (cmd.externalId) await store.addExternalId(ctx.orgId, streamId, cmd.externalId.provider, cmd.externalId.externalId);
  const body: EntryBody = assertions.length
    ? { kind: "assert", status: "accepted", assertions, ...(cmd.createdAt !== undefined ? { createdAt: cmd.createdAt } : {}) }
    : { kind: "lifecycle", op: "create" };
  return append(store, ctx, null, body, ctx.alwaysKeepHotRow !== false, streamId);
}

function coerceAndGate(
  ctx: Pick<SaveContext, "def" | "source" | "mayWrite" | "confidence" | "evidence" | "evidenceByField"> & { now?: number }, values: Record<string, unknown>, mode: "create" | "update",
  validFrom: number | undefined, validFromOf?: Readonly<Record<string, number>>,
): Assertion[] | SaveResult {
  const coerced = coerce(ctx.def, values, { mode, rules: ruleModeFor(ctx.source.kind), ...(ctx.now !== undefined ? { now: ctx.now } : {}) });
  if (!coerced.ok) return { status: "invalid", errors: coerced.errors };
  const denied = Object.keys(values).filter((apiName) => ctx.mayWrite && !ctx.mayWrite(apiName));
  if (denied.length) return { status: "invalid", errors: denied.map((field) => ({ field, message: `${ctx.source.kind} may not write ${field}` })) };
  return coerced.values.map((c) => {
    const apiName = ctx.def.byFieldId.get(c.fieldId)?.apiName ?? c.fieldId;
    const at = validFromOf && Object.hasOwn(validFromOf, apiName) ? validFromOf[apiName] : validFrom;
    const evidence = ctx.evidenceByField?.[apiName] ?? ctx.evidence;
    return {
      fieldId: c.fieldId,
      value: c.value,
      ...(at !== undefined ? { validFrom: at } : {}),
      ...(ctx.confidence !== undefined ? { confidence: ctx.confidence } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
    };
  });
}

export async function confirmDealCreation(store: ObjectStore, ctx: Pick<SaveContext, "orgId" | "def" | "now">, streamId: string, createdAt: number) {
  if (ctx.def.apiName !== "deal" || !validCreationTime(createdAt)) return false;
  const state = (await store.getHotRow(streamId)) ?? (await foldStream(store, streamId));
  if (!state) return true;
  if (state.lifecycle.status === "erased" || state.lifecycle.status === "merged") return false;
  if (state.createdAt === createdAt) return true;
  const result = await append(store, {
    ...ctx, source: { kind: "import", ref: "canon:deal-created" }, actor: { kind: "integration", id: "canon" },
  }, state, { kind: "confirm", fieldIds: [], createdAt }, true, streamId);
  if (result.status !== "applied") throw new Error("Could not confirm deal creation time");
  return true;
}

const draftOf = (ctx: SaveContext, before: FoldState | null, body: EntryBody, streamId: string): StoredEntry => ({
  streamId, version: (before?.version ?? 0) + 1, observedAt: ctx.now, source: ctx.source, actor: ctx.actor, body,
  object: ctx.def.apiName, shard: shardOf(streamId), seq: 0,
});

/**
 * When a write of handed-over fields that no record-service commit dates (objects.write) takes
 * effect: now, or just after the newest value any source gave one of `fields`, whichever is later. The stream dates
 * the field's other values on the record service's clock, which can run ahead of Convex's, so a write dated `now`
 * alone could lose to the value it replaces. Writes in one stream commit in order, so each lands after the last.
 */
export function handedOverAt(state: FoldState | null, fields: Iterable<string>, now: number): number {
  let at = now;
  for (const field of fields) {
    for (const fact of state?.fields[field]?.candidates ?? []) at = Math.max(at, (fact.validFrom ?? fact.observedAt) + 1);
  }
  return at;
}

/** Whether `entry` leaves a contact showing a new address beside a status it did not bring itself. */
function outlivesAddress(ctx: SaveContext, before: FoldState | null, entry: LedgerEntry, row: ProjectedRow): boolean {
  if (ctx.def.apiName !== "contact" || !before || (row.values.emailStatus ?? null) === null) return false;
  if (!showsNewAddress(project(ctx.def, before).values.email, row.values.email)) return false;
  const factId = row.meta.emailStatus?.factId;
  const { body } = entry;
  const brought = body.kind === "assert" ? body.assertions.map((_, i) => factIdOf(entry.streamId, entry.version, i))
    : body.kind === "decide" ? body.decisions.map((d) => d.fact.factId) : [];
  return !brought.some((id) => id === factId);
}

/**
 * Append the entry that clears a contact's emailStatus, over whoever gave it, and answer the state after it. It ranks
 * as a check, so it replaces a check's verdict.
 */
export async function clearVerdict(store: ObjectStore, ctx: Pick<SaveContext, "orgId" | "def" | "now">, state: FoldState, ref = "canon:email-changed", keepHotRow = true): Promise<FoldState> {
  const clearCtx: SaveContext = { ...ctx, source: { kind: "enrichment", ref }, actor: { kind: "integration", id: "canon" } };
  const clear: EntryBody = { kind: "assert", status: "accepted", assertions: [{ fieldId: "emailStatus" as FieldId, value: null, validFrom: handedOverAt(state, ["emailStatus"], ctx.now) }] };
  await append(store, clearCtx, state, clear, keepHotRow, state.streamId);
  return fold(state, draftOf(clearCtx, state, clear, state.streamId))!;
}

/**
 * Append one entry. An email that changes to another address first clears the old address's emailStatus, in an entry
 * of its own: one entry has one source, and callers read the version returned as their own entry's.
 */
async function append(
  store: ObjectStore,
  ctx: SaveContext,
  before: FoldState | null,
  body: EntryBody,
  keepHotRow: boolean,
  streamId: string,
  cleared = false,
): Promise<SaveResult> {
  const draft = draftOf(ctx, before, body, streamId);
  const { shard } = draft;
  const after = fold(before, draft);
  const row = project(ctx.def, after);
  // The value a record resolves to can differ from what was written (a decision can restore a higher-ranked value),
  // so uniqueness is checked on the projection before anything is stored.
  const taken = await projectedConflicts(store, ctx, streamId, before && project(ctx.def, before), row);
  if (taken) return taken;
  if (before && !cleared && outlivesAddress(ctx, before, draft, row)) {
    return append(store, ctx, await clearVerdict(store, ctx, before, undefined, keepHotRow), body, keepHotRow, streamId, true);
  }
  const entry: StoredEntry = { ...draft, seq: await store.nextSeq(ctx.orgId, shard) };
  await store.appendEntry(ctx.orgId, entry);
  if (keepHotRow) await store.putHotRow(ctx.orgId, ctx.def, after, row, ctx.now);
  await syncUniqueClaims(store, ctx, streamId, before && project(ctx.def, before), row);
  await syncProposals(store, ctx, before, after);
  const status = body.kind === "assert" && body.status === "proposed" ? "proposed" : "applied";
  return { status, streamId, version: entry.version, shard, seq: entry.seq };
}

/** A unique value the write would newly show that another record holds. */
async function projectedConflicts(store: ObjectStore, ctx: Pick<SaveContext, "orgId" | "def">, streamId: string, before: ProjectedRow | null, after: ProjectedRow): Promise<SaveResult | null> {
  const was = claimedValues(ctx.def, before);
  for (const [provider, now] of claimedValues(ctx.def, after)) {
    for (const [key, { fieldId, value }] of now) {
      if (was.get(provider)?.has(key)) continue;
      const holder = await heldElsewhere(store, ctx, fieldId, value, streamId);
      if (holder) return takenValue(store, ctx.def, fieldId, value, holder);
    }
  }
  return null;
}

/** Add queue rows for new pending facts and drop rows for facts no longer pending (decided or trimmed). */
async function syncProposals(store: ObjectStore, ctx: Pick<SaveContext, "orgId" | "def">, before: FoldState | null, after: FoldState) {
  for (const fieldId of new Set([...Object.keys(before?.fields ?? {}), ...Object.keys(after.fields)])) {
    const was = before?.fields[fieldId]?.pending ?? [];
    const now = after.fields[fieldId]?.pending ?? [];
    if (was === now) continue;
    const wasIds = new Set(was.map((f) => f.factId));
    const nowIds = new Set(now.map((f) => f.factId));
    for (const f of was) if (!nowIds.has(f.factId)) await store.removeProposal(ctx.orgId, f.factId);
    for (const f of now) {
      if (!wasIds.has(f.factId)) {
        await store.addProposal(ctx.orgId, { streamId: after.streamId, object: ctx.def.apiName, fieldId: f.fieldId, factId: f.factId, observedAt: f.observedAt });
      }
    }
  }
}

/**
 * Append entries built elsewhere (a backfill converting the `facts` ledger)
 * to a stream whose identity exists, then write its hot row and proposal
 * queue once. Versions must continue the stream; a gap throws.
 */
export async function appendHistory(
  store: ObjectStore,
  ctx: Pick<SaveContext, "orgId" | "def" | "now">,
  streamId: string,
  entries: readonly LedgerEntry[],
  liveVersion?: number,
): Promise<FoldState | null> {
  const before = (await store.getHotRow(streamId)) ?? (await foldStream(store, streamId));
  let after = before;
  for (const e of entries) {
    const shard = shardOf(streamId);
    const stored: StoredEntry = { ...e, streamId, object: ctx.def.apiName, shard, seq: await store.nextSeq(ctx.orgId, shard) };
    after = fold(after, stored);
    await store.appendEntry(ctx.orgId, stored, e.version === liveVersion ? undefined : "history");
  }
  if (!after || after === before) return after;
  const row = project(ctx.def, after);
  await store.putHotRow(ctx.orgId, ctx.def, after, row, ctx.now);
  await syncUniqueClaims(store, ctx, streamId, before && project(ctx.def, before), row);
  await releaseStaleIdentities(store, ctx, streamId, after, row);
  await syncProposals(store, ctx, before, after);
  return after;
}

/**
 * After a history is converted whole, drop the identities (an email, a
 * domain) the record was found by that its history no longer shows. A record
 * can be identified by a value before it has a stream, and syncUniqueClaims
 * only releases values a projection showed. A field the history never
 * mentions keeps its identities: they are all the record has.
 */
async function releaseStaleIdentities(store: ObjectStore, ctx: Pick<SaveContext, "orgId" | "def">, streamId: string, state: FoldState, row: ProjectedRow) {
  const fields = ctx.def.fields.filter((f) => f.unique && uniqueIdentityProvider(ctx.def.apiName, f.fieldId) && state.fields[f.fieldId]?.candidates.length);
  if (!fields.length) return;
  const held = await store.externalIdsOf(streamId, EXTERNAL_IDS_MAX);
  for (const provider of new Set(fields.map((f) => uniqueIdentityProvider(ctx.def.apiName, f.fieldId)))) {
    // Every value the record shows under this identity stays: a person's other emails as well as their primary.
    const keep = new Set(ctx.def.fields.filter((f) => f.unique && uniqueIdentityProvider(ctx.def.apiName, f.fieldId) === provider)
      .flatMap((f) => itemsOf(row.values[f.fieldId]).flatMap((v) => uniqueValueIdentity(ctx.def.apiName, f.fieldId, v)?.externalId ?? [])));
    for (const id of held) {
      if (id.provider === provider && !keep.has(id.externalId)) await store.removeExternalId(ctx.orgId, streamId, id.provider, id.externalId);
    }
  }
}

export async function foldStream(store: ObjectReader, streamId: string): Promise<FoldState | null> {
  const entries = await store.readEntries(streamId, 0, WRITE_FOLD_CAP + 1);
  if (entries.length > WRITE_FOLD_CAP) throw new StreamTooLongError(streamId);
  return foldAll(entries);
}

export type Materialized = { state: FoldState; hot: boolean; complete: boolean };

/**
 * A record for reading: its hot row, else a fold of at most `cap` entries. A
 * longer stream comes back folded to version `cap` and marked incomplete, so
 * one page of ids cannot read an unbounded number of entries.
 */
export async function materialize(store: ObjectReader, streamId: string, cap: number): Promise<Materialized | null> {
  const hot = await store.getHotRow(streamId);
  if (hot) return { state: hot, hot: true, complete: true };
  const entries = await store.readEntries(streamId, 0, cap + 1);
  const state = foldAll(entries.slice(0, cap));
  return state ? { state, hot: false, complete: entries.length <= cap } : null;
}
