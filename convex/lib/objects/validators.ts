/**
 * Convex validators for the object layer's tables (docs/cp0-object-layer.md).
 * The shapes are owned by registry.ts and fold.ts; the type checks at the
 * bottom fail the build if a validator and its type drift apart.
 */
import { v, type Infer } from "convex/values";
import type { CustomObjectMeta, FieldValue, OrgObjectExtension, PicklistOption } from "./registry.ts";
import { BUILDER_TYPES } from "./fieldBuilder.ts";
import { OBJECT_ICONS } from "./registry.ts";
import { FORECAST_CATEGORIES } from "../pipelines.ts";
import { COMPUTED_TYPES, ROLLUP_FNS } from "./formula.ts";
import { listFilter } from "../../../modules/kernel/reportValidators.ts";
import { REPORT_BUCKETS } from "../../../modules/kernel/reportLanguage.ts";
import type { EntryActor, EntryBody, EntrySource, Fact, FieldFold, FieldMeta, Lifecycle, Watermark } from "./fold.ts";

const sourceKind = v.union(
  v.literal("user"), v.literal("salesforce"), v.literal("hubspot"), v.literal("import"),
  v.literal("call"), v.literal("email"), v.literal("linkedin"), v.literal("enrichment"), v.literal("pipeline"), v.literal("agent_run"), v.literal("canon_field"),
);

export const splitAllocation = v.object({ userId: v.string(), percentage: v.number(), kind: v.union(v.literal("revenue"), v.literal("overlay")) });
export const factValue = v.union(v.string(), v.number(), v.boolean(), v.null(), v.array(splitAllocation));
export const partyFieldValue = v.union(v.string(), v.number(), v.boolean(), v.null(), v.array(v.string()));
export const fieldValue = v.union(factValue, v.array(v.string()));

export const picklistOption = v.object({ value: v.string(), label: v.string(), active: v.boolean(), color: v.optional(v.string()),
  removedFromPipeline: v.optional(v.boolean()),
  outcome: v.optional(v.object({ probability: v.number(), forecastCategory: v.union(...FORECAST_CATEGORIES.map((c) => v.literal(c))) })) });

/** A custom field's rule (lib/objects/rules.ts). */
export const fieldRule = v.union(
  v.object({ kind: v.literal("pattern"), pattern: v.string(), message: v.string() }),
  v.object({ kind: v.literal("min"), value: v.number(), message: v.optional(v.string()) }),
  v.object({ kind: v.literal("max"), value: v.number(), message: v.optional(v.string()) }),
  v.object({ kind: v.literal("maxLength"), value: v.number(), message: v.optional(v.string()) }),
  v.object({ kind: v.literal("date"), when: v.union(v.literal("notPast"), v.literal("notFuture")), message: v.optional(v.string()) }),
  v.object({ kind: v.literal("oneOf"), values: v.array(v.string()), message: v.optional(v.string()) }),
);

/** A formula or rollup field's value type, and a rollup's source (lib/objects/formula.ts). */
export const computedType = v.union(...COMPUTED_TYPES.map((t) => v.literal(t)));
export const rollupDef = v.object({ object: v.string(), via: v.string(), fn: v.union(...ROLLUP_FNS.map((f) => v.literal(f))), field: v.optional(v.string()) });

const fieldCommon = {
  fieldId: v.string(),
  apiName: v.string(),
  label: v.string(),
  required: v.optional(v.boolean()),
  rules: v.optional(v.array(fieldRule)),
  unique: v.optional(v.boolean()),
  uniqueClaiming: v.optional(v.number()),
  hidden: v.optional(v.boolean()),
  multiline: v.optional(v.boolean()),
  archivedAt: v.optional(v.number()),
};

export const customField = v.union(
  v.object({
    ...fieldCommon,
    type: v.union(
      v.literal("text"), v.literal("number"), v.literal("currency"), v.literal("date"), v.literal("datetime"), v.literal("checkbox"), v.literal("user"),
      v.literal("emails"), v.literal("phones"), v.literal("links"), v.literal("splits"),
    ),
  }),
  v.object({ ...fieldCommon, type: v.union(v.literal("picklist"), v.literal("multipicklist")), options: v.array(picklistOption) }),
  v.object({ ...fieldCommon, type: v.literal("lookup"), lookupTo: v.string() }),
  v.object({ ...fieldCommon, type: v.literal("formula"), formula: v.string(), returns: computedType, rollup: v.optional(rollupDef) }),
);

/** A standard object's own name in an org (registry.ts ObjectLabels). */
export const objectLabels = v.object({ label: v.string(), pluralLabel: v.string() });

/** A custom object's own definition on its `objectDefs` row (registry.ts CustomObjectMeta). */
export const customObjectMeta = v.object({
  label: v.string(), pluralLabel: v.string(), icon: v.string(), titleField: v.string(), archivedAt: v.optional(v.number()),
});

export const entrySource = v.object({ kind: sourceKind, ref: v.string() });
export const entryActor = v.union(
  v.object({ kind: v.union(v.literal("user"), v.literal("agent"), v.literal("integration"), v.literal("rule")), id: v.string() }),
  v.object({ kind: v.literal("unrecorded") }),
);

