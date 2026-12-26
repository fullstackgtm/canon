/**
 * A deal's stage, amount and close date a person changed in Canon, written to HubSpot under an admin's standing approval
 * (docs/crm-deal-writeback.md). Pure: what HubSpot says, what it should say, and the request between the two.
 * The admin's example (src/components/crm/crm-writing.tsx) and the real request are made by the same `dealRequest`.
 */
import { v, type Infer } from "convex/values";
import { hmacHex } from "./agents/grants.ts";
import { mappedField, type FieldMappings } from "../../engine/src/mappings.ts";
import { matchPicklistOption, type PicklistOption } from "./objects/registry.ts";

export const DEAL_FIELDS = ["stage", "amount", "closeDate"] as const;
export type DealField = (typeof DEAL_FIELDS)[number];
export const dealField = v.union(v.literal("stage"), v.literal("amount"), v.literal("closeDate"));
/** The one HubSpot property each field is, and whose past values say what a write replaced. */
export const DEAL_PROPERTY: Record<DealField, "dealstage" | "amount" | "closedate"> = { stage: "dealstage", amount: "amount", closeDate: "closedate" };

const said = v.union(v.string(), v.number(), v.null());
export type SaidValue = Infer<typeof said>;
/** What HubSpot says of a deal: a stage's id, an amount as it has it, and a day. */
export type Said = Record<DealField, SaidValue>;

/** One field a person changed, on its way. */
export const dealIntent = v.object({
  field: dealField,
  /** What they set, as Canon has it. It goes only while the deal still says this. */
  value: said,
  currency: v.optional(v.string()),
  /** What HubSpot said as the field got in line. None: the two disagreed already, and nobody chose. */
  base: v.optional(said),
  by: v.id("users"),
  grantId: v.id("crmEntryGrants"),
  /** The edit it came from: its fields go together. */
  save: v.number(),
  /** Changed in HubSpot too. */
  clash: v.optional(v.boolean()),
});
export type DealIntent = Infer<typeof dealIntent>;

/** The part of a deal's row in crmEntryWrites. */
export const dealLine = v.object({
  crmId: v.string(),
  /** When the first of what waits got in line: later edits move it on only so far. */
  since: v.number(),
  intents: v.array(dealIntent),
  /** What was sent and not yet seen in HubSpot. `ok`: HubSpot took this one. */
  sent: v.optional(v.array(v.object({ field: dealField, value: said, ok: v.boolean() }))),
  /** What HubSpot wants filled in first, by its own labels. */
  asks: v.optional(v.array(v.string())),
  /** What a write replaced that Canon had not read, as HubSpot had it. */
  replaced: v.optional(v.array(v.object({ field: dealField, value: said }))),
  /** The last requests, each with what binds it to its approval. */
  sends: v.array(v.object({ at: v.number(), grantId: v.id("crmEntryGrants"), by: v.array(v.id("users")), fields: v.array(dealField), digest: v.string() })),
});
export const SENDS_KEPT = 20;

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);

