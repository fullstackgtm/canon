// List views and title search over the projector's p_<object> tables. Requests
// are validated by the shared list semantics (src/core/objects/listSpec.ts),
// which the Convex fake evaluates in memory; this file is their SQL.
//
// - Keyset pagination on (sort column, id) with a null-phase bit: rows whose
//   sort cell is empty come after all others, in id order.
// - The total is counted on page 1 and carried in the cursor.
// - Required ids and small lookup matches become a MATERIALIZED CTE, so DuckDB looks the keys up
//   instead of rewriting the query into a full scan (scale-spike/cp0).
// - A request reads the build definitions, the cursors and the rows in one
//   snapshot, so a rebuild that swaps a view mid-request cannot pair one
//   build's columns with another build's table.
import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import {
  cellOf, compileListRequest, compileSearch, compileWonDeals, encodeCursor, fieldColumn, filterGroups, isDepartment, isRegisterObject, listColumns, ListRequestError, rankSearchHits, registerColumn, registerCustomKey, registerListDef,
  registerListRow, SEARCH_DETAIL, CLOSED_DEAL_STAGES, type CompiledCompany, type CompiledFilter, type CompiledList, type CompiledScope, type ListColumn, type ListRequest, type ListResponse, type ListRow,
  type RegisterListResponse, type RegisterObject, type Scalar, type SearchHit, type SearchRequest, type SearchResponse, type WonDeals,
} from "./core/objects/listSpec.ts";
import { byRank, compileTextSearch, linksHidden, TARGET_TITLE, TEXT_AT, TEXT_OBJECTS, TEXT_TARGETS, textFields, textHits, wordPattern, wordProbe, type TextEntry, type TextRecord, type TextSearchRequest, type TextSearchResponse, type TextTarget } from "./core/objects/textSearch.ts";
import { ASSOCIATION_OBJECT, resolveObjectDef, STANDARD_OBJECTS, type ResolvedObjectDef } from "./core/objects/registry.ts";
import { computedColumns } from "./computed.ts";
import { ACTIVITY_TYPES, activityReportDef } from "./core/objects/reportSpec.ts";
import { ACTIVITY_OBJECT } from "./core/kernel/reportLanguage.ts";
import { classifyTitleSql, DEPARTMENT } from "./core/kernel/titles.ts";
import { all, lit } from "./db.ts";
import { HttpError } from "./errors.ts";
import { ident, selectList, viewName, type Column } from "./projection.ts";
import { buildsOf, SHARDS, throughOf } from "./projector.ts";
import type { ListBatchBody, ListBatchResponse } from "./contract.ts";
import type { Workspace } from "./workspace.ts";

export class Sql {
  readonly params: Record<string, DuckDBValue> = {};
  private n = 0;
  constructor(seed?: Sql) {
    if (seed) { Object.assign(this.params, seed.params); this.n = seed.n; }
  }
  param(v: Scalar): string {
    const key = `p${this.n++}`;
    this.params[key] = v;
    return `$${key}`;
  }
  /** A parameter typed like the column it is compared with. */
  value(col: ListColumn, v: Scalar): string {
    return col.kind === "date" ? `CAST(${this.param(v)} AS DATE)` : this.param(v);
  }
}

/** The SQL a list column reads: a `p_<object>` column unless a register list says otherwise. */
export type ColumnSql = (col: ListColumn) => string;
const projectedColumn: ColumnSql = (col) => ident(col.column);

export function filtersSql(filters: readonly CompiledFilter[], render: (f: CompiledFilter) => string): string {
  const { required, alternatives } = filterGroups(filters);
  const and = (group: readonly CompiledFilter[]) => group.map((f) => `(${render(f)})`).join(" AND ");
  const terms = required.map((f) => `(${render(f)})`);
  for (const set of alternatives) terms.push(`(${set.map((term) => `(${and(term)})`).join(" OR ")})`);
  return terms.join(" AND ") || "TRUE";
}

export function filterSql(sql: Sql, f: CompiledFilter, colSql: ColumnSql = projectedColumn): string {
  const c = colSql(f.col);
  switch (f.op) {
    case "empty": return `${c} IS NULL`;
    case "notEmpty": return `${c} IS NOT NULL`;
    case "eq": return `${c} = ${sql.value(f.col, f.value)}`;
    case "neq": return `${c} IS DISTINCT FROM ${sql.value(f.col, f.value)}`;
    case "gt": return `${c} > ${sql.value(f.col, f.value)}`;
    case "gte": return `${c} >= ${sql.value(f.col, f.value)}`;
    case "lt": return `${c} < ${sql.value(f.col, f.value)}`;
    case "lte": return `${c} <= ${sql.value(f.col, f.value)}`;
    case "contains": return `contains(lower(${c}), ${sql.param(f.value)})`;
    case "startsWith": return `starts_with(lower(${c}), ${sql.param(f.value)})`;
    case "in": return `${c} IN (${f.values.map((v) => sql.value(f.col, v)).join(", ")})`;
    case "hasAny": return `list_has_any(${c}, [${f.values.map((v) => sql.param(v)).join(", ")}]::VARCHAR[])`;
    case "hasAll": return `list_has_all(${c}, [${f.values.map((v) => sql.param(v)).join(", ")}]::VARCHAR[])`;
  }
}

/**
 * A visibility scope (CP14, 1.29.0) as SQL: the owner is one of the scope's
 * owners, or empty when it admits unowned records. No owners and no unowned
 * records is FALSE: the caller sees none of the object.
 */
export function scopeSql(sql: Sql, s: CompiledScope, colSql: ColumnSql = projectedColumn): string {
  return ownerSql(sql, `nullif(${colSql(s.col)}, '')`, s);
}

