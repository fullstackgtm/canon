/**
 * New fields from a CSV's own columns: what Canon proposes for a column it has no field for, and the custom fields an
 * import makes from the ones a person (or agent) keeps. Nothing here is saved: a review runs with these fields in memory,
 * and an import saves each one with the first row that fills it (convex/lib/csvNewFieldStore.ts).
 *
 * Pure: no database access, no Node-only imports.
 */
import { addField, cleanLabel, LABEL_MAX, OPTIONS_MAX } from "./fieldBuilder.ts";
import { autoMap, cellFits, columnKeys, importColumns, type ImportMapping, type ImportObject, type KnownHeaders } from "./csvImport.ts";
import { cellCurrencies, unguarded } from "./cellFormats.ts";
import { baseFields, RegistryError, resolveObjectDef, STANDARD_OBJECTS, type FieldDef, type FieldId, type OrgObjectExtension, type ResolvedObjectDef } from "./registry.ts";

/** The types a column can be kept as. */
export const NEW_FIELD_TYPES = ["text", "number", "currency", "date", "checkbox", "picklist"] as const;
export type NewFieldType = (typeof NEW_FIELD_TYPES)[number];

/** A column to keep as a new field, by its position in the file. */
export type NewColumn = { column: number; label: string; type: NewFieldType };
type CustomField = OrgObjectExtension["customFields"][number];
/** A field an import makes, and the header it came from. */
export type PlannedField = { field: CustomField; header: string };

/** Rows of a column that do not read as a type: how many (at most MISFITS_MAX), and the first few values. */
export type Misfits = { rows: number; examples: string[] };
export type ColumnProposal = {
  column: number;
  /** What the values are, or null for a column with none: there is nothing to keep. */
  type: NewFieldType | null;
  /** The record the column describes, of those this file brings in. */
  object: ImportObject;
  /** Its name on each of those records, one no other field there has. */
  labels: Partial<Record<ImportObject, string>>;
  /** The types some values do not fit. */
  misfits: Partial<Record<NewFieldType, Misfits>>;
  /** More different values than a list can hold. */
  tooManyChoices?: true;
};

/** Misfits counted per type: past this a type is plainly wrong, and the rest of the column is not read for it. */
export const MISFITS_MAX = 100;
const EXAMPLES = 3;
/** A list is proposed for this many different values at most, each this short, and each used twice on average. */
const CHOICES_PROPOSED = 12;
const CHOICE_LENGTH = 40;
const LONG_TEXT = 200;

const PARSED = ["checkbox", "date", "number", "currency"] as const;
const probe = (type: (typeof PARSED)[number]): FieldDef => ({ type, apiName: "custom.probe", fieldId: "custom.probe" as FieldId, label: "Value" }) as FieldDef;

const words = (header: string) => header.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const DATE_WORDS = new Set(["date", "day", "renewal", "renews", "expires", "expiry", "since", "start", "end", "due"]);
const MONEY_WORDS = new Set(["mrr", "arr", "acv", "tcv", "ltv", "price", "cost", "spend", "budget", "amount", "revenue", "fee", "salary", "value"]);
/** Digits that name something rather than count it: a sum or an average of them means nothing. */
const CODE_WORDS = new Set(["id", "zip", "postal", "postcode", "code", "phone", "mobile", "fax", "sku", "ein", "vat", "number", "no"]);
const isCode = (header: string) => {
  const w = words(header);
  // "Number of locations" counts; "Account number" names.
  return w.some((x, i) => CODE_WORDS.has(x) && !((x === "number" || x === "no") && w[i + 1] === "of"));
};

/** Each different value of a column, trimmed, with the rows that hold it. */
function valuesOf(records: readonly (readonly string[])[], column: number): Map<string, number> {
  const values = new Map<string, number>();
  for (let r = 1; r < records.length; r++) {
    const cell = (records[r][column] ?? "").trim();
    if (cell) values.set(cell, (values.get(cell) ?? 0) + 1);
  }
  return values;
}

/** The different values as a list would show them: one whatever its case. */
const choicesOf = (values: ReadonlyMap<string, number>) => {
  const choices = new Map<string, string>();
  for (const v of values.keys()) if (!choices.has(v.toLowerCase())) choices.set(v.toLowerCase(), v);
  return [...choices.values()];
};

