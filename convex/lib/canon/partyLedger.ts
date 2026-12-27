/**
 * Accounts and contacts on the object-layer ledger (docs/cp0-object-layer.md,
 * migration step 7).
 *
 * An account or contact enters the ledger when it is worked: a person edits
 * it, a CRM sync writes its mirror row, an agent proposes a fact about it, or
 * someone promotes it from the TAM. Its stream is its canonEntities row, found
 * through its domain or email first, so a TAM row and its CRM twin share one
 * stream. Unworked TAM rows stay in the record service.
 *
 * The stream is the authority; its projections are the hot row (recordRows),
 * the `facts` mirror and `canonFieldState`. The CRM mirror rows
 * (crmAccounts, crmContacts) stay each provider's own copy, written by the
 * sync as before. The record-service row takes a worked record's values from
 * the projector's write-back (docs/object-contract.md W6).
 *
 * Written against StreamStores so it runs in Convex (convex/canon.ts) and in
 * unit tests. Everything runs in one transaction.
 */
import { automationRefPrefix, type AutomationMark } from "../automations.ts";
import { fnv1a, fnv1a32 } from "../../../engine/src/portable/hash.ts";
import { ConvexError } from "convex/values";
import { CORE_ATTRIBUTES, CUSTOM_ATTRIBUTE, isKnownAttribute } from "./attributes.ts";
import { mayWrite, type OwnershipOverride } from "./gate.ts";
import { accountExternalIds, contactExternalIds, ID, normalizeDomain } from "./identity.ts";
import type { Decider } from "./decider.ts";
import { ensureEntity, findEntity, ingestObservations, providerModifiedAt, type ExternalId, type FactActor, type LedgerStore, type StoredFact } from "./ledger.ts";
import { addressOf, effectiveTime, sameValue, type FactValue } from "./policy.ts";
import {
  appendWrite, compareFieldStates, decideInStream, ensureStream, mirrorProposalToStream, refuseTakenAcceptances,
  type FieldStateLike, type FieldStateMismatch, type StreamInit, type StreamStores, type StreamWriteResult,
} from "./streamLedger.ts";
import { factIdOf, fold, foldAll, project, type EntrySource, type FoldState, type ProjectedRow } from "../objects/fold.ts";
import { coerce, isEmailStatus, ruleModeFor, type CoerceError, type EmailStatus, type FieldValue, type ResolvedObjectDef } from "../objects/registry.ts";
import { isPersonFact, type CrmProvider } from "./personHold.ts";
import { checkUnique, checkUpdate, clearVerdict, foldStream, handedOverAt, save, StreamTooLongError, WRITE_FOLD_CAP, type ObjectReader, type SaveResult } from "../objects/write.ts";
import { isHandedOver, isRegisterKept } from "../objects/registerKept.ts";
import { reusedEditKeyMessage } from "../recordEditFields.ts";

export type PartyObject = "account" | "contact";

/** Fact attributes one record may have and still be converted. */
export const PARTY_ATTRIBUTES_MAX = 256;
/**
 * Facts one record's conversion may hold. A converted fact costs at most three
 * writes (its entry, a pending proposal's ledgerFactId patch and its queue
 * row), so 4,000 facts stay within about 12,000 of Convex's 16,000 writes per
 * transaction (convex/canon.ts CONVERSION_FACT_BUDGET).
 */
export const PARTY_CONVERSION_FACTS_MAX = 4_000;

export interface PartyStores extends StreamStores {
  /** The first `limit` attributes, by name, a record has facts for: its canonFieldState rows. */
  factAttributes(entityId: string, limit: number): Promise<string[]>;
  /**
   * The org's definition of `object`, with each `custom.<slug>` key of
   * `values` registered first as a custom field: typed by its research agent,
   * else by its value.
   */
  defWith(orgId: string, object: PartyObject, values: Readonly<Record<string, unknown>>): Promise<ResolvedObjectDef>;
  /** The org's field-ownership overrides (canonFieldOwnership), read once per transaction; every write of a source's values applies them. */
  ownership(orgId: string): Promise<readonly OwnershipOverride[]>;
  /** The field groups (by lead field) the workspace set to always follow a CRM for this object (crmFieldFollows). Absent: none. */
  crmFollows?(orgId: string, provider: CrmProvider, object: PartyObject): Promise<ReadonlySet<string>>;
  /** The first canonExternalIds row under `provider`, its entity followed to its merge survivor. */
  firstUnder(orgId: string, provider: string): Promise<{ entityId: string; externalId: string } | null>;
}

export type PartySource =
  /**
   * A CRM mirror row; `rawData` carries the provider's last-modified stamp. `takenBy`: a person took this CRM record's
   * value over the one a person held (lib/canon/personHold.ts): written as the CRM's, by that person, dated now and
   * reasserted, so the field follows the CRM again.
   */
  | { kind: "salesforce" | "hubspot"; crmId: string; rawData?: unknown; takenBy?: string }
  /**
   * A person's write: a patch of the fields it names. `key` names the
   * operation (an edit's idempotency key) and `at` is its time, both
   * the same on every replay. Each operation is its own source record, so a
   * replay of it changes nothing while any other operation lands its fields,
   * whatever order they arrive in; `at` makes the newer edit win per field.
   */
  | { kind: "user"; personal?: boolean; userId: string; at?: number; key?: string }
  /**
   * A value a provider found when a person asked for it (a work-email lookup):
   * filed as enrichment under the paid call's `providerCalls` id, written and
   * accepted by that person, so it fills an empty field and loses to a CRM's.
   */
  | { kind: "enrichment"; personal?: boolean; lookup: FoundBy; automation?: AutomationMark; userId: string; at?: number; key?: string }
  /** A blank filled from a free dataset by Canon itself (convex/companyFill.ts), under the website it was found by. */
  | { kind: "enrichment"; dataset: string; domain: string }
  /** A snapshot from another store, such as a record-service row (`record:account:<id>`). */
  | { kind: "import"; ref: string; actorId: string; validFrom?: number }
  /** A Canon field's decision for this record, made at `at` (a preview). */
  | { kind: "canon_field"; fieldId: string; at: number };

/** The provider call that found a value: its provider and its `providerCalls` row. */
export type FoundBy = { provider: string; callId: string };

export type PartyValues = Record<string, FieldValue>;
export type PartySeed = { source: PartySource; values: PartyValues };

export function partySource(object: PartyObject, source: PartySource, streamId: string): { source: EntrySource; actor: FactActor; validFrom?: number; acceptedBy?: Decider } {
  switch (source.kind) {
    case "salesforce":
    case "hubspot": {
      const ref = `${source.kind}:${object}:${source.crmId}`;
      if (source.takenBy) return { source: { kind: source.kind, ref }, actor: { kind: "user", id: source.takenBy } };
      const validFrom = providerModifiedAt(source.rawData);
      return {
        source: { kind: source.kind, ref }, actor: { kind: "integration", id: source.kind },
        ...(validFrom !== undefined ? { validFrom } : {}),
      };
    }
    case "user":
      return {
        source: { kind: "user", ref: `user:${source.userId}:${streamId}${source.key !== undefined ? `:${source.key}` : ""}` }, actor: { kind: "user", id: source.userId },
        ...(source.at !== undefined ? { validFrom: source.at } : {}),
      };
    case "import":
      return {
        source: { kind: "import", ref: source.ref }, actor: { kind: "integration", id: source.actorId },
        ...(source.validFrom !== undefined ? { validFrom: source.validFrom } : {}),
      };
    case "enrichment":
      if ("dataset" in source) return {
        source: { kind: "enrichment", ref: `${source.dataset}:${source.domain}` }, actor: { kind: "integration", id: source.dataset },
        acceptedBy: { kind: "rule", rule: "free_company_data" },
      };
      return {
        source: { kind: "enrichment", ref: `${source.automation ? automationRefPrefix(source.automation) : ""}${source.lookup.provider}:${source.lookup.callId}` }, actor: { kind: "user", id: source.userId },
        acceptedBy: { kind: "user", userId: source.userId }, ...(source.at !== undefined ? { validFrom: source.at } : {}),
      };
    case "canon_field":
      return { source: { kind: "canon_field", ref: `canon_field:${source.fieldId}:${streamId}` }, actor: { kind: "integration", id: "canon_field" }, validFrom: source.at };
  }
}

const orNull = <T>(v: T | undefined | null): T | null => (v === undefined || v === "" ? null : v);

/** A crmAccounts row as account values. The mirror stores annual revenue in cents, as deals store amounts. */
export function crmAccountValues(row: { name: string; domain?: string; industry?: string; employeeCount?: number; annualRevenue?: number; country?: string; ownerId?: string }): PartyValues {
  return {
    name: row.name, domain: orNull(row.domain), industry: orNull(row.industry), employees: orNull(row.employeeCount),
    annualRevenue: orNull(row.annualRevenue), ownerId: orNull(row.ownerId),
    // A CRM with no country says nothing of it, so one a market search or a file found stays (canon.ts saveCrmAccount `ownBlanks`).
    ...(row.country ? { country: row.country } : {}),
  };
}