/** Whether the owner in `col` (SQL, empty read as NULL) is inside a scope's owners, or empty when it admits unowned ones. */
function ownerSql(sql: Sql, col: string, s: { owners: readonly string[]; unowned: boolean }): string {
  // A long list (an id scope names up to 5,000 deals) is one escaped literal list in a semi-join, which DuckDB hashes;
  // as thousands of bound parameters it is compared one by one.
  const owned = !s.owners.length ? "FALSE"
    : s.owners.length > 50 ? inList(col, s.owners)
    : `${col} IN (${s.owners.map((o) => sql.param(o)).join(", ")})`;
  return s.unowned ? `(${owned} OR ${col} IS NULL)` : `coalesce(${owned}, FALSE)`;
}

const inList = (col: string, ids: readonly string[]) => `${col} IN (SELECT unnest([${ids.map(lit).join(", ")}]::VARCHAR[]))`;

/**
 * Whether a row of `accounts` is a customer (1.75.0): the SQL of listSpec.ts isCustomerOf. `hasDeals` says whether the
 * workspace's deals are projected; before that no deal is known to be won.
 */
export function customerSql(hasDeals: boolean, wonDeals: WonDeals | undefined): string {
  const seen = compileWonDeals(wonDeals);
  const won = !hasDeals || seen === false || (seen && !seen.owners.length) ? "FALSE"
    : `id IN (SELECT ${ident(fieldColumn("companyId"))} FROM ${ident(viewName("deal"))} WHERE status = 'active' AND ${ident(fieldColumn("isWon"))} AND ${ident(fieldColumn("companyId"))} IS NOT NULL${seen ? ` AND ${inList("id", seen.owners)}` : ""})`;
  return `(CASE customerStatus WHEN 'customer' THEN TRUE WHEN 'not_customer' THEN FALSE ELSE ${won} END)`;
}

function keysetSql(sql: Sql, q: CompiledList, colSql: ColumnSql = projectedColumn): string | null {
  const cur = q.cursor;
  if (!cur) return null;
  const s = colSql(q.sort.col);
  const after = sql.param(cur.id);
  if (cur.nulls || cur.value === null) return `(${s} IS NULL AND id > ${after})`;
  const v = sql.value(q.sort.col, cur.value);
  return `((${s} IS NOT NULL AND (${s} ${q.sort.dir === "asc" ? ">" : "<"} ${v} OR (${s} = ${v} AND id > ${after}))) OR ${s} IS NULL)`;
}

function rowOf(r: Record<string, unknown>, object: string, cols: readonly Column[]): ListRow {
  return {
    id: String(r.id),
    object,
    version: Number(r.version),
    status: r.status as ListRow["status"],
    title: String(r.title),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAt: r.deleted_at === null || r.deleted_at === undefined ? null : Number(r.deleted_at),
    values: Object.fromEntries(cols.map((c) => [c.fieldId, (c.type === "splits" && typeof r[c.name] === "string" ? JSON.parse(r[c.name] as string) : r[c.name] ?? null) as ListRow["values"][string]])),
  };
}

const emptyThrough = () => Object.fromEntries(Array.from({ length: SHARDS }, (_, s) => [String(s), 0]));

export async function listProjected(w: Workspace | null, object: string, req: ListRequest): Promise<ListResponse> {
  if (req.company) throw new HttpError(400, "company predicate requires the contact register");
  if (!w) return { rows: [], nextCursor: null, total: 0, projectedThrough: emptyThrough() };
  return w.snapshot(async (c) => listIn(await listContext(c), object, req));
}

type Builds = Awaited<ReturnType<typeof buildsOf>>;
type Build = NonNullable<ReturnType<Builds["get"]>>;

/** A missing projection requests all fields. Filters and scope may read columns absent from the response. */
function listReferences(q: CompiledList) {
  if (!q.fieldIds) return undefined;
  const refs = new Set(q.fieldIds);
  for (const f of q.filters) refs.add(f.col.fieldId ?? f.col.field);
  if (q.scope) refs.add(q.scope.col.fieldId ?? q.scope.col.field);
  return refs;
}

function projectedComputed(build: Build, builds: Builds, refs?: ReadonlySet<string>) {
  const dependencies = new Set<string>();
  const computed = computedColumns(build.def, (o) => builds.get(o)?.def, "b", (col) => {
    if (col.fieldId) dependencies.add(col.fieldId);
    return `b.${ident(col.column)}`;
  }, refs);
  const withComputed = (from: string) => (computed.cols.length ? `(SELECT b.*${computed.select} FROM ${from} b${computed.joins}) b` : from);
  return { withComputed, dependencies, cols: [...build.cols, ...computed.cols] };
}

/**
 * What a query over one object's records reads, as its list reads them: the
 * rows as a FROM item, the SQL of a list column over them, a filter's SQL, and
 * the predicate for live (not deleted) rows. Reports aggregate over it.
 */
export type ObjectSource = { def: ResolvedObjectDef; from: string; colSql: ColumnSql; filterOf: (sql: Sql, f: CompiledFilter) => string; live: string };

/** Activity branches all expose the same four report columns and internal record identity. */
export function activitySource(parts: readonly string[]): ObjectSource {
  return { def: activityReportDef(), from: `(${parts.join(" UNION ALL ")}) activities`, colSql: projectedColumn, filterOf: (sql, f) => filterSql(sql, f), live: "status = 'active'" };
}

