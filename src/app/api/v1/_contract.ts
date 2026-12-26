/**
 * The record API's request and response shapes, declared once. The routes
 * parse with these schemas and the OpenAPI document (_openapi.ts) is built
 * from them, with each object's `values` from its registry fields. A shape
 * changed here changes both; a route that answers something else fails
 * tests/recordApiConformance.test.ts.
 */
import { z } from "zod";
import { AGENT_SOURCES } from "../../../../convex/lib/canon/gate.ts";
import { JOB_KINDS } from "../../../../convex/lib/objects/methods.ts";
import { DEAL_ROLES } from "../../../../convex/lib/objects/registry.ts";
import { CHANGES_DEFAULT, CHANGES_MAX } from "../../../../convex/lib/recordChanges.ts";
import { RECORD_EVENTS } from "../../../../convex/lib/recordWebhooks.ts";
import { LIST_LIMIT_MAX } from "../../../../convex/lib/objects/listSpec.ts";
import { FILTER_OPS, REPORT_BUCKETS } from "../../../../modules/kernel/reportLanguage.ts";
import { V1_ERROR_CODES, V1Error, type V1ErrorCode } from "./_lib.ts";

/** The API's own version (`info.version`): the major is the path's (`/api/v1`). Bump the minor for a new stable operation or field. */
export const API_VERSION = "1.4.0";

// ---- query strings ----

/** One query-string parameter: its value as text, the pattern it must match, and what a caller is told when it does not. */
export type QueryParam = { name: string; schema: z.ZodString | z.ZodEnum; message: string; description: string; required?: boolean; repeat?: boolean };

const opPattern = FILTER_OPS.join("|");
const FILTER: QueryParam = {
  name: "filter", repeat: true, schema: z.string().regex(new RegExp(`^[^:]+:(${opPattern})(:[\\s\\S]*)?$`)),
  message: `filter must be field:op:value with op one of ${FILTER_OPS.join(", ")}`,
  description: "`field:op:value`, repeated to combine with AND. A list value (`in`, `hasAny`, `hasAll`) is comma-separated; `empty` and `notEmpty` take no value. Number, currency and checkbox fields take a number or true/false.",
};

export const LIST_QUERY: readonly QueryParam[] = [
  FILTER,
  { name: "sort", schema: z.string().regex(/^[^:]+(:(asc|desc)(:.*)?)?$/), message: "sort must be field or field:asc|desc", description: "`field` or `field:asc|desc` (ascending by default)." },
  { name: "limit", schema: z.string().regex(/^\d+$/), message: "limit must be a whole number", description: `Records per page, 1 to ${LIST_LIMIT_MAX}.` },
  { name: "cursor", schema: z.string(), message: "cursor must be text", description: "The `nextCursor` of the previous page." },
  { name: "deleted", schema: z.enum(["true", "false"]), message: "deleted must be true or false", description: "`true` lists archived records instead." },
];

export const GROUP_QUERY: readonly QueryParam[] = [
  { name: "field", required: true, schema: z.string().min(1), message: "field is required: the field to group by", description: "The apiName of a picklist, owner, lookup, yes/no or date field." },
  { name: "bucket", schema: z.enum(REPORT_BUCKETS), message: `bucket must be one of ${REPORT_BUCKETS.join(", ")}`, description: "How a date groups; `month` by default. Date-times bucket by UTC day." },
  FILTER,
];

export const VERSION_QUERY: readonly QueryParam[] = [
  { name: "expectedVersion", schema: z.string().regex(/^\d+$/), message: "expectedVersion must be a non-negative integer", description: "Fail with 409 instead of acting when the record has moved past this version." },
];