/** What a column's values are: the narrowest type they all read as, and what each other type would leave out. */
export function typeOf(header: string, values: ReadonlyMap<string, number>): Pick<ColumnProposal, "type" | "misfits" | "tooManyChoices"> {
  if (!values.size) return { type: null, misfits: {} };
  const cells = [...values.keys()];
  const misfits: Partial<Record<NewFieldType, Misfits>> = {};
  for (const type of PARSED) {
    const field = probe(type);
    let rows = 0;
    const examples: string[] = [];
    for (const [cell, n] of values) {
      if (cellFits("", field, cell)) continue;
      rows += n;
      if (examples.length < EXAMPLES) examples.push(cell.slice(0, 60));
      if (rows >= MISFITS_MAX) break;
    }
    if (rows) misfits[type] = { rows: Math.min(rows, MISFITS_MAX), examples };
  }
  const choices = choicesOf(values);
  const long = cells.filter((c) => c.length > LABEL_MAX);
  if (long.length) misfits.picklist = { rows: Math.min(MISFITS_MAX, long.reduce((n, c) => n + values.get(c)!, 0)), examples: long.slice(0, EXAMPLES).map((c) => `${c.slice(0, 60)}…`) };
  const tooMany = choices.length > OPTIONS_MAX ? { tooManyChoices: true as const } : {};
  const has = (set: ReadonlySet<string>) => words(header).some((w) => set.has(w));
  const rows = [...values.values()].reduce((a, b) => a + b, 0);
  // A bare five-digit number reads as a spreadsheet's day count, but only a date column's header says it is one.
  const dayCounts = cells.some((c) => /^\d+$/.test(c)) && !has(DATE_WORDS);
  const type = ((): NewFieldType => {
    if (!misfits.checkbox) return "checkbox";
    if (!misfits.date && !dayCounts) return "date";
    if (!misfits.currency && (cells.some((c) => /[$€£¥₹]|^[A-Z]{3}\b|\b[A-Z]{3}$/.test(c) && cellCurrencies(c)) || has(MONEY_WORDS))) return "currency";
    // A percentage stays as written: a number would drop its sign.
    if (!misfits.number && !isCode(header) && !cells.some((c) => /^0\d|%$/.test(c) || c.replace(/\D/g, "").length > 15)) return "number";
    const numeric = !misfits.number;
    if (!numeric && choices.length > 1 && choices.length <= CHOICES_PROPOSED && rows >= choices.length * 2 && choices.every((c) => c.length <= CHOICE_LENGTH && !c.includes("\n"))) return "picklist";
    return "text";
  })();
  return { type, misfits, ...tooMany };
}