/** The source of `object` in a snapshot: the register for accounts and contacts, else its projection; null when nothing is projected. */
export async function objectSource(c: DuckDBConnection, object: string, refs?: ReadonlySet<string>, wonDeals?: WonDeals, company?: CompiledCompany | null, sql?: Sql): Promise<ObjectSource | null> {
  const builds = await buildsOf(c);
  if (object === ACTIVITY_OBJECT) {
    // Every note, task, call and meeting as one set, typed by which it is (lib/objects/reportSpec.ts activityReportDef).
    const parts = ACTIVITY_TYPES.filter((t) => builds.has(t)).map((t) =>
      `SELECT id, status, title, created_at, updated_at, ${builds.get(t)!.def.byApiName.has("ownerId") ? ident(fieldColumn("ownerId")) : "CAST(NULL AS VARCHAR)"} AS ${ident(fieldColumn("ownerId"))}, ${lit(t)} AS ${ident(fieldColumn("type"))} FROM ${ident(viewName(t))}`);
    if (!parts.length) return null;
    return activitySource(parts);
  }
  if (isRegisterObject(object)) {
    const def = registerListDef(object, builds.get(object)?.def ?? resolveObjectDef(STANDARD_OBJECTS[object]));
    return { def, ...registerSource(object, def, (o) => builds.get(o)?.def, wonDeals, refs, company, sql), live: "deletedAt IS NULL" };
  }
  const build = builds.get(object);
  if (!build) return null;
  return { def: build.def, from: projectedComputed(build, builds, refs).withComputed(ident(viewName(object))), colSql: projectedColumn, filterOf: (sql, f) => filterSql(sql, f), live: "status = 'active'" };
}

async function listContext(c: DuckDBConnection) {
  return { c, builds: await buildsOf(c), through: await throughOf(c) };
}
type ListContext = Awaited<ReturnType<typeof listContext>>;

async function listIn({ c, builds, through }: ListContext, object: string, req: ListRequest): Promise<ListResponse> {
  const build = builds.get(object);
  if (!build) return { rows: [], nextCursor: null, total: 0, projectedThrough: through };
  let q: CompiledList;
  try {
    q = compileListRequest(build.def, req);
  } catch (e) {
    if (e instanceof ListRequestError) throw new HttpError(400, e.message);
    throw e;
  }
  const refs = listReferences(q);
  const { withComputed, dependencies, cols: available } = projectedComputed(build, builds, refs);
  const cols = available.filter((col) => !q.fieldIds || q.fieldIds.has(col.fieldId));
  const keyedColumns = refs ? selectList(build.cols.filter((col) => dependencies.has(col.fieldId) || refs.has(col.fieldId)), "stored") : "*";
  const view = ident(viewName(object));
  const s = ident(q.sort.col.column);
  const isRequired = (f: CompiledFilter) => f.orGroup === undefined && f.anyGroup === undefined;
  const idFilters = q.filters.filter((f) => isRequired(f) && f.col.column === "id");
  const lookupFilter = !idFilters.length && !q.cursor ? q.filters.find((f) => isRequired(f) && (f.op === "eq" || f.op === "in") &&
    f.col.fieldId !== null && build.def.byFieldId.get(f.col.fieldId)?.type === "lookup") : undefined;
  let keyFilters = idFilters;
  let total = q.cursor?.total;
  const predicates = (sql: Sql, filters: CompiledFilter[], withKeyset: boolean) => {
    const where = [`status = ${sql.param(q.deleted ? "deleted" : "active")}`, filtersSql(filters, (f) => filterSql(sql, f))];
    if (q.scope) where.push(scopeSql(sql, q.scope));
    const keyset = withKeyset ? keysetSql(sql, q) : null;
    if (keyset) where.push(keyset);
    return where.join(" AND ");
  };
  if (lookupFilter) {
    const sql = new Sql();
    const lookup = filterSql(sql, lookupFilter);
    if (q.skipCount) {
      // Bounded index-only probe preserves the #1504 materialized lookup plan without running a full count.
      const probe = await all(c, `SELECT 1 FROM ${view} WHERE ${lookup} LIMIT 129`, sql.params);
      if (probe.length <= 128) keyFilters = [lookupFilter];
    } else {
      const visible = predicates(sql, q.filters.filter((f) => f !== lookupFilter), false);
      // The raw count keeps status and visibility out of the index scan without adding a query.
      const [count] = await all(c, `SELECT count(*) AS lookup_rows, count(*) FILTER (WHERE ${visible}) AS n
        FROM ${withComputed(view)} WHERE ${lookup}`, sql.params);
      total = Number(count.n);
      // Keep the lookup as the scan's only predicate; broad pages retain the streaming plan.
      if (Number(count.lookup_rows) <= 128) keyFilters = [lookupFilter];
    }
  }
  /** The query's FROM and WHERE, with or without the keyset predicate; each call binds its own parameters. */
  const scope = (withKeyset: boolean) => {
    const sql = new Sql();
    const where = predicates(sql, q.filters.filter((f) => !keyFilters.includes(f)), withKeyset);
    const cte = keyFilters.length ? `WITH keyed AS MATERIALIZED (SELECT ${keyedColumns} FROM ${view} WHERE ${keyFilters.map((f) => filterSql(sql, f)).join(" AND ")}) ` : "";
    return { sql, head: cte, from: withComputed(keyFilters.length ? "keyed" : view), where };
  };
  const page = scope(true);
  const rows = await all(c,
    `${page.head}SELECT ${selectList(cols)} FROM ${page.from} WHERE ${page.where} ORDER BY ${s} ${q.sort.dir.toUpperCase()} NULLS LAST, id LIMIT ${q.limit + 1}`,
    page.sql.params);
  if (q.skipCount) total = Math.min(rows.length, q.limit);
  else if (total === undefined) {
    const count = scope(false);
    total = Number((await all(c, `${count.head}SELECT count(*) AS n FROM ${count.from} WHERE ${count.where}`, count.sql.params))[0].n);
  }
  const listed = rows.slice(0, q.limit).map((r) => rowOf(r, object, cols));
  const last = listed[listed.length - 1];
  const cell = last ? cellOf(last, q.sort.col) : null;
  const nextCursor = !q.skipCount && rows.length > q.limit && last
    ? encodeCursor({ key: q.key, nulls: cell === null, value: cell as Scalar | null, id: last.id, total })
    : null;
  return { rows: listed, nextCursor, total, projectedThrough: through };
}