export function crmContactValues(row: { firstName?: string; lastName?: string; email?: string; phone?: string; title?: string; ownerId?: string }): PartyValues {
  return {
    fullName: orNull([row.firstName, row.lastName].filter(Boolean).join(" ")), email: orNull(row.email), phone: orNull(row.phone),
    title: orNull(row.title), ownerId: orNull(row.ownerId),
  };
}

/** A record-service account row (the TAM tier) as account values. */
export function recordAccountValues(row: { domain: string; name: string; industry?: string; employees?: number; country?: string; linkedinUrl?: string; status?: string; ownerId?: string }): PartyValues {
  return {
    name: row.name, domain: row.domain, industry: orNull(row.industry), employees: orNull(row.employees), country: orNull(row.country),
    linkedinUrl: orNull(row.linkedinUrl), status: orNull(row.status), ownerId: orNull(row.ownerId),
  };
}

export function recordContactValues(row: { fullName: string; title?: string; email?: string; linkedinUrl?: string; emailStatus?: string }): PartyValues {
  return {
    fullName: row.fullName, title: orNull(row.title), email: orNull(row.email), linkedinUrl: orNull(row.linkedinUrl),
    // An older writer's status that is no option of the field stays on the row. Seeding it would refuse the whole seed.
    ...(isEmailStatus(row.emailStatus) ? { emailStatus: row.emailStatus } : {}),
  };
}

/** The fields of a record-service row a stream starts from, and its phone, which an edit's `expect` is held against. */
export type RecordAccountSnapshot = {
  id: string; domain: string; name: string; updatedAt: number;
  industry?: string; employees?: number; country?: string; linkedinUrl?: string; status?: string; ownerId?: string; phone?: string;
};
export type RecordContactSnapshot = { id: string; fullName: string; updatedAt: number; email?: string; title?: string; linkedinUrl?: string; emailStatus?: string; phone?: string };

/** A record-service row as the snapshot a stream starts from when it is promoted. */
export function recordSeed(object: PartyObject, row: RecordAccountSnapshot | RecordContactSnapshot): PartySeed {
  return {
    source: { kind: "import", ref: `record:${object}:${row.id}`, actorId: "record-service", validFrom: row.updatedAt },
    values: "domain" in row ? recordAccountValues(row) : recordContactValues(row),
  };
}

/**
 * A register row as an action read it for a write about its record (docs/object-contract.md W5, convex/objects.ts
 * writeParty): the stream the register links it to, its owner, and, for a row with no stream, the row a stream starts
 * from. The mutation that writes judges a role that sees only some records by this owner when the stream resolved none.
 */
export type RegisterRead = { stream?: string; ownerId?: string; snapshot?: RecordAccountSnapshot | RecordContactSnapshot };

/** The fields of an account or contact a person edits that are registry fields; others stay the record service's own. */
const EDIT_FIELDS: Readonly<Record<PartyObject, readonly string[]>> = {
  // A company's phone, and a person's owner, lifecycle stage, lead status and last contact, are the ledger's alone: the record service takes them from the projector's write-back.
  account: ["name", "industry", "employees", "country", "linkedinUrl", "phone", "status", "customerStatus", "renewalDate", "ownerId"],
  contact: ["fullName", "title", "email", "additionalEmails", "emailStatus", "linkedinUrl", "phone", "additionalPhones", "ownerId", "lifecycleStage", "leadStatus", "lastContactedOn"],
};

export { isRegisterKept };

/** A standard field a person's edit writes to the ledger (objects.ts writeParty). */
export const isStandardEditField = (object: PartyObject, field: string) => EDIT_FIELDS[object].includes(field);

/** A field a person's edit writes to the ledger: a standard edit field, or a custom field (`custom.<slug>`, CP7a), which only the ledger keeps. */
export const isLedgerEditField = (object: PartyObject, field: string) => isStandardEditField(object, field) || CUSTOM_ATTRIBUTE.test(field);

/**
 * The values a hot row lays over its register row (objects.registerRowNow): the fields a person edits that some
 * source gave the stream a value for, a cleared one included. A field the stream never resolved stays as the register
 * has it, as the projector's write-back leaves it (services/record-service/src/register.ts), and so does a field the
 * register still keeps, which the register is read for.
 */
export function ledgerEditValues(
  object: PartyObject, def: Pick<ResolvedObjectDef, "fields">,
  row: { values: Readonly<Record<string, unknown>>; meta: Readonly<Record<string, { factId: string | null } | undefined>> },
): Record<string, unknown> {
  return Object.fromEntries(def.fields
    .filter((f) => isLedgerEditField(object, f.apiName) && !isRegisterKept(object, f.apiName) && Object.hasOwn(row.values, f.fieldId) && row.meta[f.fieldId]?.factId)
    .map((f) => [f.fieldId, row.values[f.fieldId]]));
}

/** A person's patch of a company or person: field to value, null clearing the field. Lists and booleans are custom fields' (multi-selects, checkboxes, emails). */
export type RecordPatch = Record<string, string | number | boolean | null | string[]>;

/** A person's patch as registry values, employees rounded as the record service stores them. */
export function recordEditValues(object: PartyObject, patch: Readonly<RecordPatch>): PartyValues {
  const out: PartyValues = {};
  for (const [field, value] of Object.entries(patch)) {
    if (!isLedgerEditField(object, field)) continue;
    out[field] = field === "employees" && value !== null && Number.isFinite(Number(value)) ? Math.round(Number(value)) : value;
  }
  return out;
}

/**
 * A person's patch with its registry fields as the ledger stores them
 * (text trimmed, blank cleared to null, employees whole), given to both the
 * record service and the ledger so the two store the same values. Null is how
 * the record service clears a field. Other fields pass through, and a patch
 * the registry rejects is returned as it is, for the ledger's checks to refuse.
 */
export function normalizeRecordEdit(def: ResolvedObjectDef, object: PartyObject, patch: Readonly<RecordPatch>): RecordPatch {
  const coerced = coerce(def, recordEditValues(object, patch), { mode: "update", rules: "off" });
  if (!coerced.ok) return { ...patch };
  const out: RecordPatch = { ...patch };
  for (const c of coerced.values) out[def.byFieldId.get(c.fieldId)!.apiName] = c.value as RecordPatch[string];
  return out;
}

/**
 * A person's edit of a register row (objects.ts writeParty): the values it
 * writes, the identity its stream is found or created from, and, for a record
 * worked for the first time, the row as it was before the edit to start the
 * stream from. The stream is found from the record's identity before the edit
 * (its record id, its row's domain or email) and never from a value the edit
 * sets: an email the edit sets is linked to that stream once the edit lands,
 * and refused (lib/objects/write.ts) if it already identifies another record.
 */
export function recordEditTarget(
  object: PartyObject,
  recordId: string,
  patch: Readonly<RecordPatch>,
  snapshot?: RecordAccountSnapshot | RecordContactSnapshot,
): { values: PartyValues; identity: { externalIds: ExternalId[]; label?: string }; seed?: PartySeed } {
  const label = snapshot && ("domain" in snapshot ? snapshot.name : snapshot.fullName);
  const externalIds = snapshot && "domain" in snapshot
    ? accountExternalIds({ domain: snapshot.domain, recordId })
    : object === "account"
      ? accountExternalIds({ recordId })
      : contactExternalIds({ email: snapshot?.email, recordId });
  return {
    values: recordEditValues(object, patch),
    identity: { externalIds, ...(label ? { label } : {}) },
    ...(snapshot ? { seed: recordSeed(object, snapshot) } : {}),
  };
}

export type PartyTarget = { orgId: string; object: PartyObject; streamId: string; now: number };

/** The value each `custom.<slug>` attribute was first given in a history, which types its field as a first write would. */
function customFieldValues(facts: readonly StoredFact[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of [...facts].sort((a, b) => a.observedAt - b.observedAt)) {
    if (CUSTOM_ATTRIBUTE.test(f.attribute) && f.value !== null && !(f.attribute in out)) out[f.attribute] = f.value;
  }
  return out;
}

/**
 * Give a record's stream its history (see ensureStream): every attribute it
 * has facts for, with the custom fields they name registered first, or
 * nothing when the history is too large for one transaction. A stream this
 * call started also gets `seed` (the values the record held where it was
 * worked: its TAM row, its CRM row, or its identity), so a record converted
 * from a single agent fact still has a name. A converted history keeps every
 * field it already resolves: the seed fills only the others.
 */