/** A property's raw value as Canon compares it. Not rounded, and an empty one is null. */
export function saidValue(field: DealField, raw: unknown): SaidValue {
  if (field === "amount") {
    const n = typeof raw === "number" ? raw : text(raw) === null ? NaN : Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  const value = text(raw);
  if (field !== "closeDate" || value === null) return value;
  // A property's history can have a date in milliseconds.
  return (/^\d{11,14}$/.test(value) ? new Date(Number(value)).toISOString() : value).split("T")[0];
}

/** What HubSpot said in a record as a sync keeps it (deals.rawData), or null when that isn't one. A field read from another property (mappedDealFields) says nothing here. */
export function saidIn(raw: unknown): Said | null {
  const properties = (raw as { properties?: Record<string, unknown> } | null | undefined)?.properties;
  if (!properties || !["hs_object_id", "createdate", ...Object.values(DEAL_PROPERTY)].some((p) => p in properties)) return null;
  return { stage: saidValue("stage", properties.dealstage), amount: saidValue("amount", properties.amount), closeDate: saidValue("closeDate", properties.closedate) };
}

/** Whether HubSpot has what Canon wrote or would write. Canon keeps cents. */
export const sameSaid = (a: SaidValue, b: SaidValue) =>
  typeof a === "number" && typeof b === "number" ? Math.round(a * 100) === Math.round(b * 100) : a === b;

/** A HubSpot stage id as Canon has it, by value only, as a sync reads it (canon.ts saveDealValues). */
export const canonStage = (options: readonly PicklistOption[], id: string) =>
  matchPicklistOption(options.map((o) => ({ ...o, label: o.value })), id) ?? id;

/** What HubSpot says, as Canon would have it. */
export const asCanon = (options: readonly PicklistOption[], field: DealField, value: SaidValue): SaidValue =>
  field === "stage" ? (typeof value === "string" ? canonStage(options, value) : null) : field === "amount" ? (typeof value === "number" ? Math.round(value * 100) : null) : value;

export type HubspotStage = { id: string; pipeline: string };
/** The one HubSpot stage that is this stage in Canon, or null. */
export function hubspotStage(options: readonly PicklistOption[], stages: readonly HubspotStage[], stage: SaidValue): HubspotStage | null {
  const found = stages.filter((s) => canonStage(options, s.id) === stage);
  return found.length === 1 ? found[0] : null;
}

/** A value in Canon as HubSpot would say it, or why it can't. */
export function wanted(field: DealField, value: SaidValue, a: { currency?: string; hubspotCurrency?: string; options: readonly PicklistOption[]; stages: readonly HubspotStage[] }): { value: SaidValue } | { reason: "no_stage" | "currency" } {
  if (field === "stage") {
    const stage = hubspotStage(a.options, a.stages, value);
    return stage ? { value: stage.id } : { reason: "no_stage" };
  }
  if (field === "closeDate") return { value };
  if (!a.currency || a.currency !== a.hubspotCurrency) return { reason: "currency" };
  return { value: typeof value === "number" ? value / 100 : null };
}

export type DealRequest = { path: string; properties: Record<string, string> };
/**
 * The one request. Dated 2026-09, the first version that holds a write to the rules a portal's admin set. Noon UTC is
 * the same day in every office from UTC-12 to UTC+11.
 */
export function dealRequest(crmId: string, values: { stage?: HubspotStage; amount?: SaidValue; closeDate?: SaidValue }): DealRequest {
  return {
    path: `/crm/objects/2026-09/deals/${encodeURIComponent(crmId)}`,
    properties: {
      ...(values.stage ? { pipeline: values.stage.pipeline, dealstage: values.stage.id } : {}),
      ...(values.amount !== undefined ? { amount: values.amount === null ? "" : String(values.amount) } : {}),
      ...(values.closeDate !== undefined ? { closedate: values.closeDate === null ? "" : `${values.closeDate}T12:00:00.000Z` } : {}),
    },
  };
}

/** Binds one request, whole, to the approval it is sent under. */
export const dealDigest = (key: string, signature: string, portal: string, request: DealRequest) =>
  hmacHex(key, JSON.stringify(["canon.crm_deal.v1", signature, portal, "PATCH", request.path, Object.entries(request.properties).sort(([a], [b]) => (a < b ? -1 : 1))]));

/** The names of the properties a refusal is about. Only names: HubSpot's own words repeat the values. */
export function propertiesNamed(body: unknown): string[] {
  const errors = (body as { errors?: unknown } | null)?.errors;
  const named = (Array.isArray(errors) ? errors : []).flatMap((e) => {
    const of = (e as { context?: { propertyName?: unknown } } | null)?.context?.propertyName;
    return Array.isArray(of) ? of : [of];
  });
  return [...new Set(named.filter((x): x is string => typeof x === "string" && /^[a-z0-9_]{1,100}$/.test(x)))];
}

/** The fields a workspace reads from another HubSpot property. A mapping can change without an approval, so nothing is written to one. */
export const mappedDealFields = (mappings: unknown): DealField[] =>
  DEAL_FIELDS.filter((f) => mappedField(mappings as FieldMappings | undefined, "deals", f, DEAL_PROPERTY[f]) !== DEAL_PROPERTY[f]);