/**
 * A list view of the register (docs/cp0-object-layer.md, "One register"): the
 * request a `p_<object>` list takes, over every account or contact the
 * workspace knows, worked or not. Rows deleted on the ledger are left out
 * (`deleted` lists only them). Empty text and empty lists read as empty, as
 * the fake's in-memory evaluation reads them.
 */
export async function listRegister(w: Workspace, object: RegisterObject, req: ListRequest): Promise<RegisterListResponse> {
  return w.snapshot(async (c) => registerIn(await listContext(c), object, req));
}

/** The register id of each stream's row, whatever became of the record (1.67.0). A stream with no row yet is left out. */
export async function registerIds(w: Workspace, object: RegisterObject, streams: readonly string[]): Promise<{ ids: Record<string, string> }> {
  const sql = new Sql();
  const wanted = streams.map((stream) => sql.param(stream)).join(", ");
  const rows = await w.read((c) => all(c, `SELECT stream, id FROM ${object === "account" ? "accounts" : "contacts"} WHERE stream IN (${wanted})`, sql.params));
  return { ids: Object.fromEntries(rows.map((r) => [String(r.stream), String(r.id)])) };
}

async function registerIn({ c, builds, through }: ListContext, object: RegisterObject, req: ListRequest): Promise<RegisterListResponse> {
  // The workspace's definition, as the projector last stored it from Convex, so its custom fields list too (1.22.0).
  const def = registerListDef(object, builds.get(object)?.def ?? resolveObjectDef(STANDARD_OBJECTS[object]));
  let q: CompiledList;
  try {
    q = compileListRequest(def, req, object === "contact" && req.company ? registerListDef("account", builds.get("account")?.def ?? resolveObjectDef(STANDARD_OBJECTS.account)) : undefined);
  } catch (e) {
    if (e instanceof ListRequestError) throw new HttpError(400, e.message);
    throw e;
  }
  return listRegisterIn(c, object, def, q, (o) => builds.get(o)?.def, through, req.wonDeals);
}

export async function listBatch(w: Workspace | null, queries: ListBatchBody["queries"]): Promise<ListBatchResponse> {
  for (const { kind, object, body } of queries) {
    if (kind === "register") {
      if (!isRegisterObject(object)) throw new HttpError(400, "invalid register object");
    } else if (body.company) {
      throw new HttpError(400, "company predicate requires the contact register");
    }
  }
  if (!w) {
    if (queries.some((q) => q.kind === "register")) throw new HttpError(404, "workspace not provisioned");
    return { results: await Promise.all(queries.map((q) => listProjected(null, q.object, q.body))) };
  }
  return w.snapshot(async (c) => {
    const context = await listContext(c);
    const results: ListResponse[] = [];
    for (const { kind, object, body } of queries) {
      if (kind === "register") {
        results.push(await registerIn(context, object as RegisterObject, body));
      } else {
        results.push(await listIn(context, object, body));
      }
    }
    return { results };
  });
}

/** A custom field's value in a register row's `custom` JSON, typed like its list column. The key is `custom.<slug>` (registerCustomKey), safe in a path. */
function customSql(key: string, col: ListColumn): string {
  const path = `'$."${key}"'`;
  const text = `json_extract_string(custom, ${path})`;
  switch (col.kind) {
    case "number": return `TRY_CAST(${text} AS DOUBLE)`;
    case "date": return `TRY_CAST(${text} AS DATE)`;
    case "checkbox": return `TRY_CAST(${text} AS BOOLEAN)`;
    case "multi": {
      const j = `json_extract(custom, ${path})`;
      return `(CASE WHEN json_type(${j}) = 'ARRAY' AND json_array_length(${j}) > 0 THEN from_json(${j}, '["VARCHAR"]') END)`;
    }
    default: return `nullif(${text}, '')`;
  }
}

