/**
 * Running a data block's query: the page record's values put into it, and its fields checked against the object it
 * reads. Pages load this file without the query schemas, which recipes/data.ts holds for the parser and the editor.
 */
import { compileListRequest, listColumns } from "../convex/lib/objects/listSpec.ts";
import { compileAggregateRequest } from "../convex/lib/objects/reportSpec.ts";
import { CUSTOM_FIELD_API_NAME, STANDARD_OBJECTS, resolveObjectDef, type ResolvedObjectDef, type StandardObjectName } from "../convex/lib/objects/registry.ts";
import { isCustomObjectName } from "../modules/kernel/reportLanguage.ts";
import type { DataQuery } from "./data.ts";

type Scalar = string | number | boolean;
const isScalar = (v: unknown): v is Scalar => typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
/** `{ record: <field> }`: the page record's value of that field. */
export const recordReference = (v: unknown): v is { record: string } =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 1 && "record" in v && typeof v.record === "string" && v.record.length > 0;
export function resolveQuery(q: DataQuery, record: { id: string; values: Record<string, unknown> }, fields: readonly { apiName: string; fieldId: string; hidden?: boolean }[]) {
  return { ...q, filter: q.filter.map((f) => {
    if (!recordReference(f.value)) return f as { field: string; op: typeof f.op; value?: Scalar | Scalar[] };
    const name = f.value.record;
    const field = fields.find((x) => x.apiName === name || x.fieldId === name);
    if (name !== "id" && (!field || field.hidden)) throw new Error(`Record field ${name} is unavailable`);
    const value = name === "id" ? record.id : record.values[field!.fieldId];
    if (!(Array.isArray(value) ? value.every(isScalar) : isScalar(value))) throw new Error(`Record field ${name} has no filter value`);
    return { ...f, value: value as Scalar | Scalar[] };
  }) };
}
export const standardDef = (name: string) => Object.hasOwn(STANDARD_OBJECTS, name) ? resolveObjectDef(STANDARD_OBJECTS[name as StandardObjectName]) : undefined;
export function validateQueryFields(q: DataQuery, def: ResolvedObjectDef, deferred = false): void {
  const columns = listColumns(def);
  const known = (name: string) => {
    if (columns.has(name)) return true;
    if (deferred && (CUSTOM_FIELD_API_NAME.test(name) || isCustomObjectName(q.object))) return false;
    throw new Error(`Unknown or unavailable field ${name}`);
  };
  const filters = q.filter.filter((f) => known(f.field) && !recordReference(f.value));
  if (q.sort) known(q.sort.field);
  if ("columns" in q) q.columns.forEach(known);
  if ("fields" in q) for (const name of [...q.fields, ...Object.keys(q.defaults)]) {
    known(name);
    if (columns.has(name) && !def.fields.some((f) => f.apiName === name)) throw new Error(`A form needs a writable field name: ${name}`);
  }
  if ("groupBy" in q) {
    const name = q.groupBy.field;
    known(name);
    const field = def.fields.find((f) => f.apiName === name || f.fieldId === name);
    if (!("aggregate" in q) && field && field.type !== "picklist") throw new Error("A board groups by a picklist field");
  }
  compileListRequest(def, { filter: filters, ...(q.sort && columns.has(q.sort.field) ? { sort: q.sort } : {}), limit: q.limit });
  if ("aggregate" in q) {
    const measures = q.aggregate.fn === "count" || known(q.aggregate.field) ? [q.aggregate] : [{ fn: "count" as const }];
    const groupBy = "groupBy" in q && known(q.groupBy.field) ? [q.groupBy] : [];
    compileAggregateRequest(q.object, def, { filter: filters, measures, groupBy }, standardDef);
  }
}