const assertion = v.object({
  fieldId: v.string(),
  value: fieldValue,
  validFrom: v.optional(v.number()),
  confidence: v.optional(v.number()),
  evidence: v.optional(v.string()),
});

export const fact = v.object({
  factId: v.string(),
  fieldId: v.string(),
  value: fieldValue,
  sourceKind,
  sourceRef: v.string(),
  observedAt: v.number(),
  validFrom: v.optional(v.number()),
  confidence: v.number(),
  evidence: v.optional(v.string()),
});

const observation = v.object({ sourceKind, sourceRef: v.string(), value: fieldValue, evidence: v.optional(v.string()) });

export const fieldFold = v.object({ candidates: v.array(fact), pending: v.array(fact), observed: v.array(observation) });

const mergedRecord = v.object({
  streamId: v.string(), recordId: v.string(), title: v.string(),
  values: v.array(v.object({ fieldId: v.string(), value: fieldValue, sourceKind: v.union(sourceKind, v.null()) })),
});

export const entryBody = v.union(
  v.object({ kind: v.literal("assert"), status: v.union(v.literal("accepted"), v.literal("proposed")), assertions: v.array(assertion), createdAt: v.optional(v.number()), partial: v.optional(v.literal(true)), sent: v.optional(v.literal(true)) }),
  v.object({ kind: v.literal("decide"), decisions: v.array(v.object({ fact, status: v.union(v.literal("accepted"), v.literal("rejected")) })) }),
  v.object({ kind: v.literal("lifecycle"), op: v.literal("create"), createdAt: v.optional(v.number()) }),
  v.object({ kind: v.literal("lifecycle"), op: v.union(v.literal("delete"), v.literal("restore"), v.literal("erase")) }),
  v.object({ kind: v.literal("lifecycle"), op: v.literal("merge"), into: v.string() }),
  v.object({ kind: v.literal("lifecycle"), op: v.literal("absorb"), mergeId: v.string(), from: v.array(mergedRecord) }),
  v.object({ kind: v.literal("confirm"), fieldIds: v.array(v.string()), validFrom: v.optional(v.number()), createdAt: v.optional(v.number()), sent: v.optional(v.literal(true)) }),
  v.object({ kind: v.literal("revert"), mergeId: v.string(), fields: v.array(v.object({ fieldId: v.string(), fold: v.union(fieldFold, v.null()) })) }),
);

export const listSort = v.object({ field: v.string(), dir: v.union(v.literal("asc"), v.literal("desc")) });

/** What a view groups by (lib/objects/views.ts ViewGroup): a field, and a date's bucket in the report language. */
export const viewGroup = v.object({ field: v.string(), bucket: v.optional(v.union(...REPORT_BUCKETS.map((b) => v.literal(b)))) });

/** A saved list view: what it filters, sorts and groups by, which columns it shows, and whether it is a table or a board. */
export const viewSpec = v.object({
  filter: v.array(listFilter),
  sort: v.optional(listSort),
  columns: v.array(v.string()),
  layout: v.union(v.literal("table"), v.literal("board"), v.literal("calendar")),
  /** A board's column field from before `group`: a picklist apiName, read only when `group` is absent. */
  groupBy: v.optional(v.string()),
  /** A table's groups, or a board's columns (a picklist, user or yes/no field, no bucket). */
  group: v.optional(viewGroup),
  /** A calendar's date or date-time field (lib/objects/calendar.ts). */
  calendar: v.optional(v.object({ field: v.string() })),
});

export type ViewSpec = Infer<typeof viewSpec>;

export const watermark = v.object({ sourceKind, sourceRef: v.string(), validFrom: v.number() });

export const lifecycle = v.union(
  v.object({ status: v.literal("active") }),
  v.object({ status: v.literal("deleted"), at: v.number() }),
  v.object({ status: v.literal("merged"), at: v.number(), into: v.string() }),
  v.object({ status: v.literal("erased"), at: v.number() }),
);

export const fieldMeta = v.object({
  state: v.union(v.literal("resolved"), v.literal("contested"), v.literal("empty")),
  factId: v.union(v.string(), v.null()),
  sourceKind: v.union(sourceKind, v.null()),
});

// Each line fails to compile when a validator and its domain type disagree, in either direction.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** A domain type as a document stores it: brands dropped, arrays mutable. */
export type Stored<T> = T extends string & { readonly __brand: string } ? string
  : T extends readonly (infer U)[] ? Stored<U>[]
  : T extends object ? { -readonly [K in keyof T]: Stored<T[K]> }
  : T;