/** A register list's rows and column SQL: custom fields from `custom`, a contact's account fit, formula and rollup fields computed. */
function registerSource(object: RegisterObject, def: ResolvedObjectDef, defs: (object: string) => ResolvedObjectDef | undefined, wonDeals?: WonDeals, refs?: ReadonlySet<string>, company?: CompiledCompany | null, sql = new Sql()) {
  const computedIds = new Set(def.fields.filter((f) => f.type === "formula").map((f) => f.fieldId as string));
  const companyColumns = new Set(company?.groups?.map((g) => g.column));
  const colSql: ColumnSql = (col) => {
    if (companyColumns.has(col.column)) return ident(col.column);
    if (col.fieldId !== null && computedIds.has(col.fieldId)) return ident(col.column);
    const key = registerCustomKey(col);
    if (key) return customSql(key, col);
    const c = ident(registerColumn(object, col));
    if (isDepartment(object, col)) return classifyTitleSql(DEPARTMENT, `lower(${c})`);
    if (col.kind === "text") return `nullif(${c}, '')`;
    if (col.kind === "date") return `TRY_CAST(${c} AS DATE)`;
    if (col.kind === "multi") return `(CASE WHEN len(${c}) = 0 THEN NULL ELSE ${c} END)`;
    return c;
  };
  // An email matches whatever its case: the register keeps it as written, and the import looks it up lowercased.
  const lower = (v: Scalar) => (typeof v === "string" ? v.toLowerCase() : v);
  // A person's email filter matches any of their emails (1.28.0): the primary, or one of the others, stored lowercased.
  const others = `coalesce(additionalEmails, []::VARCHAR[])`;
  const anyOther = (sql: Sql, values: readonly Scalar[]) => `list_has_any(${others}, [${values.map((v) => sql.param(lower(v))).join(", ")}]::VARCHAR[])`;
  const filterOf = (sql: Sql, f: CompiledFilter) => {
    if (object !== "contact" || f.col.field !== "email") return filterSql(sql, f, colSql);
    const primary = (g: CompiledFilter) => filterSql(sql, g, (col) => `lower(${colSql(col)})`);
    if (f.op === "in") return `(${primary({ ...f, values: f.values.map(lower) })} OR ${anyOther(sql, f.values)})`;
    if (f.op === "eq") return `(${primary({ ...f, value: lower(f.value) })} OR ${anyOther(sql, [f.value])})`;
    if (f.op === "neq") return `(${primary({ ...f, value: lower(f.value) })} AND NOT ${anyOther(sql, [f.value])})`;
    if (f.op === "contains" || f.op === "startsWith") {
      const fn = f.op === "contains" ? "contains" : "starts_with";
      return `(${filterSql(sql, f, colSql)} OR len(list_filter(${others}, lambda e: ${fn}(e, ${sql.param(f.value)}))) > 0)`;
    }
    return filterSql(sql, f, colSql);
  };
  // A contact's account fit and ICPs are its account's, read with it (1.15.0); a deleted account leaves them empty.
  let accountRows = "accounts";
  let groupColumns = "";
  if (company) {
    const accountDef = registerListDef("account", defs("account") ?? resolveObjectDef(STANDARD_OBJECTS.account));
    const accountRefs = new Set([...company.filters, ...(company.groups ?? []).flatMap((g) => g.filters)].map((f) => f.col.field));
    if (company.scope) accountRefs.add(company.scope.col.field);
    const source = registerSource("account", accountDef, defs, wonDeals, accountRefs);
    const where = ["deletedAt IS NULL", filtersSql(company.filters, (f) => source.filterOf(sql, f))];
    if (company.scope) where.push(scopeSql(sql, company.scope, source.colSql));
    const groups = (company.groups ?? []).map(({ column, filters }) =>
      `, (${filters.map((f) => `(${source.filterOf(sql, f)})`).join(" AND ") || "TRUE"}) AS ${ident(column)}`);
    groupColumns = (company.groups ?? []).map(({ column }) => `, a.${ident(column)}`).join("");
    accountRows = `(SELECT *${groups.join("")} FROM ${source.from} WHERE ${where.join(" AND ")})`;
  }
  const fit = !company || company.fields.includes("fit") ? "a.fit" : "CAST(NULL AS DOUBLE)";
  const icps = !company || company.fields.includes("icpIds") ? "a.icpIds" : "CAST(NULL AS VARCHAR[])";
  let needsAccount = !!company || !refs || refs.has("accountFit") || refs.has("accountIcpIds");
  let needsCustomer = !refs || refs.has("isCustomer");
  const computed = computedColumns(def, defs, "t", (col) => {
    if (col.field === "isCustomer") needsCustomer = true;
    if (col.field === "accountFit" || col.field === "accountIcpIds") needsAccount = true;
    return colSql(col);
  }, refs);
  const rows0 = object === "account"
    ? !needsCustomer ? "accounts" : `(SELECT *, ${customerSql(defs("deal") !== undefined, wonDeals)} AS isCustomer FROM accounts)`
    : !needsAccount ? "contacts" : `(SELECT c.*, ${fit} AS accountFit, ${icps} AS accountIcpIds${groupColumns} FROM contacts c ${company?.required ? "INNER" : "LEFT"} JOIN ${accountRows} a ON a.id = c.accountId AND a.deletedAt IS NULL)`;
  // Formula and rollup fields (CP7c) are computed over the register rows, so they filter and sort like the row's own columns.
  const from = computed.cols.length ? `(SELECT t.*${computed.select} FROM ${rows0} t${computed.joins}) ${object}s` : `${rows0} ${object}s`;
  return { from, colSql, filterOf, computed };
}

async function listRegisterIn(
  c: DuckDBConnection, object: RegisterObject, def: ResolvedObjectDef, q: CompiledList, defs: (object: string) => ResolvedObjectDef | undefined,
  through: ListContext["through"], wonDeals?: WonDeals,
): Promise<RegisterListResponse> {
  const sourceSql = new Sql();
  const { from: table, colSql, filterOf, computed } = registerSource(object, def, defs, wonDeals, listReferences(q), q.company, sourceSql);
  const dates = computed.cols.filter((col) => col.type === "date" && (!q.fieldIds || q.fieldIds.has(col.fieldId))).map((col) => `CAST(${ident(col.name)} AS VARCHAR) AS ${ident(col.name)}`);
  let selection = dates.length ? `* REPLACE (${dates.join(", ")})` : "*";
  if (q.fieldIds) {
    const names = new Set(["id", "stream", "ledgerVersion", "updatedAt", "deletedAt", object === "account" ? "name" : "fullName"]);
    if (object === "contact") names.add("accountId").add("viaAccountId").add("viaTargetId");
    for (const col of listColumns(def).values()) {
      if (col.fieldId === null || !q.fieldIds.has(col.fieldId)) continue;
      const field = def.byFieldId.get(col.fieldId)!;
      if (field.type !== "formula") names.add(registerColumn(object, col));
      else if (field.returns !== "date") names.add(col.column);
    }
    selection = [...Array.from(names, ident), ...dates].join(", ");
  }
  const s = colSql(q.sort.col);
  const scope = (withKeyset: boolean) => {
    const sql = new Sql(sourceSql);
    // The recycle bin leaves out rows merged into another (1.23.0): they come back by undoing the merge, not by a restore.
    const where = [q.deleted ? "deletedAt IS NOT NULL AND mergedInto IS NULL" : "deletedAt IS NULL", filtersSql(q.filters, (f) => filterOf(sql, f))];
    if (q.scope) where.push(scopeSql(sql, q.scope, colSql));
    const keyset = withKeyset ? keysetSql(sql, q, colSql) : null;
    if (keyset) where.push(keyset);
    return { sql, where: where.join(" AND ") };
  };
  const page = scope(true);
  const rows = await all(c, `SELECT ${selection} FROM ${table} WHERE ${page.where} ORDER BY ${s} ${q.sort.dir.toUpperCase()} NULLS LAST, id LIMIT ${q.limit + 1}`, page.sql.params);
  let total: number;
  if (q.skipCount) total = Math.min(rows.length, q.limit);
  else if (q.cursor) total = q.cursor.total;
  else {
    const count = scope(false);
    total = Number((await all(c, `SELECT count(*) AS n FROM ${table} WHERE ${count.where}`, count.sql.params))[0].n);
  }
  const listed = rows.slice(0, q.limit).map((r) => registerListRow(object, def, r, q.fieldIds));
  const last = listed[listed.length - 1];
  const cell = last ? cellOf(last, q.sort.col) : null;
  const nextCursor = !q.skipCount && rows.length > q.limit && last
    ? encodeCursor({ key: q.key, nulls: cell === null, value: cell as Scalar | null, id: last.id, total })
    : null;
  return { rows: listed, nextCursor, total, projectedThrough: through };
}