export async function ensurePartyStream(s: PartyStores, t: PartyTarget & { proposalId?: string }, seed?: () => Promise<PartySeed | null>): Promise<StreamInit> {
  if ((await s.objects.readEntries(t.streamId, 0, 1)).length) return { status: "existing", factsRead: 0 };
  const attributes = await s.factAttributes(t.streamId, PARTY_ATTRIBUTES_MAX + 1);
  if (attributes.length > PARTY_ATTRIBUTES_MAX) return { status: "deferred", factsRead: 0, oversized: true };
  const init = await ensureStream(s, {
    orgId: t.orgId, streamId: t.streamId, now: t.now, proposalId: t.proposalId, attributes, maxFacts: PARTY_CONVERSION_FACTS_MAX,
    def: (facts) => s.defWith(t.orgId, t.object, customFieldValues(facts)),
  });
  if ((init.status === "converted" || init.status === "created") && seed) {
    const values = await seed();
    if (values) {
      // The seed may be staler than the history (an entity's label, a TAM row), so it fills only fields nothing accepted yet.
      const state = await s.objects.getHotRow(t.streamId);
      const missing = Object.fromEntries(Object.entries(values.values).filter(([field]) => !state?.fields[field]?.candidates.length));
      // The row's emailStatus is about the row's address, not another one the history already holds.
      if (state && "emailStatus" in missing && !("email" in missing)) {
        const shown = addressOf(project(await s.defWith(t.orgId, t.object, {}), state).values.email);
        if (shown !== addressOf(values.values.email)) delete missing.emailStatus;
      }
      // A seed with fields left out is not the whole snapshot, so a later sync at the same stamp still lands them.
      const partial = Object.keys(missing).length < Object.keys(values.values).length;
      if (Object.keys(missing).length) await write(s, t, values.source, missing, undefined, await s.ownership(t.orgId), partial);
    }
  }
  return init;
}

/** For a CRM's own write (not a person taking its value): the groups the workspace set to always follow it, or none. */
async function followsOf(s: PartyStores, orgId: string, object: PartyObject, source: PartySource): Promise<((group: string) => boolean) | undefined> {
  if ((source.kind !== "salesforce" && source.kind !== "hubspot") || source.takenBy || !s.crmFollows) return undefined;
  const follows = await s.crmFollows(orgId, source.kind, object);
  return follows.size ? (group) => follows.has(group) : undefined;
}

async function write(
  s: PartyStores, t: PartyTarget, source: PartySource, values: PartyValues, evidence?: string, ownership?: readonly OwnershipOverride[], partial?: boolean,
  reassert?: boolean, deferMirror?: boolean, validFromOf?: Readonly<Record<string, number>>, reread?: readonly string[], ownBlanks?: readonly string[],
) {
  const def = await s.defWith(t.orgId, t.object, values);
  const crmFollows = await followsOf(s, t.orgId, t.object, source);
  const from = partySource(t.object, source, t.streamId);
  return appendWrite(s, {
    orgId: t.orgId, def, streamId: t.streamId, entityType: t.object, values, now: t.now,
    ...from, personal: "personal" in source && source.personal, ...(evidence !== undefined ? { evidence } : {}),
    ...(ownership ? { mayWrite: (apiName: string) => mayWrite(source.kind, apiName, ownership, t.object) } : {}),
    ...(partial ? { partial: true as const } : {}),
    ...(reassert || ("takenBy" in source && source.takenBy) ? { reassert: true as const } : {}),
    ...(deferMirror ? { deferMirror: true as const } : {}),
    ...(crmFollows ? { crmFollows } : {}),
    ...(validFromOf ? { validFromOf } : {}),
    ...(reread ? { reread } : {}),
    ...(ownBlanks ? { ownBlanks } : {}),
  });
}

export type PartyWriteResult = Omit<StreamWriteResult, "result" | "incoming"> & {
  /**
   * `deferred`: no stream yet and no conversion budget left in this
   * transaction, or (`oversized`) a history too large to convert; fact-tracked
   * fields were written to `facts` only.
   */
  result: SaveResult | { status: "deferred"; streamId: string; oversized?: true };
};

/**
 * A user edit, CRM sync or snapshot of an account or contact. Appends through
 * the write rule (an unchanged value appends nothing; a provider snapshot no
 * newer than one already seen changes nothing) and mirrors fact-tracked
 * fields into `facts`.
 */
