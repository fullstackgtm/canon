/**
 * A deal's stage, amount and close date a person changed in Canon, written to HubSpot or Salesforce under an admin's
 * standing approval (docs/crm-deal-writeback.md). Pure: what the CRM says, what it should say, and the request between the two.
 * The admin's example (src/components/crm/crm-writing.tsx) and the real request are made by the same `dealRequest`.
 */
import { v, type Infer } from "convex/values";
import { hmacHex } from "./agents/grants.ts";
import type { CrmProvider } from "./crmHistory.ts";
import { mappedField, type FieldMappings } from "../../engine/src/mappings.ts";
import { matchPicklistOption, type PicklistOption } from "./objects/registry.ts";

export const DEAL_FIELDS = ["stage", "amount", "closeDate"] as const;
export type DealField = (typeof DEAL_FIELDS)[number];
export const dealField = v.union(v.literal("stage"), v.literal("amount"), v.literal("closeDate"));
/** The one property each field is in a CRM, and whose past values say what a write replaced. */
export const DEAL_PROPERTY: Record<CrmProvider, Record<DealField, string>> = {
  hubspot: { stage: "dealstage", amount: "amount", closeDate: "closedate" },
  salesforce: { stage: "StageName", amount: "Amount", closeDate: "CloseDate" },
};

const said = v.union(v.string(), v.number(), v.null());
export type SaidValue = Infer<typeof said>;
/** What the CRM says of a deal: a stage's HubSpot id or Salesforce name, an amount as it has it, and a day. */
export type Said = Record<DealField, SaidValue>;

/** One field a person changed, on its way. */
export const dealIntent = v.object({
  field: dealField,
  /** What they set, as Canon has it. It goes only while the deal still says this. */
  value: said,
  currency: v.optional(v.string()),
  /** What the CRM said as the field got in line. None: the two disagreed already, and nobody chose. */
  base: v.optional(said),
  by: v.id("users"),
  grantId: v.id("crmEntryGrants"),
  /** The edit it came from: its fields go together. */
  save: v.number(),
  /** Changed in the CRM too. */
  clash: v.optional(v.boolean()),
});
export type DealIntent = Infer<typeof dealIntent>;