export const CHANGES_QUERY: readonly QueryParam[] = [
  { name: "cursor", schema: z.string().min(1), message: "cursor must be the cursor of an earlier answer", description: "The `cursor` of the previous answer. Without one the feed starts from now." },
  { name: "from", schema: z.enum(["start"]), message: "from must be start", description: "Without a cursor: `start` reads the whole history." },
  { name: "limit", schema: z.string().regex(/^\d+$/), message: "limit must be a whole number", description: `Changes read per page, 1 to ${CHANGES_MAX}; ${CHANGES_DEFAULT} by default.` },
  { name: "objects", schema: z.string().min(1), message: "objects must be comma-separated object names", description: "Only these objects, comma-separated." },
  { name: "events", schema: z.string().min(1), message: `events must be comma-separated: ${RECORD_EVENTS.join(", ")}`, description: `Only these events, comma-separated: ${RECORD_EVENTS.map((e) => `\`${e}\``).join(", ")}.` },
];

/** The values of `params` named in `spec`, each checked against its pattern; an unknown name is refused when `strict`. */
export function readQuery(spec: readonly QueryParam[], params: URLSearchParams, strict = true): void {
  for (const key of params.keys()) if (strict && !spec.some((p) => p.name === key)) throw new V1Error("invalid_request", `Unknown query parameter ${key}`);
  for (const p of spec) {
    const values = params.getAll(p.name);
    if (p.required && !values.length) throw new V1Error("invalid_request", p.message);
    if (values.some((v) => !p.schema.safeParse(v).success)) throw new V1Error("invalid_request", p.message);
  }
}

// ---- request bodies ----

export const SOURCES = ["user", ...AGENT_SOURCES] as const;

/**
 * A record write. `values` is checked here only as values (scalars, string lists, credit splits); the object's own
 * fields check each one (registry `coerce`), and the document describes them per object.
 */
export const WriteBody = z.object({
  values: z.record(z.string(), z.unknown()).optional(),
  expectedVersion: z.number().int().min(0).optional(),
  source: z.enum(SOURCES).optional(),
  evidence: z.string().optional(),
  confidence: z.number().min(0).max(1).optional(),
});

export const WRITE_MESSAGES: Record<string, string> = {
  "": "Send a JSON object body",
  values: "values must map field apiNames to scalar values, string lists or valid credit splits",
  expectedVersion: "expectedVersion must be a non-negative integer",
  source: `source must be one of ${SOURCES.join(", ")}`,
  evidence: "evidence must be text",
  confidence: "confidence must be a number from 0 to 1",
};

const ids = z.array(z.string());
const MERGE_OBJECTS = ["account", "contact"] as const;
export const ACTIVITY_OBJECTS = ["note", "task", "call", "meeting"] as const;
export const TIMELINE_OBJECTS = ["account", "contact", "deal"] as const;

export const DismissBody = z.object({ ids: ids.describe("2 to 50 record ids that are not duplicates") });
export const MergePreviewBody = z.object({ ids });
export const MergeBody = z.object({
  survivorId: z.string(),
  loserIds: ids,
  picks: z.record(z.string(), z.string()).optional().describe("Field apiName to the id of the record whose value survives; an unnamed field keeps the survivor's"),
});
const link = { contactId: z.string(), accountId: z.string() };
export const AssociationBody = z.discriminatedUnion("op", [
  z.object({ op: z.literal("link"), ...link, primary: z.boolean().optional() }),
  z.object({ op: z.literal("unlink"), ...link }),
  z.object({ op: z.literal("make_primary"), ...link }),
  z.object({ op: z.literal("set_parent"), accountId: z.string(), parentId: z.string().nullable().optional().describe("null or absent removes the parent") }),
]);
export const DealRoleBody = z.object({ contactId: z.string(), role: z.enum(DEAL_ROLES), reason: z.string().optional() });
export const ActivityBody = z.object({
  object: z.enum(ACTIVITY_OBJECTS),
  values: z.record(z.string(), z.unknown()).optional().describe("The activity's field values by apiName"),
  targets: z.array(z.object({ object: z.enum(TIMELINE_OBJECTS), id: z.string() })).optional(),
});
/** A method call (docs/object-contract.md): the method's arguments, and a key that makes a retried create safe. */
export const MethodCallBody = z.object({
  ids: z.array(z.string().min(1)).min(1).max(100).optional().describe("The records a method on several records runs on; send none to a method on the object"),
  args: z.record(z.string(), z.unknown()).optional().describe("The method's arguments: GET /api/v1/objects gives each method's `args` schema"),
  idempotencyKey: z.string().min(1).max(200).optional().describe("Or the Idempotency-Key header; when both are sent they must match"),
});
export const SALESFORCE_OBJECTS = ["Account", "Contact", "Lead", "Opportunity", "Task", "Event", "Note", "ContentDocument"] as const;
export const SpotCheckBody = z.object({ object: z.enum(SALESFORCE_OBJECTS), sfIds: z.array(z.string()) });

/**
 * A relationship write's body, parsed: a body that is not an object, or names no known `op`, is a 400; a field of the
 * wrong type is a 422 naming it, as the Convex validator behind the route answers.
 */
export function parseBody<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new V1Error("invalid_request", "The body must be a JSON object");
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const field = issue.path.join(".");
  if (field === "op") throw new V1Error("invalid_request", "op must be one of link, unlink, make_primary, set_parent");
  const message = issue.code === "invalid_value" ? `${field} must be one of ${issue.values.join(", ")}`
    : issue.code === "invalid_type" && issue.input === undefined ? `${field} is required`
      : issue.code === "invalid_type" ? `${field} must be ${issue.expected === "array" ? "a list" : issue.expected}` : `${field}: ${issue.message}`;
  throw new V1Error("validation_failed", "Some values were rejected", { errors: [{ field, message }] });
}

// ---- responses ----

const FieldValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string()), z.array(z.object({ userId: z.string(), percentage: z.number(), kind: z.enum(["revenue", "overlay"]) }))]);

/** A record as the API returns it. `values` is keyed by field apiName; the document gives each object's fields. */
export const ApiRecordSchema = z.object({
  id: z.string().describe("A company's or person's register id (acc_…, con_…), else the record's stream id"),
  object: z.string(),
  version: z.number().int(),
  status: z.enum(["active", "deleted", "merged"]),
  title: z.string(),
  values: z.record(z.string(), FieldValue),
  createdAt: z.number().int().describe("Epoch milliseconds"),
  updatedAt: z.number().int().describe("Epoch milliseconds"),
  deletedAt: z.number().int().nullable().describe("When it was archived, epoch milliseconds"),
});
export type ApiRecord = z.infer<typeof ApiRecordSchema>;

export const ListPage = z.object({ data: z.array(ApiRecordSchema), nextCursor: z.string().nullable(), total: z.number().int() });
export const RecordBody = z.object({ data: ApiRecordSchema });
export const WriteResult = z.object({
  status: z.enum(["applied", "proposed", "unchanged"]).describe("`proposed`: held for a reviewer (202); nothing changed yet"),
  id: z.string(),
  version: z.number().int().optional(),
  data: ApiRecordSchema.optional().describe("The record after the write; absent for a proposal"),
});
export const GroupsBody = z.object({
  data: z.array(z.object({ key: z.union([z.string(), z.number(), z.boolean(), z.null()]).describe("null holds the records with no value"), count: z.number().int(), sum: z.number().nullable() })),
  rows: z.number().int(),
  sum: z.number().nullable().describe("Deal amounts in cents when all priced deals have one visible currency. Null for missing, mixed, hidden or incomplete totals."),
  summed: z.string().nullable(),
  truncated: z.boolean().describe("More than 100 groups matched"),
});
/** What a method declares (convex/lib/objects/methods.ts), and whether the caller's role may run it. */
const MethodSchema = z.object({
  source: z.enum(["core", "module", "rule", "api"]).optional(),
  ruleId: z.string().optional(),
  apiSourceId: z.string().optional(),
  name: z.string(),
  label: z.string(),
  description: z.string(),
  target: z.enum(["record", "records", "object"]).describe("`record` runs on one record: POST /records/<object>/<id>/methods/<name>"),
  kind: z.enum(["read", "write"]),
  latency: z.enum(["sync", "job"]).describe("`job` answers 202 with a job to read at GET /jobs/<kind>/<id>, or 200 `done` when it finished inside the call"),
  risk: z.enum(["read", "write", "dangerous"]).describe("A held method answers 202 pending. Confirm it through POST /tools/canon_approvals."),
  heldAs: z.string().optional().describe("The older MCP action whose approval setting also holds this method"),
  agent: z.enum(["allowed", "human"]),
  reason: z.string().optional(),
  cost: z.string().optional().describe("What a call spends"),
  stability: z.enum(["preview", "stable"]),
  since: z.string(),
  allowed: z.boolean().describe("Whether the caller's role may run it; a record can still refuse a call (not the owner, not visible)"),
  args: z.record(z.string(), z.unknown()).describe("The arguments as a JSON Schema 2020-12 document"),
});

/** `GET /objects`: each object the caller reads, its fields as their role sees them, and the verbs they may use. */
export const ObjectsBody = z.object({
  data: z.array(z.object({
    object: z.string().describe("The apiName the record routes take"),
    label: z.string(),
    pluralLabel: z.string(),
    kind: z.enum(["standard", "custom"]),
    writable: z.boolean(),
    canCreate: z.boolean(),
    canDelete: z.boolean(),
    fields: z.array(z.object({
      apiName: z.string(),
      label: z.string(),
      type: z.string().describe("text, number, currency, date, datetime, checkbox, picklist, multipicklist, lookup, user, emails, phones, links, splits or formula"),
      required: z.boolean(),
      unique: z.boolean().describe("No two records may hold one value (a list field's items each count)"),
      readOnly: z.boolean(),
      options: z.array(z.object({ value: z.string(), label: z.string(), active: z.boolean() })).optional(),
      lookupTo: z.string().optional(),
    })),
    methods: z.array(MethodSchema).describe("What its records can do beyond a field update (preview)"),
  })),
});

export const ChangesBody = z.object({
  data: z.array(z.object({
    event: z.enum(RECORD_EVENTS),
    object: z.string(),
    id: z.string().describe("The id the record routes take, for an object they serve: a link (`association`) and an archived custom object have none"),
    changedFields: z.array(z.string()),
    values: z.record(z.string(), z.unknown()).describe("The new value of each changed field; empty for a delete or restore"),
    version: z.number().describe("The record's version after the change. Order one record's changes by it"),
    at: z.string(),
    seq: z.number(),
    shard: z.number(),
    eventId: z.string().describe("Unique in the workspace, and the same as the record webhook's"),
    by: z.record(z.string(), z.unknown()).describe("Who made the change: a user, an agent, a connector or Canon"),
    via: z.string().optional().describe("The agent connection it was made through"),
    mine: z.boolean().describe("Made by the caller, through the agent connection that is reading"),
  })),
  cursor: z.string().describe("Pass it back to read what happens next. Keep it even when `data` is empty"),
  hasMore: z.boolean().describe("More changes are ready now. A page can be empty while this is true"),
});

/** A relationship route's answer: `data` is what the Convex function behind it returns. */
export const DataBody = z.object({ data: z.unknown() });

const MethodTarget = z.string().optional().describe("The record the method ran on; absent for a method on several records or on the object");
/** A method's answer: 200 `applied`, `unchanged` or `done`, 201 `applied` with the record it `created`, 202 `started` with its job. */
const Started = z.object({ status: z.literal("started"), id: MethodTarget, job: z.object({ id: z.string(), kind: z.enum(JOB_KINDS) }).describe("Read it at GET /jobs/<kind>/<id>") });
export const MethodAnswer = z.union([
  z.object({ status: z.enum(["applied", "unchanged"]), id: MethodTarget, version: z.number().int().optional().describe("The record's version after a method that writes the record itself"), created: z.object({ object: z.string(), id: z.string() }).optional().describe("The record the method made (201)"), value: z.unknown().optional().describe("What a write answers beyond the record, such as a merge's mergeId") }),
  Started,
  z.object({ status: z.literal("done"), id: MethodTarget, value: z.unknown().describe("The method's result, or what a read method read") }),
]);

export const JobBody = z.object({
  data: z.object({
    kind: z.enum(JOB_KINDS),
    id: z.string(),
    state: z.enum(["running", "done", "failed"]),
    detail: z.string().optional().describe("The run's notes, or why it failed"),
    result: z.record(z.string(), z.unknown()).describe("What the job has kept so far; its shape depends on `kind`"),
  }),
});

export const Pending = z.object({
  status: z.literal("pending"), pendingActionId: z.string(), mode: z.enum(["agent", "browser"]),
  next: z.string().describe("How to approve and confirm this stored call once through POST /tools/canon_approvals"),
});
export const MethodAccepted = z.union([Started, Pending]);
const Risk = z.enum(["read", "write", "dangerous"]);
const Tool = z.object({
  name: z.string(), title: z.string(), description: z.string(), risk: Risk, actionRisks: z.record(z.string(), Risk).optional(),
});
const Schema = z.record(z.string(), z.unknown());
const ToolDetail = Tool.extend({
  inputSchema: Schema, actions: z.record(z.string(), z.object({ risk: Risk, inputSchema: Schema, description: z.string().optional() })).optional(),
});

export const ErrorBody = z.object({
  error: z.object({
    code: z.enum(V1_ERROR_CODES),
    message: z.string(),
    errors: z.array(z.object({ field: z.string(), message: z.string() })).optional().describe("422: each rejected field and what it takes"),
    value: z.unknown().optional().describe("tool_refused carries the tool's answer. The call may have had side effects."),
    url: z.string().optional().describe("Where to connect an external account"),
    currentVersion: z.number().int().optional(),
    expectedVersion: z.number().int().optional(),
    current: z.unknown().optional().describe("409 from a method: what is current now, such as a deal's line items and their versions"),
    requestId: z.string().optional().describe("Quote it when reporting an internal error"),
    approval: z.enum(["agent", "elicitation", "browser"]).optional().describe("Approval mode for a compatibility client that cannot accept a pending response"),
    tool: z.string().optional().describe("The held MCP tool"),
    action: z.string().optional().describe("The held MCP tool's action"),
  }),
});

// ---- operations ----

export type Stability = "stable" | "preview";

/** Which objects a per-object operation exists for, by what `objects.describe` says the caller may do. */
export type ObjectGate = "all" | "create" | "edit" | "delete" | "merge" | "timeline" | "recordMethods" | "objectMethods";

/**
 * One operation: its route (the folder under src/app/api/v1, Next's `[param]` form), method and shapes. `object` ops
 * are listed once per object; their `values` come from that object's fields. `stability` follows docs/record-api.md:
 * `stable` for what it documents, `preview` for the rest. `since` is the day it shipped.
 */
export type Operation = {
  id: string;
  route: string;
  method: "get" | "post" | "patch" | "delete";
  summary: string;
  stability: Stability;
  since: string;
  /** Present for an operation listed per object. */
  object?: ObjectGate;
  query?: readonly QueryParam[];
  /** A body schema, or the record write named. */
  body?: z.ZodType | "create" | "update";
  headers?: readonly { name: string; description: string }[];
  /** Status to answer: a schema, or the record answer named, which the document types per object. */
  responses: Readonly<Record<number, z.ZodType | "record" | "list" | "write">>;
  errors: readonly V1ErrorCode[];
  /** Parts not described yet, and why: the document marks them `x-canon-undescribed` instead of guessing. */
  undescribed?: string;
  /** Another bearer than the API token. */
  security?: "exportKey" | "importKey";
  /** The values a path parameter takes, where they are fixed. */
  params?: Readonly<Record<string, readonly string[]>>;
  /** What a 202 means, when it is not a write held for review. */
  accepted?: string;
  /** The tag of an operation not listed per object; Relationships by default. */
  tag?: string;
};

/** Every create takes one (convex/lib/idempotency.ts). */
const IDEMPOTENCY_KEY = {
  name: "Idempotency-Key",
  description: "Up to 200 characters, unique per create: a UUID. A retry with the same key and body answers as the first request did and creates nothing; the same key with another body is refused with `idempotency_key_reused`. Kept for 24 hours, for your user in this workspace.",
} as const;

const METHOD_KEY = { name: "Idempotency-Key", description: "For a method that creates a record: a retry with the same key answers as the first call did. Or send idempotencyKey in the body." } as const;
const METHOD_UNDESCRIBED = "Each method's `args`, and a `done` answer's `value`: GET /api/v1/objects gives each method's argument schema.";
const METHOD_ERRORS = ["not_found", "invalid_request", "validation_failed", "version_conflict", "idempotency_key_reused", "unsupported"] as const;
const STARTED = "Check status. For started, read GET /jobs/<kind>/<id>. For pending, follow next to approve and confirm.";

const RECORD_ERRORS = ["unknown_object", "not_found"] as const;
const LIFECYCLE_ERRORS = [...RECORD_ERRORS, "invalid_request", "validation_failed", "version_conflict", "unsupported"] as const;
const UNDESCRIBED_DATA = "`data` is what the Convex function behind the route returns; it has no declared validator yet.";

export const OPERATIONS: readonly Operation[] = [
  { id: "listTools", route: "tools", tag: "Tools", method: "get", summary: "List hosted tools and their risks", stability: "stable", since: "2026-12-22", responses: { 200: z.object({ tools: z.array(Tool) }) }, errors: [] },
  { id: "describeTool", route: "tools/[name]", tag: "Tools", method: "get", summary: "Describe a tool and its argument schemas", stability: "stable", since: "2026-12-22", responses: { 200: ToolDetail }, errors: ["not_found"] },
  { id: "callTool", route: "tools/[name]", tag: "Tools", method: "post", summary: "Run a hosted tool with its MCP arguments", stability: "stable", since: "2026-12-22",
    body: Schema.describe("Tool arguments as described by GET /tools/{name}"),
    responses: {
      200: z.object({
        status: z.literal("ran").describe("The call ran. It may have proposed, queued or partially processed a change."),
        tool: z.string().describe("The requested tool, including canon_approvals for a confirmation"),
        value: z.unknown().describe("The tool's own answer. Check status, proposed, patchPlanId, jobId or unprocessed to learn the outcome."),
      }),
      202: Pending,
    },
    errors: [...METHOD_ERRORS, "tool_refused", "payload_too_large", "unknown_object"] },
  { id: "list", route: "records/[object]", method: "get", object: "all", summary: "List records", stability: "stable", since: "2026-10-10", query: LIST_QUERY, responses: { 200: "list" }, errors: ["unknown_object", "invalid_request"] },
  {
    id: "create", route: "records/[object]", method: "post", object: "create", summary: "Create a record", stability: "stable", since: "2026-10-10", body: "create",
    headers: [IDEMPOTENCY_KEY],
    responses: { 201: "write", 202: "write" }, errors: ["unknown_object", "invalid_request", "validation_failed", "idempotency_key_reused", "unsupported"],
  },
  { id: "get", route: "records/[object]/[id]", method: "get", object: "all", summary: "Get a record", stability: "stable", since: "2026-10-10", responses: { 200: "record" }, errors: RECORD_ERRORS },
  { id: "update", route: "records/[object]/[id]", method: "patch", object: "edit", summary: "Update a record", stability: "stable", since: "2026-10-10", body: "update", responses: { 200: "write", 202: "write" }, errors: [...RECORD_ERRORS, "invalid_request", "validation_failed", "version_conflict", "unsupported"] },
  { id: "delete", route: "records/[object]/[id]", method: "delete", object: "delete", summary: "Archive a record", stability: "stable", since: "2026-10-10", query: VERSION_QUERY, responses: { 200: "write", 202: Pending }, errors: LIFECYCLE_ERRORS },
  { id: "restore", route: "records/[object]/[id]/restore", method: "post", object: "delete", summary: "Restore an archived record", stability: "stable", since: "2026-10-10", query: VERSION_QUERY, responses: { 200: "write", 202: Pending }, errors: LIFECYCLE_ERRORS },
  { id: "group", route: "records/[object]/groups", method: "get", object: "all", summary: "Count records by one field's values", stability: "stable", since: "2026-11-09", query: GROUP_QUERY, responses: { 200: GroupsBody }, errors: ["unknown_object", "invalid_request"] },
  { id: "timeline", route: "records/[object]/[id]/activities", method: "get", object: "timeline", summary: "A record's activity timeline", stability: "stable", since: "2026-10-10", responses: { 200: DataBody }, errors: RECORD_ERRORS, undescribed: UNDESCRIBED_DATA },
  { id: "duplicates", route: "records/[object]/duplicates", method: "get", object: "merge", summary: "Probable duplicates", stability: "stable", since: "2026-10-10", responses: { 200: DataBody }, errors: ["unknown_object"], undescribed: UNDESCRIBED_DATA },
  { id: "dismissDuplicates", route: "records/[object]/duplicates/dismiss", method: "post", object: "merge", summary: "Mark records as not duplicates", stability: "stable", since: "2026-10-10", body: DismissBody, responses: { 200: DataBody }, errors: ["unknown_object", "invalid_request", "validation_failed"], undescribed: UNDESCRIBED_DATA },
  { id: "previewMerge", route: "records/[object]/merge/preview", method: "post", object: "merge", summary: "Preview a merge", stability: "stable", since: "2026-10-10", body: MergePreviewBody, responses: { 200: DataBody }, errors: ["unknown_object", "invalid_request", "validation_failed"], undescribed: UNDESCRIBED_DATA },
  { id: "merge", route: "records/[object]/merge", method: "post", object: "merge", summary: "Merge records", stability: "stable", since: "2026-10-10", body: MergeBody, responses: { 200: DataBody, 202: Pending }, errors: ["unknown_object", "invalid_request", "validation_failed"], undescribed: UNDESCRIBED_DATA },
  { id: "undoMerge", route: "merges/[mergeId]/undo", method: "post", summary: "Undo a merge", stability: "stable", since: "2026-10-10", responses: { 200: DataBody, 202: Pending }, errors: ["not_found", "invalid_request", "validation_failed"], undescribed: UNDESCRIBED_DATA },
  {
    id: "related", route: "associations", method: "get", summary: "A company's or person's links", stability: "stable", since: "2026-10-10",
    query: [
      { name: "object", required: true, schema: z.enum(MERGE_OBJECTS), message: "Pass object=account|contact and id", description: "`account` or `contact`" },
      { name: "id", required: true, schema: z.string().min(1), message: "Pass object=account|contact and id", description: "The record's register id" },
    ],
    responses: { 200: DataBody }, errors: ["invalid_request"], undescribed: UNDESCRIBED_DATA,
  },
  { id: "changeAssociation", route: "associations", method: "post", summary: "Link, unlink or reparent", stability: "stable", since: "2026-10-10", body: AssociationBody, responses: { 200: DataBody, 202: Pending }, errors: ["invalid_request", "validation_failed", "not_found"], undescribed: UNDESCRIBED_DATA },
  { id: "dealRoles", route: "deals/[id]/roles", method: "get", summary: "The people on a deal and their roles", stability: "stable", since: "2026-10-10", responses: { 200: DataBody }, errors: ["not_found"], undescribed: UNDESCRIBED_DATA },
  { id: "setDealRole", route: "deals/[id]/roles", method: "post", summary: "Set a person's role on a deal", stability: "stable", since: "2026-10-10", body: DealRoleBody, responses: { 200: DataBody }, errors: ["not_found", "invalid_request", "validation_failed"], undescribed: UNDESCRIBED_DATA },
  { id: "removeFromDeal", route: "deals/[id]/roles/[contactId]", method: "delete", summary: "Take a person off a deal", stability: "stable", since: "2026-10-10", responses: { 200: DataBody, 202: Pending }, errors: ["not_found", "invalid_request", "validation_failed"], undescribed: UNDESCRIBED_DATA },
  { id: "logActivity", route: "activities", method: "post", summary: "Log an activity about several records", stability: "stable", since: "2026-10-10", body: ActivityBody, headers: [IDEMPOTENCY_KEY], responses: { 201: DataBody }, errors: ["invalid_request", "validation_failed", "idempotency_key_reused", "not_found"], undescribed: UNDESCRIBED_DATA },
  {
    id: "callMethod", route: "records/[object]/[id]/methods/[method]", method: "post", object: "recordMethods", summary: "Run a method on a record", stability: "preview", since: "2026-12-05",
    body: MethodCallBody, headers: [METHOD_KEY], responses: { 200: MethodAnswer, 201: MethodAnswer, 202: MethodAccepted }, accepted: STARTED, errors: METHOD_ERRORS, undescribed: METHOD_UNDESCRIBED,
  },
  {
    id: "callObjectMethod", route: "records/[object]/methods/[method]", method: "post", object: "objectMethods", summary: "Run a method on several records or the object", stability: "preview", since: "2026-12-05",
    body: MethodCallBody, headers: [METHOD_KEY], responses: { 200: MethodAnswer, 201: MethodAnswer, 202: MethodAccepted }, accepted: STARTED, errors: METHOD_ERRORS, undescribed: METHOD_UNDESCRIBED,
  },
  {
    id: "job", route: "jobs/[kind]/[id]", method: "get", summary: "Read a method's job", stability: "preview", since: "2026-12-05", tag: "Jobs", params: { kind: JOB_KINDS },
    responses: { 200: JobBody }, errors: ["not_found"], undescribed: "A job's `result`: its fields depend on its `kind`.",
  },
  { id: "salesforceSpotCheck", route: "salesforce/spot-check", method: "post", summary: "What Canon holds for imported Salesforce records", stability: "preview", since: "2026-10-10", body: SpotCheckBody, responses: { 200: DataBody }, errors: ["invalid_request"], undescribed: UNDESCRIBED_DATA },
  { id: "changes", route: "changes", method: "get", summary: "What changed since a cursor", stability: "preview", since: "2026-12-22", tag: "Changes", query: CHANGES_QUERY, responses: { 200: ChangesBody }, errors: ["invalid_request"] },
  { id: "objects", route: "objects", method: "get", summary: "The workspace's objects and their fields", stability: "preview", since: "2026-11-09", responses: { 200: ObjectsBody }, errors: [] },
  { id: "openapi", route: "openapi.json", method: "get", summary: "This document, for the caller's workspace", stability: "preview", since: "2026-11-09", responses: { 200: z.record(z.string(), z.unknown()) }, errors: [] },
  {
    id: "workspaceExport", route: "workspace/export", method: "post", summary: "Export a workspace (canon workspace export)", stability: "preview", since: "2026-11-09", security: "exportKey",
    responses: {}, errors: [], undescribed: "The body and answers are the canon CLI's export protocol (src/app/api/v1/workspace/export/route.ts), not described here yet.",
  },
  {
    id: "workspaceImport", route: "workspace/import", method: "post", summary: "Import a workspace (canon workspace import)", stability: "preview", since: "2026-11-09", security: "importKey",
    responses: {}, errors: [], undescribed: "The body and answers are the canon CLI's import protocol (src/app/api/v1/workspace/import/route.ts), not described here yet.",
  },
];