export async function searchProjected(w: Workspace | null, req: SearchRequest): Promise<SearchResponse> {
  let s: ReturnType<typeof compileSearch>;
  try {
    s = compileSearch(req);
  } catch (e) {
    if (e instanceof ListRequestError) throw new HttpError(400, e.message);
    throw e;
  }
  if (!w) return { hits: [], projectedThrough: emptyThrough() };
  const want = (o: string) => !s.objects || s.objects.includes(o);
  const top = (title: string, updated: string, id = "id", first = "") => `ORDER BY ${first}starts_with(lower(${title}), $q) DESC, ${updated} DESC, ${id} LIMIT ${s.perObject}`;
  /** An object's visibility scope over its owner column (SQL), as an AND clause; an object with a scope and no owner column finds nothing. */
  const scoped = (object: string, ownerCol: string | null, params: Record<string, DuckDBValue>, sql = new Sql()) => {
    const scope = s.scopes[object];
    if (!scope) return "";
    if (!ownerCol) return " AND FALSE";
    const clause = ownerSql(sql, `nullif(${ownerCol}, '')`, scope);
    // Sql names its parameters p0, p1, ..., apart from the search's own $q.
    Object.assign(params, sql.params);
    return ` AND ${clause}`;
  };
  return w.snapshot(async (c) => {
    const through = await throughOf(c);
    const hits: SearchHit[] = [];
    const add = (object: string, rows: Record<string, unknown>[], detail: readonly string[]) => {
      for (const r of rows) {
        const hit: SearchHit = { object, id: String(r.id), title: String(r.title), updatedAt: Number(r.updated_at) };
        if (detail.length) hit.detail = Object.fromEntries(detail.map((f) => [f, (r[f] ?? null) as Scalar | null]));
        hits.push(hit);
      }
    };
    // A bounded raw-row sample can prove enough prefixes; otherwise use the original single scan.
    const canProbe = !Object.keys(s.scopes).length && !s.company;
    const recentTop = (updated: string, id: string, limit: number) => `ORDER BY ${updated} DESC, ${id} LIMIT ${limit}`;
    const ranked = async (title: string, match: string, params: Record<string, DuckDBValue>, sample: string, query: (predicate: string, prefixOnly: boolean) => string) => {
      const prefix = `starts_with(lower(${title}), $q)`;
      const enough = canProbe && (await all(c, sample, { q: s.q })).length === s.perObject;
      return all(c, query(enough ? prefix : match, enough), params);
    };
    // Accounts and contacts come from the register, worked or not; `p_account`/`p_contact` hold worked ones only.
    // Edge streams are not records anyone searches for.
    for (const [object, build] of [...(await buildsOf(c))].filter(([o]) => want(o) && !isRegisterObject(o) && o !== ASSOCIATION_OBJECT)) {
      const detail = (SEARCH_DETAIL[object] ?? []).filter((f) => build.def.byApiName.has(f));
      const cols = detail.map((f) => `, ${ident(fieldColumn(build.def.byApiName.get(f)!.fieldId))} AS ${ident(f)}`).join("");
      const params: Record<string, DuckDBValue> = { q: s.q };
      const field = s.scopes[object]?.field;
      const owner = field && field !== "id" ? build.def.byApiName.get(field) : undefined;
      const scope = scoped(object, field === "id" ? "id" : owner ? ident(fieldColumn(owner.fieldId)) : null, params);
      add(object, await all(c, `SELECT id, title, updated_at${cols} FROM ${ident(viewName(object))} WHERE status = 'active' AND contains(lower(title), $q)${scope} ${top("title", "updated_at", "id", object === "deal" && detail.includes("stage") ? `coalesce(${ident(fieldColumn(build.def.byApiName.get("stage")!.fieldId))} IN (${CLOSED_DEAL_STAGES.map((v) => `'${v}'`).join(", ")}), false), ` : "")}`, params), detail);
    }
    if (want("account")) {
      const params: Record<string, DuckDBValue> = { q: s.q };
      const scope = scoped("account", "ownerId", params);
      const sample = `SELECT 1 FROM (SELECT name, deletedAt FROM accounts LIMIT 4096) sampled
        WHERE deletedAt IS NULL AND starts_with(lower(name), $q) LIMIT ${s.perObject}`;
      add("account", await ranked("name", "contains(lower(name), $q) OR contains(lower(domain), $q)", params, sample, (predicate, prefixOnly) =>
        `SELECT id, name AS title, updatedAt AS updated_at, domain FROM accounts
          WHERE deletedAt IS NULL${scope} AND (${predicate}) ${prefixOnly ? recentTop("updatedAt", "id", s.perObject) : top("name", "updatedAt")}`), SEARCH_DETAIL.account);
    }
    if (want("contact")) {
      const params: Record<string, DuckDBValue> = { q: s.q };
      const sql = new Sql();
      const scope = scoped("contact", "p.ownerId", params, sql);
      const companyScope = s.company?.scope ? ` AND ${scopeSql(sql, s.company.scope, (col) => `a.${ident(registerColumn("account", col))}`)}` : "";
      Object.assign(params, sql.params);
      const companyName = !s.company || s.company.name ? "a.name" : "CAST(NULL AS VARCHAR)";
      const companyLive = s.company ? " AND a.deletedAt IS NULL" : "";
      const match = `contains(lower(p.fullName), $q) OR contains(lower(p.email), $q)
        OR contains(array_to_string(coalesce(p.additionalEmails, []::VARCHAR[]), ' '), $q)`;
      const sample = `SELECT 1 FROM (SELECT fullName, deletedAt FROM contacts LIMIT 4096) p
        WHERE p.deletedAt IS NULL AND starts_with(lower(p.fullName), $q) LIMIT ${s.perObject}`;
      add("contact", await ranked("p.fullName", match, params, sample, (predicate, prefixOnly) => {
        const order = prefixOnly ? recentTop("p.updatedAt", "p.id", s.perObject) : top("p.fullName", "p.updatedAt", "p.id");
        return `SELECT p.id, p.fullName AS title, p.updatedAt AS updated_at, nullif(p.email, '') AS email, ${companyName} AS company
          FROM (SELECT p.id, p.fullName, p.updatedAt, p.email, p.accountId FROM contacts p
            WHERE p.deletedAt IS NULL${scope} AND (${predicate}) ${order}) p
          LEFT JOIN accounts a ON a.id = p.accountId${companyLive}${companyScope}
          ${order}`;
      }), SEARCH_DETAIL.contact);
    }
    return { hits: rankSearchHits(hits, s), projectedThrough: through };
  });
}