const sameShape = <T extends true>(): T | undefined => undefined;
sameShape<Same<Infer<typeof fieldValue>, Stored<FieldValue>>>();
sameShape<Same<Infer<typeof picklistOption>, Stored<PicklistOption>>>();
sameShape<Same<Infer<typeof entrySource>, Stored<EntrySource>>>();
sameShape<Same<Infer<typeof entryActor>, Stored<EntryActor>>>();
sameShape<Same<Infer<typeof lifecycle>, Stored<Lifecycle>>>();
sameShape<Same<Infer<typeof fieldMeta>, Stored<FieldMeta>>>();
sameShape<Same<Infer<typeof fact>, Stored<Fact>>>();
sameShape<Same<Infer<typeof entryBody>, Stored<EntryBody>>>();
sameShape<Same<Infer<typeof fieldFold>, Stored<FieldFold>>>();
sameShape<Same<Infer<typeof watermark>, Stored<Watermark>>>();
sameShape<Same<Infer<typeof customObjectMeta>, Stored<CustomObjectMeta>>>();
sameShape<Same<Infer<typeof customField>,Stored<OrgObjectExtension["customFields"][number]>>>();

/** Read a stored shape back as its domain type; the checks above prove they differ only in brands and readonly. */
export const fromStored = <T>(value: Stored<T>): T => value as unknown as T;
export const toStored = <T>(value: T): Stored<T> => value as unknown as Stored<T>;

export const computeSpec = v.object({ formula: v.string(), returns: v.optional(computedType), rollup: v.optional(rollupDef) });
export const optionEdit = v.object({ value: v.optional(v.string()), label: v.string(), color: v.optional(v.string()), active: v.optional(v.boolean()) });

export const dataModelCreateFieldArgs = {
  object: v.string(),
  label: v.string(),
  type: v.union(...BUILDER_TYPES.map((t) => v.literal(t))),
  options: v.optional(v.array(optionEdit)),
  lookupTo: v.optional(v.string()),
  compute: v.optional(computeSpec),
  /** A text field that holds prose (long text). */
  multiline: v.optional(v.boolean()),
};
export const dataModelUpdateFieldDefArgs = {
  object: v.string(),
  fieldId: v.string(),
  label: v.optional(v.string()),
  hidden: v.optional(v.boolean()),
  options: v.optional(v.array(optionEdit)),
  required: v.optional(v.boolean()),
  rules: v.optional(v.array(fieldRule)),
  compute: v.optional(computeSpec),
  /** Turning it on checks every record for duplicates in the background (uniqueFields.ts); off releases the claims. */
  unique: v.optional(v.boolean()),
  multiline: v.optional(v.boolean()),
};
export const dataModelSetArchivedArgs = { object: v.string(), fieldId: v.string(), archived: v.boolean() };
export const dataModelRelabelArgs = { object: v.string(), label: v.string(), pluralLabel: v.string() };
export const customObjectsCreateArgs = { label: v.string(), pluralLabel: v.string(), icon: v.union(...OBJECT_ICONS.map((i) => v.literal(i))), titleLabel: v.string() };
export const customObjectsEditArgs = { apiName: v.string(), label: v.optional(v.string()), pluralLabel: v.optional(v.string()), icon: v.optional(v.union(...OBJECT_ICONS.map((i) => v.literal(i)))) };
export const customObjectsSetArchivedArgs = { apiName: v.string(), archived: v.boolean() };
export const pipelinesSaveArgs = {
  removedStages: v.optional(v.array(v.string())),
  pipelineId: v.union(v.id("dealPipelines"), v.literal("default"), v.null()),
  name: v.string(),
  stages: v.array(v.object({ value: v.union(v.string(), v.null()), label: v.string(), probability: v.number(), forecastCategory: v.union(...FORECAST_CATEGORIES.map((c) => v.literal(c))) })),
};

export const dataModelChangeKind = v.union(...([
  "object_created", "object_edited", "object_archived", "object_restored", "object_relabeled",
  "field_created", "field_updated", "field_archived", "field_restored", "pipeline_saved",
] as const).map((k) => v.literal(k)));

export const relatedCondition = v.union(
  v.object({ path: v.literal("company"), filter: v.array(listFilter) }),
  v.object({ path: v.literal("company.deals"), has: v.union(v.literal("some"), v.literal("none")), filter: v.array(listFilter) }),
);
export type RelatedCondition = Infer<typeof relatedCondition>;

/** A record-service account row as a ledger stream starts from it (lib/canon/partyLedger.ts RecordAccountSnapshot). */
export const accountSnapshot = v.object({
  id: v.string(), domain: v.string(), name: v.string(), updatedAt: v.number(),
  industry: v.optional(v.string()), employees: v.optional(v.number()), country: v.optional(v.string()),
  linkedinUrl: v.optional(v.string()), status: v.optional(v.string()), ownerId: v.optional(v.string()), phone: v.optional(v.string()),
});
/** A record-service contact row as a ledger stream starts from it (lib/canon/partyLedger.ts RecordContactSnapshot). */
export const contactSnapshot = v.object({
  id: v.string(), fullName: v.string(), updatedAt: v.number(),
  email: v.optional(v.string()), title: v.optional(v.string()), linkedinUrl: v.optional(v.string()), emailStatus: v.optional(v.string()), phone: v.optional(v.string()),
});
/** A register row an action read for a write about its record (lib/canon/partyLedger.ts RegisterRead). */
export const registerRead = v.object({
  stream: v.optional(v.string()),
  ownerId: v.optional(v.string()),
  snapshot: v.optional(v.union(accountSnapshot, contactSnapshot)),
});