/** The part of a deal's row in crmEntryWrites. */
export const dealLine = v.object({
  crmId: v.string(),
  /** When the first of what waits got in line: later edits move it on only so far. */
  since: v.number(),
  intents: v.array(dealIntent),
  /** What was sent and not yet seen in the CRM. `ok`: it took this one. */
  sent: v.optional(v.array(v.object({ field: dealField, value: said, ok: v.boolean() }))),
  /** What the CRM wants filled in first, by its own labels. */
  asks: v.optional(v.array(v.string())),
  /** What a write replaced that Canon had not read, as the CRM had it. */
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

/** What the CRM said in a record as a sync keeps it (deals.rawData), or null when that isn't one. A field read from another property (mappedDealFields) says nothing here. */
export function saidIn(raw: unknown, crm: CrmProvider): Said | null {
  const has = DEAL_PROPERTY[crm];
  const properties = crm === "hubspot" ? (raw as { properties?: Record<string, unknown> } | null | undefined)?.properties : raw as Record<string, unknown> | null | undefined;
  if (!properties || ![...(crm === "hubspot" ? ["hs_object_id", "createdate"] : []), ...Object.values(has)].some((p) => p in properties)) return null;
  return { stage: saidValue("stage", properties[has.stage]), amount: saidValue("amount", properties[has.amount]), closeDate: saidValue("closeDate", properties[has.closeDate]) };
}

/** Whether the CRM has what Canon wrote or would write. Canon keeps cents. */
export const sameSaid = (a: SaidValue, b: SaidValue) =>
  typeof a === "number" && typeof b === "number" ? Math.round(a * 100) === Math.round(b * 100) : a === b;

/** How a CRM says a deal's stage: HubSpot by its id, Salesforce by its name, which two of its sales processes can share. */
export type StageWords = {
  crm: CrmProvider;
  options: readonly PicklistOption[];
  /** The stages of the pipeline the deal is in: of several with one name, one of these is meant. */
  near?: readonly string[];
};
/** A CRM's stage as Canon has it, as a sync reads it (canon.ts saveDealValues), or null when Canon has none. A HubSpot id is matched by value only: another pipeline can have a stage labelled like it. */
export function knownStage({ crm, options, near = [] }: StageWords, said: string): string | null {
  if (crm === "hubspot") return matchPicklistOption(options.map((o) => ({ ...o, label: o.value })), said);
  return matchPicklistOption(options.filter((o) => near.includes(o.value)), said) ?? matchPicklistOption(options, said);
}
export const canonStage = (words: StageWords, said: string) => knownStage(words, said) ?? said;

/** What the CRM says, as Canon would have it. */
export const asCanon = (words: StageWords, field: DealField, value: SaidValue): SaidValue =>
  field === "stage" ? (typeof value === "string" ? canonStage(words, value) : null) : field === "amount" ? (typeof value === "number" ? Math.round(value * 100) : null) : value;

/** A stage the CRM lets this deal take, with its HubSpot pipeline. A Salesforce opportunity keeps its sales process. */
export type CrmStage = { id: string; pipeline?: string };
/** The one stage in the CRM that is this stage in Canon, or null. */
export function crmStage(words: StageWords, stages: readonly CrmStage[], stage: SaidValue): CrmStage | null {
  const found = stages.filter((s) => canonStage(words, s.id) === stage);
  return found.length === 1 ? found[0] : null;
}

/** A value in Canon as the CRM would say it, or why it can't. `products`: Salesforce adds the amount up from them, and ignores another one without a word. */
export function wanted(field: DealField, value: SaidValue, a: { words: StageWords; stages: readonly CrmStage[]; currency?: string; crmCurrency?: string; products?: boolean }): { value: SaidValue } | { reason: "no_stage" | "currency" | "products" } {
  if (field === "stage") {
    const stage = crmStage(a.words, a.stages, value);
    return stage ? { value: stage.id } : { reason: "no_stage" };
  }
  if (field === "closeDate") return { value };
  if (a.products) return { reason: "products" };
  if (!a.currency || a.currency !== a.crmCurrency) return { reason: "currency" };
  return { value: typeof value === "number" ? value / 100 : null };
}

export const dealProperties = v.record(v.string(), v.union(v.string(), v.number(), v.null()));
export type DealRequest = {
  path: string; properties: Infer<typeof dealProperties>;
  /** Salesforce refuses the request if the record changed after this. */
  unmodifiedSince?: string;
};
type DealValues = { stage?: CrmStage; amount?: SaidValue; closeDate?: SaidValue };
/** The one request, a PATCH of the fields that go. */
export function dealRequest(crm: CrmProvider, crmId: string, values: DealValues, modifiedAt?: number): DealRequest {
  if (crm === "salesforce") {
    return {
      path: `/services/data/v60.0/sobjects/Opportunity/${encodeURIComponent(crmId)}`,
      properties: {
        ...(values.stage ? { StageName: values.stage.id } : {}),
        ...(values.amount !== undefined ? { Amount: values.amount } : {}),
        ...(values.closeDate !== undefined ? { CloseDate: values.closeDate } : {}),
      },
      ...(modifiedAt !== undefined ? { unmodifiedSince: new Date(modifiedAt).toUTCString() } : {}),
    };
  }
  // Dated 2026-09, the first version that holds a write to the rules a portal's admin set. Noon UTC is the same day in
  // every office from UTC-12 to UTC+11.
  return {
    path: `/crm/objects/2026-09/deals/${encodeURIComponent(crmId)}`,
    properties: {
      ...(values.stage ? { pipeline: values.stage.pipeline ?? "", dealstage: values.stage.id } : {}),
      ...(values.amount !== undefined ? { amount: values.amount === null ? "" : String(values.amount) } : {}),
      ...(values.closeDate !== undefined ? { closedate: values.closeDate === null ? "" : `${values.closeDate}T12:00:00.000Z` } : {}),
    },
  };
}

/** Binds one request, whole, to the approval it is sent under. */
export const dealDigest = (key: string, signature: string, portal: string, request: DealRequest) =>
  hmacHex(key, JSON.stringify(["canon.crm_deal.v1", signature, portal, "PATCH", request.path, Object.entries(request.properties).sort(([a], [b]) => (a < b ? -1 : 1)), ...(request.unmodifiedSince ? [request.unmodifiedSince] : [])]));

/** The names of the properties a refusal is about. Only names: HubSpot's own words repeat the values. */
export function propertiesNamed(body: unknown): string[] {
  const errors = (body as { errors?: unknown } | null)?.errors;
  const named = (Array.isArray(errors) ? errors : []).flatMap((e) => {
    const of = (e as { context?: { propertyName?: unknown } } | null)?.context?.propertyName;
    return Array.isArray(of) ? of : [of];
  });
  return [...new Set(named.filter((x): x is string => typeof x === "string" && /^[a-z0-9_]{1,100}$/.test(x)))];
}

/** The fields a workspace reads from another property of the CRM. A mapping can change without an approval, so nothing is written to one. */
export const mappedDealFields = (mappings: unknown, crm: CrmProvider): DealField[] =>
  DEAL_FIELDS.filter((f) => mappedField(mappings as FieldMappings | undefined, "deals", f, DEAL_PROPERTY[crm][f]) !== DEAL_PROPERTY[crm][f]);