/** FNV-1a over a string, twice with different seeds: a stable 16-hex digest in any runtime (no Node crypto in Convex queries). */
function payloadHash(values: PartyValues): string {
  const text = JSON.stringify(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return fnv1a(text) + fnv1a32(text, 0x01000193).toString(16).padStart(8, "0");
}

/** What a claimed operation's replay answers: the first call's answer. */
type ClaimedAnswer = { status: "applied"; version: number; shard: number; seq: number } | { status: "unchanged"; version: number };

/** An operation's claim: the stream it wrote, the hash of its request (null for a claim made before claims held one) and its answer. */
export type OpClaim = { streamId: string; request: string | null; answer?: ClaimedAnswer };

/**
 * The claim of a person's operation (an edit's idempotency key), one canonExternalIds row: its provider names the
 * key, its external id holds the request's hash and the answer. A claim made before claims held a hash is the row
 * `op:<object>` = key.
 */
const claimProvider = (object: PartyObject, key: string) => `${opProvider(object)}:${key}`;

type ClaimLookup = Pick<LedgerStore, "findEntityByExternalId"> & Pick<PartyStores, "firstUnder">;

export async function opClaimOf(lookup: ClaimLookup, orgId: string, object: PartyObject, key: string): Promise<OpClaim | null> {
  const row = await lookup.firstUnder(orgId, claimProvider(object, key));
  if (row) {
    const held = JSON.parse(row.externalId) as { request: string; answer?: ClaimedAnswer };
    return { streamId: row.entityId, request: held.request, ...(held.answer ? { answer: held.answer } : {}) };
  }
  const legacy = await lookup.findEntityByExternalId(orgId, opProvider(object), key);
  return legacy === null ? null : { streamId: legacy, request: null };
}

/** The hash a claim holds of an operation's values. */
export const opRequest = (values: PartyValues) => payloadHash(values);

/** A claim the same request made: a claim with no hash cannot tell, so it counts as the same, as before claims held one. */
const sameRequest = (claim: OpClaim, streamId: string | null, request: string) => claim.request === null || (claim.request === request && claim.streamId === streamId);

const reusedKey = (key: string): CoerceError => ({ field: "idempotencyKey", message: reusedEditKeyMessage(key) });

/** A person's operation already claimed: the first call's answer, or a refusal of a key reused for another request. */
async function replayOf(s: PartyStores, w: { orgId: string; object: PartyObject; streamId: string; key: string; values: PartyValues }): Promise<PartyWriteResult | null> {
  const claim = await opClaimOf({ findEntityByExternalId: (o, p, x) => s.objects.findByExternalId(o, p, x), firstUnder: (o, p) => s.firstUnder(o, p) }, w.orgId, w.object, w.key);
  if (!claim) return null;
  if (!sameRequest(claim, w.streamId, opRequest(w.values))) {
    return { result: { status: "invalid", errors: [reusedKey(w.key)] }, resolved: {}, rejected: [reusedKey(w.key)] };
  }
  if (claim.answer) return { result: { ...claim.answer, streamId: w.streamId } as SaveResult, resolved: {}, rejected: [] };
  const hot = await s.objects.getHotRow(w.streamId);
  return { result: hot ? { status: "unchanged", streamId: w.streamId, version: hot.version } : { status: "deferred", streamId: w.streamId }, resolved: {}, rejected: [] };
}

async function claimOp(s: PartyStores, w: { orgId: string; object: PartyObject; streamId: string; key: string; values: PartyValues }, result: PartyWriteResult["result"]) {
  const answer: ClaimedAnswer | undefined = result.status === "applied" ? { status: "applied", version: result.version, shard: result.shard, seq: result.seq }
    : result.status === "unchanged" ? { status: "unchanged", version: result.version } : undefined;
  await s.objects.addExternalId(w.orgId, w.streamId, claimProvider(w.object, w.key), JSON.stringify({ request: opRequest(w.values), ...(answer ? { answer } : {}) }));
}

export async function writeParty(
  s: PartyStores,
  w: PartyTarget & {
    source: PartySource; values: PartyValues; evidence?: string; seed?: () => Promise<PartySeed | null>;
    /** The org's field ownership, applied to this source's values; absent, the stores' (the org's own). */
    ownership?: readonly OwnershipOverride[];
    /** A CRM snapshot of only some fields (a sync's patch): it never marks the snapshot as seen. */
    partial?: true;
    /** Append the values even where the source already said them, so they win as of the write's time (SaveCommand `reassert`). */
    reassert?: true;
    /** Mirror into `facts` from the stores' queue, after this transaction (StreamWrite `deferMirror`): a CRM sync's bulk writes. */
    deferMirror?: true;
    /** A valid time for some fields in place of the source's (SaveCommand `validFromOf`). */
    validFromOf?: Readonly<Record<string, number>>;
    /** Fields this CRM's last seen snapshot may still say (SaveCommand `reread`). */
    reread?: readonly string[];
    /** Fields whose blank only takes back what this CRM record itself said (SaveCommand `ownBlanks`). */
    ownBlanks?: readonly string[];
  },
): Promise<PartyWriteResult> {
  // A person's operation is claimed under its key in the transaction that records it, so a replay changes nothing however many edits came between.
  const op = (w.source.kind === "user" || (w.source.kind === "enrichment" && "lookup" in w.source)) && w.source.key !== undefined ? { ...w, key: w.source.key, values: w.values } : null;
  const replay = op && await replayOf(s, op);
  if (replay) return replay;
  const ownership = w.ownership ?? await s.ownership(w.orgId);
  const init = await ensurePartyStream(s, w, w.seed);
  const out = init.status === "deferred" ? await writePartyFactsOnly(s, { ...w, ownership }, init.oversized) : await write(s, w, w.source, w.values, w.evidence, ownership, w.partial, w.reassert, w.deferMirror, w.validFromOf, w.reread, w.ownBlanks);
  // An operation the ledger took only in part, or refused whole (an archived record, a conflict), stays unclaimed, so its retry lands.
  if (op && !out.rejected.length && out.result.status !== "invalid" && out.result.status !== "conflict") await claimOp(s, op, out.result);
  return { result: out.result, resolved: out.resolved, rejected: out.rejected };
}

/**
 * A record whose history did not fit this transaction's conversion budget:
 * its fact-tracked fields go to `facts` as before the ledger, and converting
 * its stream later reads them. A field `facts` does not track (an account's
 * status) has nowhere to go, so it is reported as rejected: the write is not
 * acknowledged whole and a person's operation stays unclaimed, so its retry,
 * in a transaction with budget to convert, lands it. An oversized history is
 * never converted, so such a field is refused for good.
 */
/** Whether `facts` can hold a field's value: a tracked attribute with a scalar value (a list lives on the ledger only). */
const factTracked = (object: PartyObject, attribute: string, value: unknown) => isKnownAttribute(object, attribute) && !Array.isArray(value);

async function writePartyFactsOnly(
  s: PartyStores, w: PartyTarget & { source: PartySource; values: PartyValues; evidence?: string; ownership: readonly OwnershipOverride[]; ownBlanks?: readonly string[] }, oversized?: true,
): Promise<PartyWriteResult> {
  const { source, actor, validFrom, acceptedBy } = partySource(w.object, w.source, w.streamId);
  for (const field of w.ownBlanks ?? []) {
    if (w.values[field] !== null) continue;
    // By valid time, as the field resolves. An older blank landing late is left out: recorded last, it would make the next real one read as a repeat.
    const [says] = (await s.facts.factsFor(w.streamId, field)).filter((f) => f.status === "accepted" && f.sourceKind === source.kind).sort((a, b) => effectiveTime(b) - effectiveTime(a) || b.observedAt - a.observedAt);
    if (says && says.value !== null && says.sourceRef === `${source.ref}:${field}` && effectiveTime(says) <= (validFrom ?? w.now)) continue;
    const { [field]: _unsaid, ...said } = w.values;
    w = { ...w, values: said };
  }
  const def = await s.defWith(w.orgId, w.object, w.values);
  const parsed = coerce(def, Object.fromEntries(Object.entries(w.values).filter(([k, value]) => factTracked(w.object, k, value))), { mode: "update", rules: ruleModeFor(source.kind), now: w.now });
  const untracked: CoerceError[] = Object.keys(w.values).filter((k) => !factTracked(w.object, k, w.values[k])).map((field) => ({
    field,
    message: oversized
      ? `${field} was not recorded: this record's history is too large to move onto the ledger`
      : `${field} was not recorded yet: this record's history is still being moved onto the ledger`,
  }));
  // A unique value another record holds is refused here as on a stream (lib/objects/write.ts), not accepted into facts.
  const taken = parsed.ok
    ? await checkUnique(s.objects, { orgId: w.orgId, def }, parsed.values.map((c) => ({ fieldId: c.fieldId, value: c.value })), w.streamId)
    : [];
  const observations = parsed.ok
    ? parsed.values
      .filter((c) => !Array.isArray(c.value) && !taken.some((t) => t.field === def.byFieldId.get(c.fieldId)?.apiName))
      .map((c) => ({ attribute: c.fieldId as string, value: c.value as FactValue, ...(validFrom !== undefined ? { validFrom } : {}), ...(w.evidence !== undefined ? { evidence: w.evidence } : {}) }))
    : [];
  const crmFollows = await followsOf(s, w.orgId, w.object, w.source);
  const out = await ingestObservations(s.facts, {
    orgId: w.orgId, entityId: w.streamId, entityType: w.object, sourceKind: source.kind, sourceRefBase: source.ref, actor, observedAt: w.now, observations,
    ownership: w.ownership, ...(acceptedBy ? { acceptedBy } : {}), ...(crmFollows ? { crmFollows } : {}),
    ...(s.fieldClaims ? { claims: { store: s.fieldClaims, def } } : {}),
  });
  const denied = out.rejected.map((field) => ({ field, message: `${source.kind} may not write ${field}` }));
  return { result: { status: "deferred", streamId: w.streamId, ...(oversized ? { oversized } : {}) }, resolved: out.resolved, rejected: [...(parsed.ok ? [] : parsed.errors), ...taken, ...denied, ...untracked] };
}

/** What the backfill did with one record. `ignored`: not an account or contact, or a record already visited; not counted. */
export type BackfillOutcome = "applied" | "unchanged" | "converted" | "skipped" | "oversized" | "deferred" | "ignored";
export type BackfillTotals = { records: number; applied: number; unchanged: number; converted: number; skipped: number };

/**
 * One page of the CP2a backfill (convex/canon.ts backfillAccountContactLedger).
 * Visits the page's items after `after` (the key of the last item an earlier
 * run of this page visited) in order while conversion budget is left. A
 * `deferred` record, or no budget left, stops the page: the caller reruns it
 * from the same cursor after `resumeAfter`. A fresh transaction's budget
 * converts any history that is not oversized, so each run moves past at least
 * one item, and an oversized one, counted as skipped, is visited once.
 */
export async function backfillPage<T>(
  page: readonly T[],
  o: { key: (item: T) => string; after?: string; hasBudget: () => boolean; visit: (item: T) => Promise<BackfillOutcome> },
): Promise<{ counted: BackfillTotals; stopped: boolean; resumeAfter?: string }> {
  const counted: BackfillTotals = { records: 0, applied: 0, unchanged: 0, converted: 0, skipped: 0 };
  // An item missing from the page (deleted since) restarts it; every visit is idempotent.
  const start = o.after === undefined ? 0 : page.findIndex((item) => o.key(item) === o.after) + 1;
  let resumeAfter = o.after;
  for (const item of page.slice(start)) {
    const stop = { counted, stopped: true, ...(resumeAfter !== undefined ? { resumeAfter } : {}) };
    if (!o.hasBudget()) return stop;
    const outcome = await o.visit(item);
    if (outcome === "deferred") return stop;
    resumeAfter = o.key(item);
    if (outcome === "ignored") continue;
    counted.records++;
    counted[outcome === "oversized" ? "skipped" : outcome]++;
  }
  return { counted, stopped: false };
}

/** Mirror an agent proposal about an account or contact into its stream (see mirrorProposalToStream). */
export async function mirrorPartyProposal(
  s: PartyStores,
  t: Omit<PartyTarget, "streamId" | "now"> & { fact: StoredFact; ownership?: readonly OwnershipOverride[] },
  seed?: () => Promise<PartySeed | null>,
): Promise<SaveResult | StreamInit> {
  const init = await ensurePartyStream(s, { orgId: t.orgId, object: t.object, streamId: t.fact.entityId, now: t.fact.observedAt, proposalId: t.fact._id }, seed);
  const def = await s.defWith(t.orgId, t.object, { [t.fact.attribute]: t.fact.value });
  return mirrorProposalToStream(s, { orgId: t.orgId, def, entityType: t.object, fact: t.fact, ownership: t.ownership }, init);
}

/** Apply the `facts` gate's decisions to an account's or contact's stream (see decideInStream). */
export async function mirrorPartyDecisions(
  s: PartyStores,
  t: PartyTarget & { decided: readonly StoredFact[]; decider: Decider },
  seed?: () => Promise<PartySeed | null>,
): Promise<StreamInit> {
  // Unique fields are standard ones, so the stored definition knows them; custom fields the decisions name are registered after conversion, as before.
  await refuseTakenAcceptances(s, { orgId: t.orgId, def: await s.defWith(t.orgId, t.object, {}), streamId: t.streamId, decided: t.decided });
  const init = await ensurePartyStream(s, t, seed);
  const def = await s.defWith(t.orgId, t.object, Object.fromEntries(t.decided.map((f) => [f.attribute, f.value])));
  await decideInStream(s, { orgId: t.orgId, def, streamId: t.streamId, decided: t.decided, decider: t.decider, at: t.now }, init);
  return init;
}

/** The lookups checkPartyEdit reads: identity, unique and operation claims all live in canonExternalIds. */
export type PartyLookup = Pick<LedgerStore, "findEntityByExternalId" | "findEntityByProjection"> & Pick<PartyStores, "firstUnder"> & {
  /** A record's name, so a refusal says who holds the value (lib/objects/write.ts labelOf). */
  labelOf?(entityId: string): Promise<string | null>;
};

/**
 * The stream a register row's id names, followed to its merge survivor: the entity projected from the row, else the
 * one its `record:<object>` id names. A row the projector linked may have a stream and no such id. Null for a row
 * with no stream yet, or with an entity that has no ledger entries.
 */
export async function findRecordStream(s: { facts: Pick<LedgerStore, "findEntityByExternalId" | "findEntityByProjection">; objects: Pick<StreamStores["objects"], "getStream" | "readEntries"> }, orgId: string, object: PartyObject, recordId: string): Promise<string | null> {
  const streamId = await s.facts.findEntityByProjection(orgId, recordId)
    ?? await s.facts.findEntityByExternalId(orgId, object === "account" ? ID.recordAccount : ID.recordContact, recordId);
  if (streamId === null) return null;
  const stream = await s.objects.getStream(streamId);
  if (stream?.orgId !== orgId || stream.object !== object) return null;
  return (await s.objects.readEntries(streamId, 0, 1)).length ? streamId : null;
}

/** The canonExternalIds provider an account's or contact's operation (an edit's idempotency key) is claimed under. */
export const opProvider = (object: PartyObject) => `op:${object}`;

/**
 * Would the ledger take this edit whole? Normalizes the patch
 * (normalizeRecordEdit), resolves the record's stream as writeRecordEdit does
 * (none yet for a record worked for the first time) and runs the save's own
 * checks on its values: coercion, the user's field ownership and unique
 * values another record holds (its claim, or the identity a contact's email
 * names: lib/objects/write.ts). An operation the ledger already recorded is a replay and passes, and its key
 * reused for another request is refused.
 * Returns the normalized patch and the fields the ledger would leave out.
 */
export async function checkPartyEdit(
  lookup: PartyLookup,
  a: {
    orgId: string; object: PartyObject; def: ResolvedObjectDef; recordId: string;
    patch: Readonly<RecordPatch>; snapshot?: RecordAccountSnapshot | RecordContactSnapshot;
    key?: string; ownership?: readonly OwnershipOverride[];
    /** The stream the register links the record's row to, when it has one. */
    streamId?: string;
    /** A lookup's answer (writeRecordEdit `found`): its fields are judged as enrichment, which is how they are written. */
    found?: boolean;
  },
): Promise<{ patch: RecordPatch; refused: CoerceError[]; streamId: string | null }> {
  const patch = normalizeRecordEdit(a.def, a.object, a.patch);
  const edit = recordEditTarget(a.object, a.recordId, patch, a.snapshot);
  const streamId = a.streamId ?? await findEntity(lookup, { orgId: a.orgId, projectionId: a.recordId, externalIds: edit.identity.externalIds });
  const claim = a.key === undefined ? null : await opClaimOf(lookup, a.orgId, a.object, a.key);
  if (claim) return { patch, refused: sameRequest(claim, streamId, opRequest(edit.values)) ? [] : [reusedKey(a.key!)], streamId };
  const kind = a.found ? "enrichment" : "user";
  const refused = await checkUpdate({ findByExternalId: (orgId, provider, id) => lookup.findEntityByExternalId(orgId, provider, id), ...(lookup.labelOf ? { labelOf: lookup.labelOf } : {}) }, {
    orgId: a.orgId, def: a.def, source: { kind, ref: "check" }, mayWrite: (apiName) => mayWrite(kind, apiName, a.ownership, a.object),
  }, edit.values, streamId);
  return { patch, refused, streamId };
}

/** The fields of a lookup's answer the workspace's field ownership denies enrichment: a lookup lands whole or not at all. */
export function lookupDenied(object: PartyObject, values: Readonly<Record<string, unknown>>, ownership: readonly OwnershipOverride[] = []): CoerceError[] {
  return Object.keys(values)
    .filter((field) => !mayWrite("enrichment", field, ownership, object))
    .map((field) => ({ field, message: `This workspace does not let a lookup fill ${field}` }));
}

/**
 * How a write of handed-over fields (lib/objects/registerKept.ts, a contact's emailStatus) dates them: the one rule every
 * writer of them follows (writeRecordEdit, so every person's edit and lookup). The write reaches the
 * ledger alone, so it dates the field after every value the stream holds for it (handedOverAt), read in the writing
 * transaction, and after the row a stream this write starts takes (`seedAt`), so it lands whatever clock dated the rest.
 * Undefined when `fields` names none.
 */
export async function handedOverDates(
  s: Pick<PartyStores, "objects">, a: { object: PartyObject; streamId: string; fields: readonly string[]; now: number; seedAt?: number },
): Promise<Record<string, number> | undefined> {
  const handed = a.fields.filter((field) => isHandedOver(a.object, field));
  if (!handed.length) return undefined;
  const state = await streamState(s.objects, a.streamId);
  const floor = a.seedAt === undefined ? a.now : Math.max(a.now, a.seedAt + 1);
  return Object.fromEntries(handed.map((field) => [field, handedOverAt(state === "tooLong" ? null : state, [field], floor)]));
}

/**
 * The row a first edit promotes, as its stream starts from it (docs/object-contract.md W5, R7). Only the fields the row
 * holds are seeded: a field it left empty stays unresolved, so a fill the register takes between the row's read and
 * this write (an upsert fills only empty fields) is never blanked by the projector's write-back, which leaves an
 * unresolved field as the row has it. And the seed is dated no later than the edit (`editAt`, less a millisecond): the
 * row's time is on the record service's clock, which may run ahead of Convex's, and the row as it was before an edit
 * never outranks the edit's own fields.
 */
export function promotingSeed(seed: PartySeed, editAt: number): PartySeed {
  const values = Object.fromEntries(Object.entries(seed.values).filter(([, value]) => value !== null && value !== undefined));
  const source = seed.source.kind === "import" && seed.source.validFrom !== undefined
    ? { ...seed.source, validFrom: Math.min(seed.source.validFrom, editAt - 1) }
    : seed.source;
  return { source, values };
}

/**
 * A person's edit of a register account or contact, appended to its stream
 * (convex/canon.ts saveRecordEditIn, called by objects.ts writeParty alone).
 * The stream is found or created from the record's identity; a record worked
 * for the first time starts from `snapshot`, the row before the edit, else
 * from `identitySeed`. The edit is one operation named by `key`, dated by
 * Convex's clock (`now`); only a handed-over field is dated otherwise
 * (handedOverDates).
 */
export async function writeRecordEdit(
  s: PartyStores,
  a: {
    orgId: string; object: PartyObject; recordId: string; patch: Readonly<RecordPatch>;
    userId: string; key: string; personal?: boolean; found?: FoundBy; automation?: AutomationMark; snapshot?: RecordAccountSnapshot | RecordContactSnapshot;
    ownership?: readonly OwnershipOverride[]; now: number; identitySeed?: (streamId: string) => Promise<PartySeed | null>;
    /**
     * The stream the register links the row to (one register): the record's id becomes its identity, so the
     * edit lands there even for a record nothing else identifies (a CRM-only contact with no email).
     */
    streamId?: string;
    /** Values the record must still hold, checked in this transaction; else nothing is written and it is a conflict. */
    expect?: Readonly<Record<string, string | null>>;
    /** The version the stream must be at (0 for no entries yet), checked in this transaction; else it is a conflict. */
    expectedVersion?: number;
    /** Why the person made the edit, kept on each value it writes (an approved research fix's quotes and sources). */
    evidence?: string;
  },
): Promise<PartyWriteResult & { entityId: string }> {
  if (a.streamId) await identifyRow(s, a.orgId, a.object, a.streamId, a.recordId);
  const edit = recordEditTarget(a.object, a.recordId, a.patch, a.snapshot);
  const seed = edit.seed && promotingSeed(edit.seed, a.now);
  const entityId = await ensureEntity(s.facts, {
    orgId: a.orgId, entityType: a.object, projectionTable: a.object === "account" ? "recordAccounts" : "recordContacts", projectionId: a.recordId,
    externalIds: edit.identity.externalIds, ...(edit.identity.label ? { label: edit.identity.label } : {}),
  });
  // A field the register kept until the projector took it over (emailStatus) is dated by handedOverDates, after every
  // value the stream holds for it. Every other field keeps Convex's time, so one field's clock never decides another's. A lookup's verdict is filed
  // with its email as enrichment, in one entry: for emailStatus a check's verdict outranks a copy
  // (lib/canon/policy.ts CHECK_VERDICT_POLICY).
  const validFromOf = await handedOverDates(s, {
    object: a.object, streamId: entityId, fields: Object.keys(edit.values), now: a.now,
    // A stream this write starts takes the row as it was, dated at the row's last change on the service's clock.
    ...(seed?.source.kind === "import" && seed.source.validFrom !== undefined ? { seedAt: seed.source.validFrom } : {}),
  });
  const replay = await replayOf(s, { orgId: a.orgId, object: a.object, streamId: entityId, key: a.key, values: edit.values });
  if (replay) return { ...replay, entityId };
  if (a.expect || a.expectedVersion !== undefined) {
    const now = await standing(s, a.orgId, a.object, entityId);
    const values: Record<string, unknown> = now?.values ?? { ...(a.snapshot ?? {}) };
    const version = now?.version ?? 0;
    if ((a.expectedVersion !== undefined && version !== a.expectedVersion) || (a.expect && !Object.entries(a.expect).every(([field, value]) => (values[field] ?? null) === value))) {
      return { result: { status: "conflict", streamId: entityId, version, expectedVersion: a.expectedVersion ?? version }, resolved: {}, rejected: [], entityId };
    }
  }
  // A lookup's email and verdict land together or not at all: an email another record took since checkPartyEdit refuses
  // the whole lookup, as a verdict about an address the record does not hold would mislead. A person's edit of other
  // fields leaves such an email out, and the rest still lands.
  // A field the workspace denies enrichment would be left out of the entry, landing the rest alone: refuse the lookup.
  const denied = a.found ? lookupDenied(a.object, edit.values, a.ownership) : [];
  if (denied.length) return { result: { status: "invalid", errors: denied }, resolved: {}, rejected: denied, entityId };
  if (a.found && typeof edit.values.email === "string") {
    const def = await s.defWith(a.orgId, a.object, {});
    const email = def.byApiName.get("email");
    const taken = email ? await checkUnique(s.objects, { orgId: a.orgId, def }, [{ fieldId: email.fieldId, value: edit.values.email }], entityId) : [];
    if (taken.length) return { result: { status: "invalid", errors: taken }, resolved: {}, rejected: taken, entityId };
  }
  const out = await writeParty(s, {
    orgId: a.orgId, object: a.object, streamId: entityId, now: a.now, values: edit.values, ...(a.evidence !== undefined ? { evidence: a.evidence } : {}),
    source: { personal: a.personal === true && !a.automation, ...(a.found ? { kind: "enrichment" as const, lookup: a.found, ...(a.automation ? { automation: a.automation } : {}) } : { kind: "user" as const }), userId: a.userId, key: a.key },
    ...(a.ownership ? { ownership: a.ownership } : {}), ...(validFromOf ? { validFromOf } : {}),
    seed: async () => seed ?? (a.identitySeed ? a.identitySeed(entityId) : null),
  });
  // An edited email or domain becomes this stream's identity through its unique claim (syncUniqueClaims in
  // lib/objects/write.ts), from the value the record resolves to, so a replayed older edit never restores one.
  return { ...out, entityId };
}

/** The register row a stream is linked to becomes one of its identities, so a read by the row's id finds the stream. */
async function identifyRow(s: PartyStores, orgId: string, object: PartyObject, streamId: string, recordId: string) {
  const provider = object === "account" ? ID.recordAccount : ID.recordContact;
  if ((await s.objects.findByExternalId(orgId, provider, recordId)) === null) await s.objects.addExternalId(orgId, streamId, provider, recordId);
}

/**
 * Fill an account's blanks from a free dataset (convex/companyFill.ts), each checked in this transaction: a field with
 * any value, one a person emptied, one the workspace keeps from lookups and one `may` refuses (`left`) stay as they are.
 * Nothing is written to a record that is archived, merged, or no longer the name and website the values were looked up by.
 */
export async function fillBlanks(s: PartyStores, a: {
  orgId: string; recordId: string; streamId?: string; snapshot?: RecordAccountSnapshot; name: string; domain: string;
  values: { industry?: string; country?: string; employees?: number }; evidence: string; dataset: string; now: number;
  /** Whether everyone the fill acts for may set `field` on this record; `owner` is the ledger's: null when it says nobody, undefined when it doesn't say. */
  may: (field: string, owner: string | null | undefined) => boolean;
}): Promise<{ filled: string[]; left: boolean }> {
  const none = { filled: [], left: false };
  const externalIds = accountExternalIds({ recordId: a.recordId, ...(a.snapshot ? { domain: a.snapshot.domain } : {}) });
  const known = a.streamId ?? await findEntity(s.facts, { orgId: a.orgId, projectionId: a.recordId, externalIds });
  const state = known ? await streamState(s.objects, known) : null;
  if (state === "tooLong" || (state && state.lifecycle.status !== "active")) return none;
  const now: Record<string, unknown> = state ? project(await s.defWith(a.orgId, "account", {}), state).values : { ...a.snapshot };
  // Null: some source says it has none. Undefined: no source says, and the register row stands.
  const says = (field: string) => (typeof now[field] === "string" ? now[field] : state?.fields[field]?.candidates.length ? null : undefined);
  const [name, domain, owner] = ["name", "domain", "ownerId"].map(says);
  // The ledger keeps a website as its source wrote it (https://www.acme.com/); the row it was looked up from holds the domain.
  if ((domain !== undefined && normalizeDomain(domain ?? "") !== normalizeDomain(a.domain)) || (name !== undefined && name?.trim() !== a.name.trim())) return none;
  const ownership = await s.ownership(a.orgId);
  const blank = Object.entries(a.values).filter(([field]) => {
    // A person's last word that it has none stands, even once a sync has repeated it.
    const said = (state?.fields[field]?.candidates ?? []).filter(isPersonFact).sort((x, y) => y.observedAt - x.observedAt)[0];
    return (now[field] ?? "") === "" && said?.value !== null && mayWrite("enrichment", field, ownership, "account");
  });
  const values = Object.fromEntries(blank.filter(([field]) => a.may(field, owner)));
  const left = Object.keys(values).length < blank.length;
  if (!Object.keys(values).length) return { filled: [], left };
  const streamId = known ?? await ensureEntity(s.facts, {
    orgId: a.orgId, entityType: "account", projectionTable: "recordAccounts", projectionId: a.recordId, externalIds, ...(a.snapshot ? { label: a.snapshot.name } : {}),
  });
  await identifyRow(s, a.orgId, "account", streamId, a.recordId);
  const seed = a.snapshot ? promotingSeed(recordSeed("account", a.snapshot), a.now) : null;
  const out = await writeParty(s, {
    orgId: a.orgId, object: "account", streamId, now: a.now, values, evidence: a.evidence, ownership,
    source: { kind: "enrichment", dataset: a.dataset, domain: a.domain }, seed: async () => seed,
  });
  return { filled: out.result.status === "applied" ? Object.keys(values) : [], left };
}

/**
 * A stream as it stands, read in the transaction that writes it: its hot row, else the fold of its entries. Null for
 * a stream with no entries. `resolved` names the fields some source has given a value, null included.
 */
export type Standing = { version: number; values: Record<string, unknown>; resolved: ReadonlySet<string> };

export async function standing(s: PartyStores, orgId: string, object: PartyObject, streamId: string): Promise<Standing | null> {
  if (!(await s.objects.readEntries(streamId, 0, 1)).length) return null;
  const state = (await s.objects.getHotRow(streamId)) ?? (await foldStream(s.objects, streamId));
  if (!state) return null;
  return {
    version: state.version, values: project(await s.defWith(orgId, object, {}), state).values,
    resolved: new Set(Object.entries(state.fields).filter(([, f]) => f.candidates.length).map(([field]) => field)),
  };
}

/**
 * The register row a worked record's edit is judged by (lib/access.ts requireRowAccess): its owner on the stream,
 * which the projector writes back to the row. Null when no source gave the stream an owner, since the row then keeps
 * an owner only the record service knows.
 */
export function ledgerOwnerRow(now: Standing | null): { ownerId?: string } | null {
  if (!now?.resolved.has("ownerId")) return null;
  const owner = now.values.ownerId;
  return typeof owner === "string" ? { ownerId: owner } : {};
}

/**
 * Whether a stream still holds `expect` (field to value, null for none): its projection when it has entries, else the
 * row it starts from (`snapshot`). A module's approved proposal is written only while the record holds what the
 * proposal read (CAS, docs/modules.md "Writes to Canon records").
 */
async function holds(s: PartyStores, orgId: string, object: PartyObject, streamId: string, expect: Readonly<Record<string, string | null>>, snapshot?: RecordAccountSnapshot | RecordContactSnapshot): Promise<boolean> {
  const values: Record<string, unknown> = (await standing(s, orgId, object, streamId))?.values ?? { ...(snapshot ?? {}) };
  return Object.entries(expect).every(([field, value]) => (values[field] ?? null) === value);
}

/**
 * Whether a register row holds `values` now (field to value, null for none): its stream (`streamId`, else the one its
 * record id names), or the row as it is (`snapshot`) when it has none. False for a row with neither.
 */
export async function recordHolds(s: PartyStores, a: {
  orgId: string; object: PartyObject; recordId: string; values: Readonly<Record<string, string | null>>;
  streamId?: string; snapshot?: RecordAccountSnapshot | RecordContactSnapshot;
}): Promise<boolean> {
  const streamId = a.streamId ?? await s.objects.findByExternalId(a.orgId, a.object === "account" ? ID.recordAccount : ID.recordContact, a.recordId);
  if (streamId !== null) return holds(s, a.orgId, a.object, streamId, a.values, a.snapshot);
  const row: Record<string, unknown> = { ...(a.snapshot ?? {}) };
  return a.snapshot !== undefined && Object.entries(a.values).every(([field, value]) => (row[field] ?? null) === value);
}

/** A register row as a write about it names it: its record id, the row as it is now, and the stream it is linked to, if any. */
export type RegisterRecordRef = {
  orgId: string; object: PartyObject; recordId: string; now: number;
  snapshot?: RecordAccountSnapshot | RecordContactSnapshot; streamId?: string; identitySeed?: (streamId: string) => Promise<PartySeed | null>;
};

/**
 * A register row's stream, found or created: a row nobody has worked is promoted onto the ledger, its stream
 * starting from `snapshot` as an import from the row, as a first edit promotes it (writeRecordEdit, promotingSeed).
 */
export async function promoteRecord(s: PartyStores, a: RegisterRecordRef): Promise<{ entityId: string; init: StreamInit }> {
  if (a.streamId) {
    const provider = a.object === "account" ? ID.recordAccount : ID.recordContact;
    if ((await s.objects.findByExternalId(a.orgId, provider, a.recordId)) === null) await s.objects.addExternalId(a.orgId, a.streamId, provider, a.recordId);
  }
  const target = recordEditTarget(a.object, a.recordId, {}, a.snapshot);
  const entityId = await ensureEntity(s.facts, {
    orgId: a.orgId, entityType: a.object, projectionTable: a.object === "account" ? "recordAccounts" : "recordContacts", projectionId: a.recordId,
    externalIds: target.identity.externalIds, ...(target.identity.label ? { label: target.identity.label } : {}),
  });
  // The row as read: only the fields it holds, dated no later than this write (promotingSeed).
  const seed = target.seed && promotingSeed(target.seed, a.now);
  const init = await ensurePartyStream(s, { orgId: a.orgId, object: a.object, streamId: entityId, now: a.now },
    async () => seed ?? (a.identitySeed ? a.identitySeed(entityId) : null));
  return { entityId, init };
}

/**
 * Delete or restore a register row (convex/records.ts bulkRegister). The row's
 * stream takes a `lifecycle` entry, which the projector writes back as the
 * row's `deletedAt`: the register list drops the row and the recycle bin lists
 * it. A row nobody has worked has no stream yet, so it is promoted first, as a
 * first edit promotes it (writeRecordEdit), starting from `snapshot`: its
 * stream then reads import from the row, delete, restore. `unchanged` when the
 * row is already in that state.
 */
export async function writeRecordLifecycle(
  s: PartyStores,
  a: {
    orgId: string; object: PartyObject; recordId: string; op: "delete" | "restore"; userId: string; now: number;
    snapshot?: RecordAccountSnapshot | RecordContactSnapshot; streamId?: string; identitySeed?: (streamId: string) => Promise<PartySeed | null>;
    /** The version the stream must be at, 0 for a row with no stream yet: checked before the row is promoted. */
    expectedVersion?: number;
  },
): Promise<{ result: SaveResult | { status: "deferred"; streamId: string }; entityId: string }> {
  if (a.expectedVersion !== undefined) {
    const found = a.streamId ?? await findEntity(s.facts, { orgId: a.orgId, projectionId: a.recordId, externalIds: recordEditTarget(a.object, a.recordId, {}, a.snapshot).identity.externalIds });
    const version = found ? (await standing(s, a.orgId, a.object, found))?.version ?? 0 : 0;
    if (version !== a.expectedVersion) return { result: { status: "conflict", streamId: found ?? "", version, expectedVersion: a.expectedVersion }, entityId: found ?? "" };
  }
  const { entityId, init } = await promoteRecord(s, a);
  // A history too large to convert in this transaction cannot take an entry: the row is left as it was.
  if (init.status === "deferred") return { result: { status: "deferred", streamId: entityId }, entityId };
  const result = await save(s.objects, {
    orgId: a.orgId, def: await s.defWith(a.orgId, a.object, {}), source: { kind: "user", ref: `user:${a.userId}` },
    actor: { kind: "user", id: a.userId }, now: a.now,
  }, { op: a.op, streamId: entityId });
  return { result, entityId };
}

/** An edit made on a condition (`expect`) the record no longer meets when the ledger writes: nothing was written. */
export class EditConflictError extends Error {
  constructor() { super("Changed since it was read; nothing was written"); this.name = "EditConflictError"; }
}

/** An edit sent with an `expectedVersion` the stream is not at: nothing was written. The record API answers it 409. */
export const versionConflict = (currentVersion: number, expectedVersion: number) =>
  new ConvexError({ code: "version_conflict", message: `The record is at version ${currentVersion}, not ${expectedVersion}`, currentVersion, expectedVersion });

/**
 * A patch split into what the ledger tracks and what the record service keeps. A ledger field `keptToo` names is in
 * both (a handed-over field the register still takes). A Salesforce sync names none: no mapping carries one.
 */
export function splitRecordPatch(object: PartyObject, patch: Readonly<RecordPatch>, keptToo: (field: string) => boolean = () => false): { ledger: RecordPatch; service: RecordPatch } {
  const ledger: RecordPatch = {};
  const service: RecordPatch = {};
  for (const [field, value] of Object.entries(patch)) {
    if (isLedgerEditField(object, field)) ledger[field] = value;
    if (!isLedgerEditField(object, field) || keptToo(field)) service[field] = value;
  }
  return { ledger, service };
}

/**
 * A contact's emailStatus on its stream: its value when some source resolved it, the kind of that source (`import` for
 * a copy from the register), and when the winning value became true.
 */
export function emailStatusOn(def: ResolvedObjectDef, state: FoldState): { value: FieldValue; resolved: boolean; source: string | null; at: number | null } {
  const row = project(def, state);
  const meta = row.meta.emailStatus;
  const fact = meta?.factId ? state.fields.emailStatus?.candidates.find((f) => f.factId === meta.factId) : undefined;
  return { value: row.values.emailStatus ?? null, resolved: Boolean(meta?.factId), source: meta?.sourceKind ?? null, at: fact ? fact.validFrom ?? fact.observedAt : null };
}

/** A stream as a read sees it: its hot row, else the fold of its entries. Null for a stream with no entries. */
export async function streamState(objects: ObjectReader, streamId: string): Promise<FoldState | "tooLong" | null> {
  try {
    return (await objects.getHotRow(streamId)) ?? (await foldStream(objects, streamId));
  } catch (e) {
    if (e instanceof StreamTooLongError) return "tooLong";
    throw e;
  }
}

/**
 * A worked contact's register emailStatus and when it last changed there (its `fieldUpdatedAt`, else the row's
 * `updatedAt`), on the record service's clock: the clock every emailStatus on a stream is dated by too.
 */
export type RegisterEmailStatus = { recordId: string; streamId: string; emailStatus: string | null; at: number };

/**
 * What one row came to. `held`: the stream's value is dated at or after the row's change, so it stays. `checked`: the
 * stream holds a lookup's verdict, which outranks any copy (lib/canon/policy.ts CHECK_VERDICT_POLICY), so a copy would
 * never win and could only hand the field to an older verdict; it is sampled, since a newer row value means a lookup
 * or edit whose ledger half failed, which its retry lands. `unknown`: a value the registry has no option for. `merged`, `noStream`, `tooLong` and `failed` are rows skipped and reported:
 * merged into another record since the row was read, no stream, a stream too long to fold in a transaction, or a row
 * whose transaction failed on its own.
 */
export type EmailStatusOutcome = "copied" | "same" | "held" | "checked" | "unknown" | "merged" | "noStream" | "tooLong" | "failed";

/**
 * Copy a worked contact's register emailStatus onto its stream (docs/object-contract.md W4 step 2), null included, as
 * an import dated at the register's last write of the field (`at`, 0 when it recorded none). A stream value a copy or
 * a seed gave, dated before that write, is older than the row, so the copy replaces it; one dated at or after it stays.
 * A lookup's verdict (CHECK_VERDICT_POLICY) and a person's value are never replaced: since W6 a person's write reaches
 * the ledger alone, dated on Convex's clock (handedOverDates), and the row's time is on the record service's, so their
 * times cannot order them (tests/partyLedger.properties.test.ts W6). A row that differs from such a value is reported by
 * the checker for a person to decide.
 */
export async function copyRegisterEmailStatus(
  s: PartyStores, a: { orgId: string; row: RegisterEmailStatus; now: number },
): Promise<EmailStatusOutcome> {
  const { row } = a;
  if (row.emailStatus !== null && !isEmailStatus(row.emailStatus)) return "unknown";
  const state = await streamState(s.objects, row.streamId);
  if (state === "tooLong") return "tooLong";
  if (!state) return "noStream";
  const on = emailStatusOn(await s.defWith(a.orgId, "contact", {}), state);
  if ((on.resolved ? on.value : null) === row.emailStatus) return "same";
  // A person's value is never a copy's to replace: since W6 their write reaches the ledger whole, dated on Convex's clock,
  // while the row's time is on the record service's, so no comparison of the two times can say which came first. A
  // register-only write that lost its ledger half before W6 stays as it is and the checker reports it (`differs`, its id
  // in `samples`) for a person to decide.
  if (on.resolved && (on.source === "user" || (on.at ?? 0) >= row.at)) return "held";
  if (state.fields.emailStatus?.candidates.some((f) => f.sourceKind === "enrichment")) return "checked";
  const out = await writeParty(s, {
    // Reasserted: a copy of a value an earlier copy said is a new fact dated at the row's change, not a confirmation of the old one.
    orgId: a.orgId, object: "contact", streamId: row.streamId, now: a.now, values: { emailStatus: row.emailStatus }, partial: true, reassert: true,
    source: { kind: "import", ref: `register:contact:${row.recordId}`, actorId: "record-service", validFrom: row.at },
  });
  return out.result.status === "applied" ? "copied" : out.result.status === "unchanged" ? "same" : "failed";
}

/**
 * A worked contact's stream against its register row: in step (`equal`); the register has a status and the stream none
 * (`missing`); both have one and they differ (`differs`); the stream has one and the register none (`extra`); or the
 * register's is no option of the field (`unknown`). The backfill repairs the first three unless a newer write holds.
 */
export type EmailStatusVerdict = "equal" | "missing" | "differs" | "extra" | "unknown";

export function emailStatusVerdict(def: ResolvedObjectDef, state: FoldState, register: string | null): { verdict: EmailStatusVerdict; ledger: string | null; source: string | null } {
  const on = emailStatusOn(def, state);
  const ledger = on.resolved && typeof on.value === "string" ? on.value : null;
  const verdict = ledger === register ? "equal"
    : register !== null && !isEmailStatus(register) ? "unknown"
      : register === null ? "extra" : ledger === null ? "missing" : "differs";
  return { verdict, ledger, source: on.source };
}

/**
 * What a contact's shown emailStatus is about, read from its own history: `fits` the address shown now, `stale` (given
 * for another address, before an address change cleared it), `none` (no status or no address shown, or an archived
 * contact), or `unknown` (the history does not say, so the status stays).
 */
export type StaleEmailStatus = "none" | "fits" | "stale" | "unknown" | "tooLong" | "noStream";

/**
 * Judge a contact's shown emailStatus (convex/records.ts checkStaleEmailStatus) by the entry that gave it: it is about
 * the email that entry named, else the one shown once it landed. Two kinds of entry carry a status given elsewhere:
 * - A copy of the register's row (`record:contact:`, `register:contact:`), whose status could outlive an address there
 *   too. One that names the row's email proves the status is not about an address given later. One of the status alone
 *   proves nothing: the row may have held an address the history did not.
 * - A merge's pick, another person's status about their address.
 */
async function judgeEmailStatus(objects: ObjectReader, def: ResolvedObjectDef, streamId: string): Promise<{ outcome: Exclude<StaleEmailStatus, "stale"> } | { outcome: "stale"; state: FoldState }> {
  const entries = await objects.readEntries(streamId, 0, WRITE_FOLD_CAP + 1);
  if (entries.length > WRITE_FOLD_CAP) return { outcome: "tooLong" };
  // Read before a clear writes it: the store replaces only a hot row it has read (convex/objects.ts putHotRow).
  const state = (await objects.getHotRow(streamId)) ?? foldAll(entries);
  if (!state) return { outcome: "noStream" };
  const shown = project(def, state);
  const address = addressOf(shown.values.email);
  const factId = shown.meta.emailStatus?.factId;
  if (state.lifecycle.status !== "active" || !factId || (shown.values.emailStatus ?? null) === null || address === null) return { outcome: "none" };
  let at: FoldState | null = null;
  for (const entry of entries) {
    at = fold(at, entry);
    const { body, source } = entry;
    if (body.kind !== "assert" || !body.assertions.some((_, i) => factIdOf(streamId, entry.version, i) === factId)) continue;
    const email = body.assertions.find((a) => a.fieldId === "email");
    const named = email && addressOf(email.value);
    if (source.kind === "import" && /^(record|register):contact:/.test(source.ref ?? "") && (named === undefined || named === address)) return { outcome: "unknown" };
    if (named === undefined && source.kind === "user" && source.ref?.includes(`:${streamId}:merge:`)) return { outcome: "stale", state };
    // With no email on the ledger yet, the register row may have held one the history never named.
    const given = named !== undefined ? named : at?.fields.email?.candidates.length ? addressOf(project(def, at).values.email) : undefined;
    return given === undefined ? { outcome: "unknown" } : given === address ? { outcome: "fits" } : { outcome: "stale", state };
  }
  return { outcome: "unknown" };
}

export const staleEmailStatus = async (objects: ObjectReader, def: ResolvedObjectDef, streamId: string): Promise<StaleEmailStatus> =>
  (await judgeEmailStatus(objects, def, streamId)).outcome;

/** Clear a contact's emailStatus where its history proves it stale, as an address change does now (lib/objects/write.ts). */
export async function clearStaleEmailStatus(s: PartyStores, a: { orgId: string; streamId: string; now: number }): Promise<StaleEmailStatus | "cleared"> {
  const def = await s.defWith(a.orgId, "contact", {});
  const found = await judgeEmailStatus(s.objects, def, a.streamId);
  if (found.outcome !== "stale") return found.outcome;
  await clearVerdict(s.objects, { orgId: a.orgId, def, now: a.now }, found.state, "canon:stale-email-status");
  return "cleared";
}

/**
 * A work-email lookup's answer (convex/records.ts findEmail) as an edit of the contact, found by `call`. `status`
 * is the verifier's verdict, when the lookup had one.
 */
export function foundEmailEdit<C extends FoundBy>(contactId: string, day: string, email: string | null, call: C, status?: EmailStatus): {
  patch: Record<string, string | number | null>; idempotencyKey: string; found: C;
} {
  return {
    patch: { ...(email ? { email } : {}), emailStatus: status ?? (email ? "found" : "not_found") },
    // The outcome is part of the key: a later lookup the same day that finds an email is a different edit, not a replay.
    idempotencyKey: `find-email:${contactId}:${day}:${email ?? "not_found"}`,
    found: call,
  };
}

export type PartyMismatch =
  | (FieldStateMismatch & { against: "fieldState" })
  /** The CRM row holds a value its own source record never asserted in the stream: the ledger missed a sync. */
  | { attribute: string; against: "crmRow"; ledger: FieldValue; other: FieldValue };

/**
 * The CP2a proof for one record: its projection against `canonFieldState`
 * for the fields the `facts` ledger tracks and, given a CRM mirror row, that
 * row against the latest values its own source record asserted. `overridden`
 * lists the fields where another source (a person, a peer CRM, an accepted
 * agent fact) wins over the CRM row; that is expected, not a mismatch.
 */
export function compareParty(
  def: ResolvedObjectDef,
  object: PartyObject,
  state: FoldState,
  projected: ProjectedRow,
  fieldStates: ReadonlyMap<string, FieldStateLike>,
  crm?: { sourceRef: string; values: PartyValues },
): { mismatches: PartyMismatch[]; overridden: string[] } {
  // A custom field missing from the definition still counts: its values would never reach the projection.
  const tracked = [...new Set([...CORE_ATTRIBUTES[object], ...fieldStates.keys(), ...Object.keys(projected.values)])]
    .filter((a) => isKnownAttribute(object, a));
  const mismatches: PartyMismatch[] = compareFieldStates(projected, fieldStates, tracked).map((m) => ({ ...m, against: "fieldState" as const }));
  const overridden: string[] = [];
  if (crm) {
    for (const [field, raw] of Object.entries(crm.values)) {
      const parsed = coerce(def, { [field]: raw }, { mode: "update", rules: "off" });
      const c = parsed.ok ? parsed.values[0] : undefined;
      if (!c) continue;
      const said = state.fields[c.fieldId]?.observed.find((o) => o.sourceRef === crm.sourceRef);
      const asserted = said ? said.value : null;
      if (!sameValue(asserted, c.value)) mismatches.push({ attribute: c.fieldId, against: "crmRow", ledger: asserted, other: c.value });
      else if (!sameValue(projected.values[c.fieldId] ?? null, c.value)) overridden.push(c.fieldId);
    }
  }
  return { mismatches, overridden };
}

/**
 * One CRM sync mutation's accounts or contacts (convex/hubspot.ts and
 * convex/salesforce.ts upsertAccounts, upsertContacts). Rows are visited in
 * order while `hasBudget` (the transaction's facts-read budget) holds; the
 * rows not reached are returned for the caller to resubmit. The first row is
 * always visited, so each resubmission makes progress.
 */
export async function syncPartyBatch<T>(rows: readonly T[], o: { hasBudget: () => boolean; visit: (row: T) => Promise<unknown> }): Promise<{ unprocessed: T[] }> {
  for (const [i, row] of rows.entries()) {
    if (i > 0 && !o.hasBudget()) return { unprocessed: rows.slice(i) };
    await o.visit(row);
  }
  return { unprocessed: [] };
}

/** What one row of a batch came to, with why when it did not land. */
export type RowOutcome = { recordId: string; outcome: string; detail?: string };

/**
 * Submit `rows` and resubmit what each call hands back. A call that fails is split in two until the row that fails is
 * alone, and that row is `failed` with its error: one row never stops a run.
 */
export async function resubmitSplitting<T extends { recordId: string }>(
  rows: readonly T[], submit: (rows: T[]) => Promise<{ outcomes: RowOutcome[]; unprocessed: T[] }>, out: RowOutcome[],
): Promise<void> {
  let left = [...rows];
  while (left.length) {
    let page;
    try { page = await submit(left); }
    catch (error) {
      if (left.length === 1) {
        out.push({ recordId: left[0].recordId, outcome: "failed", detail: error instanceof Error ? error.message.slice(0, 200) : String(error) });
        return;
      }
      const half = Math.ceil(left.length / 2);
      await resubmitSplitting(left.slice(0, half), submit, out);
      await resubmitSplitting(left.slice(half), submit, out);
      return;
    }
    out.push(...page.outcomes);
    left = page.unprocessed;
  }
}

/**
 * Submit `rows` to a sync or promotion mutation, then the rows it hands back,
 * until none are left (see syncPartyBatch). The first submission always runs,
 * even with no rows: a promotion writes its account whether it has people or not.
 */
export async function resubmitUnprocessed<T>(rows: readonly T[], submit: (rows: T[]) => Promise<T[]>): Promise<void> {
  let left = [...rows];
  do left = await submit(left);
  while (left.length);
}
