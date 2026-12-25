import { z } from "zod";
import { lazy, lazyObject } from "../modules/kernel/lazy.ts";
import { FILTER_OPS, REPORT_BUCKETS } from "../modules/kernel/reportLanguage.ts";
import { LIST_LIMIT_MAX, FILTERS_MAX, listColumns, OPS_OF } from "../convex/lib/objects/listSpec.ts";
import { isLedgerObjectName, CUSTOM_FIELD_API_NAME } from "../convex/lib/objects/registry.ts";
import { recordReference, standardDef, validateQueryFields } from "./dataQuery.ts";
export { recordReference, resolveQuery, validateQueryFields } from "./dataQuery.ts";

export const DATA_COMPONENTS = ["table", "list", "metric", "chart", "form", "board", "detail"] as const;
export type DataComponent = typeof DATA_COMPONENTS[number];
export const isDataComponent = (s: string): s is DataComponent => (DATA_COMPONENTS as readonly string[]).includes(s);
const scalar = /* @__PURE__ */ lazy(() => z.union([z.string(), z.number().finite(), z.boolean()]));
const reference = /* @__PURE__ */ lazy(() => z.object({ record: z.string().min(1) }).strict());
export const DATA_QUERIES = /* @__PURE__ */ (() => {
  const filter = lazy(() => z.object({ field: z.string().min(1), op: z.enum(FILTER_OPS), value: z.union([scalar(), z.array(scalar()), reference()]).optional() }).strict());
  const base = lazy(() => z.object({
    object: z.string().refine(isLedgerObjectName, "unknown listed object"),
    from: z.literal("companyDeals").optional(),
    filter: z.array(filter()).max(FILTERS_MAX).default([]),
    sort: z.object({ field: z.string(), dir: z.enum(["asc", "desc"]) }).strict().optional(),
    limit: z.number().int().min(1).max(LIST_LIMIT_MAX).default(10),
  }));
  const aggregate = lazy(() => z.discriminatedUnion("fn", [z.object({ fn: z.literal("count") }).strict(), z.object({ fn: z.enum(["sum", "avg"]), field: z.string().min(1) }).strict()]));
  return lazyObject({
    form: () => base().extend({ fields: z.array(z.string().min(1)).min(1).max(30), defaults: z.record(z.string(), z.union([scalar(), z.null(), reference()])).default({}) }).strict(),
    board: () => base().extend({ columns: z.array(z.string().min(1)).min(1).max(30).default(["recordTitle"]), groupBy: z.object({ field: z.string() }).strict() }).strict(),
    detail: () => base().extend({ columns: z.array(z.string().min(1)).min(1).max(30), limit: z.literal(1).default(1), record: z.string().min(1).optional() }).strict(),
    table: () => base().extend({ columns: z.array(z.string().min(1)).min(1).max(30).default(["recordTitle"]) }).strict(),
    list: () => base().extend({ columns: z.array(z.string().min(1)).min(1).max(30).default(["recordTitle"]) }).strict(),
    metric: () => base().extend({ aggregate: aggregate() }).strict(),
    chart: () => base().extend({ aggregate: aggregate(), groupBy: z.object({ field: z.string(), bucket: z.enum(REPORT_BUCKETS).optional() }).strict() }).strict(),
  });
})();
export type DataQuery = z.infer<typeof DATA_QUERIES[DataComponent]>;
export function validateDataQuery(kind: DataComponent, input: unknown, pageObject: string): DataQuery {
  const q: DataQuery = DATA_QUERIES[kind].parse(input);
  if (pageObject === "workspace" && (kind === "detail" || q.filter.some((f) => recordReference(f.value)) || ("defaults" in q && Object.values(q.defaults).some(recordReference)))) throw new Error("Standalone pages cannot use record references or detail blocks");
  if (q.from && (pageObject !== "account" || q.object !== "deal" || !["table", "list", "metric", "chart"].includes(kind))) throw new Error("companyDeals is a read-only deal relation on the account page");
  const def = standardDef(q.object), page = standardDef(pageObject);
  if (kind === "board" && ["account", "contact"].includes(q.object)) throw new Error("A data block's board cannot move company or person cards yet");
  for (const f of q.filter) if (recordReference(f.value)) {
    if (f.value.record !== "id" && page && !page.byApiName.has(f.value.record) && !page.fields.some((x) => x.fieldId === (f.value as { record: string }).record) && !CUSTOM_FIELD_API_NAME.test(f.value.record)) throw new Error(`unknown record field ${f.value.record}`);
    if (f.op === "empty" || f.op === "notEmpty") throw new Error(`${f.op} takes no value`);
    const col = def && listColumns(def).get(f.field);
    if (col && !OPS_OF[col.kind].includes(f.op)) throw new Error(`${f.field} cannot be filtered with ${f.op}`);
  }
  const selected = "record" in q && typeof q.record === "string" ? q.record : undefined;
  if (selected && q.filter.length) throw new Error("A detail uses either record or filter, not both");
  if (selected && selected !== "id" && page && !page.fields.some((f) => f.apiName === selected || f.fieldId === selected) && !CUSTOM_FIELD_API_NAME.test(selected)) throw new Error(`unknown record field ${selected}`);
  if ("defaults" in q) for (const value of Object.values(q.defaults)) if (recordReference(value) && value.record !== "id" && page && !page.byApiName.has(value.record) && !page.fields.some((f) => f.fieldId === value.record) && !CUSTOM_FIELD_API_NAME.test(value.record)) throw new Error(`unknown record field ${value.record}`);
  if (def) validateQueryFields(q, def, true);
  return q;
}
/** The query each data component takes, as JSON Schema. Built when asked: most Convex functions load this file, on every call. */
export const dataQueryGrammar = () => Object.fromEntries(DATA_COMPONENTS.map((kind) => [kind, z.toJSONSchema(DATA_QUERIES[kind])]));