/** `label`, or `label 2`, `label 3`… the first one no field of the object has. */
function freeLabel(object: ImportObject, ext: OrgObjectExtension | undefined, header: string, used: ReadonlySet<string>): string {
  const base = header.trim().replace(/\s+/g, " ").slice(0, LABEL_MAX - 4).trim();
  const taken = new Set([...used, ...baseFields(object).map((f) => f.label.toLowerCase()), ...(ext?.customFields ?? []).filter((f) => f.archivedAt === undefined).map((f) => f.label.toLowerCase())]);
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`;
}

const NAMED_FOR: ReadonlyArray<readonly [ImportObject, readonly string[]]> = [
  ["account", ["company", "account", "organization"]], ["contact", ["contact", "person", "lead"]], ["deal", ["deal", "opportunity", "opp"]],
];

/**
 * What Canon proposes for each column without a field (`mapping` null): its type, its name, and which of the file's
 * records it describes. A header that names the record decides; else values that differ between two rows of one company
 * are not the company's, and values that agree are. `companyColumn` is the one that names each row's company.
 */
export function proposeColumns(
  current: ImportObject, exts: ReadonlyMap<ImportObject, OrgObjectExtension | undefined>, records: readonly (readonly string[])[], columns: readonly number[], companyColumn: number,
): ColumnProposal[] {
  const used = new Map([...exts.keys()].map((o) => [o, new Set<string>()] as const));
  return columns.map((column) => {
    const header = (records[0][column] ?? "").trim() || `Column ${column + 1}`;
    const first = words(header)[0];
    const named = NAMED_FOR.find(([o, names]) => exts.has(o) && names.includes(first))?.[0];
    const perCompany = new Map<string, string>();
    let differs = false;
    if (companyColumn >= 0 && !named) {
      for (let r = 1; r < records.length && !differs; r++) {
        const company = (records[r][companyColumn] ?? "").trim().toLowerCase();
        const cell = (records[r][column] ?? "").trim();
        if (!company || !cell) continue;
        const seen = perCompany.get(company);
        if (seen === undefined) perCompany.set(company, cell);
        else differs = seen !== cell;
      }
    }
    const object = named ?? (differs ? (exts.has("contact") ? "contact" : current) : exts.has("account") ? "account" : current);
    const labels = Object.fromEntries([...exts].map(([o, ext]) => {
      const label = freeLabel(o, ext, header, used.get(o)!);
      used.get(o)!.add(label.toLowerCase());
      return [o, label];
    }));
    return { column, object, labels, ...typeOf(header, valuesOf(records, column)) };
  });
}

/** The fields earlier imports made from a header, for autoMap: live ones, in the order made. */
export function knownHeaders(ext: OrgObjectExtension | undefined): KnownHeaders {
  const live = new Map((ext?.customFields ?? []).filter((f) => f.archivedAt === undefined).map((f) => [f.fieldId as string, f.apiName]));
  const known = new Map<string, string[]>();
  for (const { header, fieldId } of ext?.csvHeaders ?? []) {
    const apiName = live.get(fieldId);
    if (apiName) known.set(header, [...(known.get(header) ?? []), apiName]);
  }
  return known;
}

/**
 * The definition an import runs with once each kept column has its field, the mapping onto them, and the fields to make.
 * A live field of that name is used again when an earlier try of this import made it from the same header. Any other is
 * refused: its values are not this column's. Throws RegistryError.
 */
export function planNewFields(
  object: ImportObject, ext: OrgObjectExtension | undefined, columns: readonly NewColumn[], records: readonly (readonly string[])[], mapping: ImportMapping, reserved: ReadonlySet<string>,
): { def: ResolvedObjectDef; mapping: ImportMapping; planned: PlannedField[]; kept: string[] } {
  const next = [...mapping];
  const planned: PlannedField[] = [];
  const kept: string[] = [];
  const importable = new Set(importColumns(object, resolveObjectDef(STANDARD_OBJECTS[object], ext)).map((f) => f.apiName));
  const keys = columnKeys(records[0]);
  const known = knownHeaders(ext);
  let now = ext;
  for (const { column, label: raw, type } of columns) {
    const header = records[0][column]?.trim();
    if (header === undefined || columns.filter((c) => c.column === column).length > 1) throw new RegistryError("A new field does not fit this file");
    const label = cleanLabel(raw);
    const live = now?.customFields.find((f) => f.archivedAt === undefined && f.label.toLowerCase() === label.toLowerCase());
    if (live) {
      if (live.type !== type || !known.get(keys[column])?.includes(live.apiName) || !importable.has(live.apiName) || next.some((m, i) => m === live.apiName && i !== column)) {
        throw new RegistryError(`There is already a field named ${label}. Match the column to it, or give the new field another name.`);
      }
      next[column] = live.apiName;
      kept.push(live.apiName);
      continue;
    }
    const values = valuesOf(records, column);
    const options = type === "picklist" ? choicesOf(values).filter((c) => c.length <= LABEL_MAX).map((c) => ({ label: unguarded(c).trim() })) : [];
    // Two values that differ only in their spacing would be one option.
    const unique = [...new Map(options.map((o) => [cleanLabel(o.label).toLowerCase(), o])).values()];
    const prose = type === "text" && [...values.keys()].some((c) => c.length > LONG_TEXT || c.includes("\n"));
    const added = addField(object, now, { label, type, ...(type === "picklist" ? { options: unique } : {}), ...(prose ? { multiline: true } : {}) }, reserved);
    now = added.ext;
    next[column] = added.field.apiName;
    planned.push({ field: added.field, header: keys[column] });
    kept.push(added.field.apiName);
  }
  return { def: resolveObjectDef(STANDARD_OBJECTS[object], now), mapping: next, planned, kept };
}

/** The column that names each row's company: its website when there is one, else its name. */
export function companyColumnOf(def: ResolvedObjectDef, header: readonly string[]): number {
  const mapping = autoMap("account", def, header);
  return [mapping.indexOf("domain"), mapping.indexOf("name")].find((i) => i >= 0) ?? -1;
}