/**
 * The words of a deal's notes and of logged notes, calls, meetings and tasks (core/objects/textSearch.ts), each as the
 * record to open. One snapshot reads the entries inside their scopes, then names the records they are about that the
 * caller sees: accounts and people from the register, deals and leads from their projections.
 */
export async function searchText(w: Workspace | null, req: TextSearchRequest): Promise<TextSearchResponse> {
  let s: ReturnType<typeof compileTextSearch>;
  try {
    s = compileTextSearch(req);
  } catch (e) {
    if (e instanceof ListRequestError) throw new HttpError(400, e.message);
    throw e;
  }
  if (!w) return { hits: [], projectedThrough: emptyThrough() };
  return w.snapshot(async (c) => {
    const through = await throughOf(c);
    if (!s.words.length) return { hits: [], projectedThrough: through };
    const builds = await buildsOf(c);
    /** A projected object's column by apiName, or null when its table has none or the caller may not read it. */
    const column = (object: string, field: string) => {
      const f = s.hides(object, field) ? undefined : builds.get(object)?.def.byApiName.get(field);
      return f ? ident(fieldColumn(f.fieldId)) : null;
    };
    /** An object's visibility scope as an AND clause; one that names a column the object has not finds nothing. */
    const scoped = (sql: Sql, object: string, ownerCol: string | undefined) => {
      const scope = s.scopes[object];
      if (!scope) return "";
      const col = scope.field === "id" ? "id" : ownerCol;
      return col ? ` AND ${ownerSql(sql, `nullif(${col}, '')`, scope)}` : " AND FALSE";
    };
    const projectedScope = (sql: Sql, object: string) => {
      const owner = builds.get(object)?.def.byApiName.get(s.scopes[object]?.field ?? "");
      return scoped(sql, object, owner && ident(fieldColumn(owner.fieldId)));
    };
    /** The live records of `object` the caller sees: accounts and people from the register, the rest from their projections. */
    const seen = (sql: Sql, object: string, columns: string) => (isRegisterObject(object)
      ? `SELECT ${columns} FROM ${object}s WHERE "deletedAt" IS NULL${scoped(sql, object, `"ownerId"`)}`
      : `SELECT ${columns} FROM ${ident(viewName(object))} WHERE status = 'active'${projectedScope(sql, object)}`);
    // Everything an activity can be about: the four it opens, and the workspace's own objects still in use.
    const targets = ["account", "contact", ...[...builds.keys()].filter((o) => o === "deal" || o === "lead" || (o !== ASSOCIATION_OBJECT && !(o in STANDARD_OBJECTS) && builds.get(o)!.def.archivedAt === undefined))];
    const edges = builds.has(ASSOCIATION_OBJECT) ? `SELECT ${ident(fieldColumn("fromId"))} AS "fromId", ${ident(fieldColumn("toId"))} AS "toId" FROM ${ident(viewName(ASSOCIATION_OBJECT))} WHERE status = 'active' AND ${ident(fieldColumn("association"))} = 'activity_target'` : null;
    const entries: TextEntry[] = [];
    for (const object of TEXT_OBJECTS) {
      const def = builds.get(object)?.def;
      const fields = def ? textFields(def, s) : [];
      if (!fields.length) continue;
      // An entry of an object not asked for has to open a record of one that is, by a link the caller may read; that is decided before the limit too.
      const opens = !s.objects || s.objects.includes(object) ? null : TEXT_TARGETS.flatMap(([t, field]) => (s.objects!.includes(t) && targets.includes(t) && !(field && s.hides(object, field)) && !s.hides(t, TARGET_TITLE[t]) ? [t] : []));
      if (opens && (object === "deal" || !opens.length)) continue;
      const sql = new Sql();
      const words = s.words.map((word) => `contains(lower(words), ${sql.param(wordProbe(word))}) AND regexp_matches(words, ${sql.param(wordPattern(word))}, 'i')`).join(" AND ");
      const at = object === "deal" ? "updated_at" : (TEXT_AT[object] && column(object, TEXT_AT[object]) && `coalesce(${column(object, TEXT_AT[object])}, created_at)`) || "created_at";
      const links = object === "deal" ? { companyId: column(object, "companyId") } : Object.fromEntries(TEXT_TARGETS.flatMap(([, field]) => (field ? [[field, column(object, field)]] : [])));
      // An activity about records the caller sees none of is left out before the limit, so it changes neither the hits nor how many there are.
      const lookups = TEXT_TARGETS.flatMap(([, field]) => (field && def!.byApiName.has(field) ? [`nullif(${ident(fieldColumn(def!.byApiName.get(field)!.fieldId))}, '')`] : []));
      const about = [...lookups.map((col) => `SELECT id AS entry, ${col} AS target FROM found WHERE ${col} IS NOT NULL`), ...(edges ? [`SELECT "fromId", "toId" FROM (${edges}) WHERE "fromId" IN (SELECT id FROM found)`] : [])];
      // What a hidden link holds must not change the answer, so then only a record seen by a readable link admits the entry.
      const strict = opens !== null || linksHidden(object, s);
      const readable = opens ?? targets.filter((t) => { const field = TEXT_TARGETS.find(([o]) => o === t)?.[1]; return !field || !s.hides(object, field); });
      if (object !== "deal" && strict && (!about.length || !readable.length)) continue;
      const admitted = object === "deal" || !about.length ? "" : `
        WHERE ${strict ? "" : "id NOT IN (SELECT entry FROM about) OR "}id IN (SELECT entry FROM about WHERE target IN (${readable.map((t) => seen(sql, t, "id")).join(" UNION ALL ")}))`;
      const found = await all(c, `WITH found AS MATERIALIZED (
          SELECT * FROM (SELECT *, ${at} AS happened, concat_ws(chr(10), ${fields.map((f) => ident(fieldColumn(f.fieldId))).join(", ")}) AS words FROM ${ident(viewName(object))} WHERE status = 'active'${projectedScope(sql, object)})
          WHERE ${words})${admitted ? `, about AS MATERIALIZED (${about.join(" UNION ALL ")})` : ""}
        SELECT id, title, updated_at, happened, ${fields.map((f, i) => `${ident(fieldColumn(f.fieldId))} AS text${i}`).join(", ")}${Object.entries(links).map(([field, col]) => `, ${col ?? "CAST(NULL AS VARCHAR)"} AS ${ident(field)}`).join("")}
        FROM found${admitted} ORDER BY contains(lower(words), ${sql.param(s.phrase)}) DESC, happened DESC, id LIMIT ${s.limit}`, sql.params);
      for (const r of found) {
        const link = (field: string) => (r[field] ? [String(r[field])] : []);
        entries.push({
          object, id: String(r.id), title: String(r.title), updatedAt: Number(r.updated_at), at: Number(r.happened),
          texts: fields.flatMap((f, i) => (r[`text${i}`] ? [{ field: f.apiName, text: String(r[`text${i}`]) }] : [])),
          refs: object === "deal" ? { deal: [String(r.id)] } : Object.fromEntries(TEXT_TARGETS.map(([target, field]) => [target, field ? link(field) : []])),
          companyId: link("companyId")[0] ?? null,
        });
      }
    }
    const top = entries.sort(byRank(s)).slice(0, s.limit);
    const activities = top.filter((e) => e.object !== "deal");
    if (activities.length && edges) {
      const sql = new Sql();
      const links = await all(c, `${edges} AND ${ident(fieldColumn("fromId"))} IN (${activities.map((e) => sql.param(e.id)).join(", ")}) ORDER BY created_at, id`, sql.params);
      for (const e of activities) {
        const to = links.filter((x) => x.fromId === e.id).map((x) => String(x.toId));
        // An edge repeats a lookup, so a hidden lookup hides it too.
        for (const [target, field] of TEXT_TARGETS) if (!field || !s.hides(e.object, field)) e.refs[target] = [...(e.refs[target] ?? []), ...to];
      }
    }
    const records: Record<TextTarget, Map<string, TextRecord>> = { deal: new Map(), contact: new Map(), account: new Map(), lead: new Map() };
    const name = async (object: TextTarget, ids: readonly (string | null | undefined)[]) => {
      const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
      if (!wanted.length || s.hides(object, TARGET_TITLE[object]) || !targets.includes(object)) return;
      const sql = new Sql();
      const company = object === "contact" && !s.hides("contact", "accountId") ? `"accountId"` : object === "deal" ? column("deal", "companyId") : null;
      const title = isRegisterObject(object) ? `${object === "account" ? "name" : `"fullName"`} AS title, "updatedAt" AS updated_at` : "title, updated_at";
      for (const r of await all(c, `${seen(sql, object, `id, ${title}, ${company ?? "NULL"} AS company`)} AND id IN (${wanted.map((id) => sql.param(id)).join(", ")})`, sql.params)) {
        records[object].set(String(r.id), { title: String(r.title), updatedAt: Number(r.updated_at), companyId: r.company ? String(r.company) : null });
      }
    };
    for (const [target] of TEXT_TARGETS) if (target !== "account") await name(target, top.flatMap((e) => e.refs[target] ?? []));
    await name("account", [...top.flatMap((e) => [...(e.refs.account ?? []), e.companyId]), ...[...records.deal.values(), ...records.contact.values()].map((r) => r.companyId)]);
    return { hits: textHits(top, records, s), projectedThrough: through };
  });
}
