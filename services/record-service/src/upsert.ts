// Account and contact upserts with Salesforce identity (contract 1.2.0).
//
// Matching runs in JS inside the single writer: load every existing row the
// batch could match (by sfId, natural key and computed id), resolve each
// record to a target row or a rejection, diff field by field, then write the
// final rows, field history and outbox rows in a few set-based statements.
// Because the writer is single, sfId uniqueness per object holds without a
// unique index.
import { createHash } from "node:crypto";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { MergeHints, UpsertAccountsBody, UpsertContactsBody, UpsertResult } from "./contract.ts";
import { all, lit } from "./db.ts";
import { domainMatchSql } from "./contactLinks.ts";
import { HttpError } from "./errors.ts";
import { countryKeySql } from "./core/kernel/dimensions.ts";
import { industryKeySql } from "./core/kernel/industries.ts";
import { showsNewAddress } from "./core/canon/policy.ts";
import { DEPARTMENT, SENIORITY, classifyTitleSql } from "./core/kernel/titles.ts";
import { ownerAdmitted } from "./core/objects/listSpec.ts";
import { loadSurvivors, redirectsForIds } from "./survivors.ts";
import { LEDGER_OWNED, lacksContactId } from "./register.ts";
import type { Workspace } from "./workspace.ts";

const h = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 20);
export const normDomain = (d: string) =>
  d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
export const accountIdFor = (domain: string) => `acc_${h(normDomain(domain))}`;
export const contactIdFor = (accountId: string, c: { email?: string; linkedinUrl?: string; fullName: string }) =>
  `con_${h(c.email ? `e:${c.email.toLowerCase()}` : c.linkedinUrl ? `l:${c.linkedinUrl.toLowerCase()}` : `n:${accountId}:${c.fullName.toLowerCase()}`)}`;

type Rejected = UpsertResult["rejected"][number];
type Row = Record<string, unknown> & { id: string; fieldUpdatedAt: Record<string, number>; version: number };
type HistoryRow = { object: string; id: string; field: string; oldValue: string | null; newValue: string | null };
type ChangeRow = { object: string; id: string; values: Record<string, unknown> };

/**
 * Link the unlinked contacts `scope` names (by contact id, or by the account domain they'd
 * take) to the account their email's domain names (contactLinks.ts). Each link gets a
 * history row and an outbox row from the "domain" source.
 */
export async function linkContactsByDomain(c: DuckDBConnection, now: number, scope: { contactIds?: readonly string[]; domains?: readonly string[] }) {
  const domains = new Set(scope.domains ?? []);
  if (scope.contactIds?.length) {
    const waiting = await all(c, `SELECT DISTINCT lower(split_part(email, '@', 2)) AS d FROM contacts
      WHERE id IN (${scope.contactIds.map(lit).join(", ")}) AND accountId = '' AND email LIKE '%@%'`);
    for (const r of waiting) domains.add(String(r.d));
  }
  if (!domains.size) return [];
  const matches = domainMatchSql([...domains].map(lit).join(", "));
  const rows = await all(c, matches);
  if (!rows.length) return [];
  await c.run(`UPDATE contacts SET accountId = m.accountId, updatedAt = $now, version = version + 1 FROM (${matches}) m WHERE contacts.id = m.contactId`, { now });
  await writeHistory(c, rows.map((r) => ({ object: "contact", id: String(r.contactId), field: "accountId", oldValue: "", newValue: String(r.accountId) })), "domain", "link:domain", now);
  await writeChanges(c, rows.map((r) => ({ object: "contact", id: String(r.contactId), values: { accountId: String(r.accountId) } })), "edit", "domain", now);
  return rows.map((r) => String(r.contactId));
}

// ---------- idempotency ----------

/**
 * The stored answer for a key. With `request` (a hash of what the call
 * applies), a key stored for a different request is a 409; keys stored
 * before hashes were kept answer as before. Only create-only account
 * upserts bind a key to the payload. Ordinary account, contact and object
 * imports replay by key even when a retry carries updated fields.
 */
export async function priorResult<T>(c: DuckDBConnection, key: string, request?: string): Promise<T | undefined> {
  const r = (await all(c, `SELECT result, request FROM idempotency WHERE key = $k LIMIT 1`, { k: key }))[0];
  if (!r) return undefined;
  if (request !== undefined && r.request != null && r.request !== request)
    throw new HttpError(409, `idempotency key ${key.slice(key.indexOf(":") + 1)} was already used for a different request`);
  return JSON.parse(String(r.result)) as T;
}

/** Replay the original write counts, but links in an old receipt must still open the surviving rows. */
async function replayUpsert(c: DuckDBConnection, table: "accounts" | "contacts", prior: UpsertResult, follow?: boolean) {
  if (!follow) return prior.originals ? { ...prior, ids: [...new Set(prior.originals)], landed: prior.originals } : prior;
  const original = prior.originals ?? prior.landed;
  const redirects = await redirectsForIds(c, table, original ?? prior.ids);
  if (!redirects.size && !prior.originals) return prior;
  const live = (id: string) => redirects.get(id) === null ? [] : [redirects.get(id) ?? id];
  const ids = [...new Set((original ?? prior.ids).flatMap(live))];
  const landed = original?.flatMap(live);
  return { ...prior, ids, originals: original, redirected: true, landed: landed?.length === prior.landed?.length ? landed : undefined };
}

export async function saveResult(c: DuckDBConnection, key: string, result: unknown, opts: { request?: string; ts?: number } = {}) {
  await c.run(`INSERT INTO idempotency (key, result, ts, request) VALUES ($k, $r, $ts, $req)`,
    { k: key, r: JSON.stringify(result), ts: opts.ts ?? Date.now(), req: opts.request ?? null });
}

// ---------- shared writers ----------

const str = (v: unknown) => (v === null || v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v));
export const parseFua = (v: unknown): Record<string, number> => {
  if (!v) return {};
  try {
    return typeof v === "string" ? JSON.parse(v) : (v as Record<string, number>);
  } catch {
    return {};
  }
};
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** A history row with the actor and source that set its value. */
export type AttributedHistory = HistoryRow & { actor: string; source: string };
/** An outbox row with its op and the source its values came from. */
export type AttributedChange = ChangeRow & { op: string; origin: string };

export const writeHistory = (c: DuckDBConnection, rows: HistoryRow[], actor: string, source: string, now: number) =>
  writeHistoryRows(c, rows.map((r) => ({ ...r, actor, source })), now);

export async function writeHistoryRows(c: DuckDBConnection, rows: AttributedHistory[], now: number) {
  if (!rows.length) return;
  const shape = JSON.stringify({ object: "VARCHAR", id: "VARCHAR", field: "VARCHAR", oldValue: "VARCHAR", newValue: "VARCHAR", actor: "VARCHAR", source: "VARCHAR", ord: "BIGINT" });
  await c.run(`INSERT INTO field_history (seq, object, id, field, oldValue, newValue, actorId, ts, source)
    SELECT nextval('history_seq'), object, id, field, oldValue, newValue, actor, $now, source
    FROM (SELECT unnest(from_json($j, '[${shape}]'), recursive := true)) ORDER BY ord`,
  { j: JSON.stringify(rows.map((r, ord) => ({ ...r, ord }))), now });
}

export const writeChanges = (c: DuckDBConnection, rows: ChangeRow[], op: string, origin: string, now: number) =>
  writeChangeRows(c, rows.map((r) => ({ ...r, op, origin })), now);

export async function writeChangeRows(c: DuckDBConnection, rows: AttributedChange[], now: number) {
  if (!rows.length) return;
  // Assign seqs one statement per row block in a deterministic order.
  const shape = JSON.stringify({ object: "VARCHAR", id: "VARCHAR", op: "VARCHAR", fields: "VARCHAR", origin: "VARCHAR", ord: "BIGINT" });
  await c.run(`INSERT INTO changes (seq, object, id, op, fields, ts, origin)
    SELECT nextval('change_seq'), object, id, op, fields::JSON, $now, origin
    FROM (SELECT unnest(from_json($j, '[${shape}]'), recursive := true)) ORDER BY ord`,
  { j: JSON.stringify(rows.map(({ values, ...r }, ord) => ({ ...r, fields: JSON.stringify(values), ord }))), now });
}

const inList = (xs: Iterable<string>) => {
  const arr = [...new Set(xs)];
  return arr.length ? arr.map(lit).join(",") : "NULL";
};

// ---------- accounts ----------

/** Account fields that affect fit directly or through buyer links. */
const ACCOUNT_SCORED: ReadonlySet<string> = new Set(["industry", "country", "employees", "domain"]);
const ACCOUNT_FIELDS = ["name", "industry", "employees", "country", "linkedinUrl", "status", "ownerId", "segmentIds"] as const;
const ACCOUNT_ALL = `id, sfId, domain, name, industry, employees, country, linkedinUrl, status, ownerId, segmentIds, fieldUpdatedAt, version, stream, mergedInto`;
const ACCOUNT_SHAPE = JSON.stringify({
  id: "VARCHAR", sfId: "VARCHAR", domain: "VARCHAR", name: "VARCHAR", industry: "VARCHAR", employees: "INTEGER", country: "VARCHAR",
  linkedinUrl: "VARCHAR", status: "VARCHAR", ownerId: "VARCHAR", segmentIds: "VARCHAR[]", fieldUpdatedAt: "VARCHAR", version: "INTEGER",
});

/** Resolves records to target rows by matchBy keys, tracking pending rows so later records in a batch see earlier ones. */
class Index {
  rows = new Map<string, Row>();
  private primaries = new Map<string, Set<string>>();
  private aliases = new Map<string, string>();
  private keys = new Map<string, Map<string, string>>(); // key name -> value -> id
  private keyNames: string[];
  constructor(keyNames: string[]) {
    this.keyNames = keyNames;
    for (const k of keyNames) this.keys.set(k, new Map());
  }
  add(r: Row) {
    this.rows.set(r.id, r);
    for (const k of this.keyNames) {
      const v = this.norm(k, r[k]);
      if (k === "email") {
        if (v) this.addPrimary(v, r.id);
        for (const alias of (r.additionalEmails as string[] | null) ?? []) {
          const email = alias.toLowerCase();
          const prior = this.aliases.get(email);
          if (!prior || r.id < prior) this.aliases.set(email, r.id);
        }
      } else if (v) this.keys.get(k)!.set(v, r.id);
    }
  }
  private addPrimary(email: string, id: string) {
    const ids = this.primaries.get(email) ?? new Set<string>();
    this.primaries.set(email, ids.add(id));
  }
  /** Re-key a row after a key field changed. */
  rekey(r: Row, k: string, oldV: unknown) {
    const o = this.norm(k, oldV);
    const v = this.norm(k, r[k]);
    if (k === "email") {
      if (o) this.primaries.get(o)?.delete(r.id);
      if (v) this.addPrimary(v, r.id);
      return;
    }
    if (o && this.keys.get(k)!.get(o) === r.id) this.keys.get(k)!.delete(o);
    if (v) this.keys.get(k)!.set(v, r.id);
  }
  find(k: string, v: unknown): Row | undefined {
    const n = this.norm(k, v);
    if (n && k === "email") {
      const id = [...(this.primaries.get(n) ?? [])].sort()[0] ?? this.aliases.get(n);
      return id ? this.rows.get(id) : undefined;
    }
    const id = n ? this.keys.get(k)?.get(n) : undefined;
    return id ? this.rows.get(id) : undefined;
  }
  private norm(k: string, v: unknown) {
    if (v === null || v === undefined || v === "") return null;
    return k === "email" || k === "linkedinUrl" ? String(v).toLowerCase() : String(v);
  }
}

const unresolved = "The merged record is not available. Try again after the merge finishes.";

function personKey(name: string) {
  const parts = name.trim().toLowerCase().split(/\s+/);
  return parts.length >= 2 ? `${parts[0]} ${parts.at(-1)}` : "";
}

function samePerson(name: string, row: Row) {
  const key = personKey(name);
  return key !== "" && key === personKey(String(row.fullName));
}

/**
 * Two rows can hold one key (two CRM records of one company), and the last one added to an index wins. So a live row
 * comes after an archived or merged one, and the lowest id last. Without it the choice follows the table's order,
 * which any write changes.
 */
const BEST_LAST = "ORDER BY mergedInto IS NULL, deletedAt IS NULL, id DESC";

/** A live key wins over a merged alias. Only the live index can receive changes. */
class Matches extends Index {
  private hidden: Index;
  private redirects: Map<string, string | null>;

  constructor(keys: string[], existing: Record<string, unknown>[], redirects: Map<string, string | null> | false | undefined) {
    super(keys);
    this.hidden = new Index(keys);
    this.redirects = redirects || new Map();
    for (const r of existing) (!redirects || r.mergedInto == null ? this : this.hidden).add(toRow(r));
  }

  hasId(id: string) {
    return this.rows.has(id) || this.hidden.rows.has(id);
  }

  resolve(id: string) {
    return this.rows.get(this.redirects.get(id) ?? id);
  }

  alias(k: string, v: unknown) {
    return super.find(k, v) ? undefined : this.hidden.find(k, v);
  }

  original(k: string, v: unknown) {
    return super.find(k, v) ?? this.hidden.find(k, v);
  }

  originalId(order: readonly string[], record: Record<string, unknown>) {
    for (const key of order) {
      const row = this.original(key, record[key]);
      if (row) return row.id;
    }
  }

  override find(k: string, v: unknown) {
    const row = this.original(k, v);
    return row && this.resolve(row.id);
  }
}

function toRow(r: Record<string, unknown>): Row {
  return { ...r, id: String(r.id), fieldUpdatedAt: parseFua(r.fieldUpdatedAt), version: Number(r.version) };
}

/** Fill-only upserts leave an existing row's non-empty values alone. */
function keep(fill: "all" | "missing" | undefined, existed: boolean, current: unknown): boolean {
  if (fill !== "missing" || !existed) return false;
  return !(current === undefined || current === null || current === "" || (Array.isArray(current) && !current.length));
}

function matchOrder(merge: MergeHints | undefined, natural: string[]): string[] {
  return merge?.matchBy ?? ["sfId", ...natural];
}

export async function upsertAccounts(ws: Workspace, body: UpsertAccountsBody): Promise<UpsertResult> {
  const key = `accounts.upsert:${body.idempotencyKey}`;
  const order = matchOrder(body.merge, ["domain"]);
  const recs = body.records.map((r) => ({ ...r, domain: normDomain(r.domain) }));
  return ws.write(async (c) => {
    const request = body.createOnly ? createHash("sha256").update(JSON.stringify(body)).digest("hex") : undefined;
    const prior = await priorResult<UpsertResult>(c, key, request);
    if (prior) return replayUpsert(c, "accounts", prior, body.followMerged);
    const now = Date.now();
    const sfIds = recs.map((r) => r.sfId).filter((x): x is string => !!x);
    const domains = recs.map((r) => r.domain).filter(Boolean);
    const existing = await all(c, `SELECT ${ACCOUNT_ALL} FROM accounts
      WHERE sfId IN (${inList(sfIds)}) OR domain IN (${inList(domains)}) OR id IN (${inList(domains.map(accountIdFor))}) ${BEST_LAST}`);
    const redirects = body.followMerged && await loadSurvivors(c, "accounts", existing, ACCOUNT_ALL);
    const idx = new Matches(["sfId", "domain"], existing, redirects);
    if (body.createOnly) {
      // A computed ID can outlive the domain that generated it. Only current identities conflict.
      const taken = recs.filter((r) => idx.original("domain", r.domain) || idx.original("sfId", r.sfId)).map((r) => r.domain);
      if (taken.length) throw new HttpError(409, `Already in the workspace: ${taken.slice(0, 5).join(", ")}. Your role adds new companies only.`);
      if (new Set(domains).size !== domains.length || new Set(sfIds).size !== sfIds.length)
        throw new HttpError(409, "duplicate account in createOnly batch");
    }
    const preexisting = new Set(idx.rows.keys());
    const touched = new Map<string, Set<string>>(); // id -> changed fields
    const history: HistoryRow[] = [];
    const rejected: Rejected[] = [];
    const landed: string[] = [];
    const owners: string[] = [];
    let created = 0;
    let merged = 0;

    recs.forEach((rec, index) => {
      const reject = (reason: string) => rejected.push({ index, ...(rec.sfId ? { sfId: rec.sfId } : {}), reason });
      if (!rec.domain) return reject(`invalid domain: ${body.records[index].domain}`);
      for (const k of ["sfId", "domain"] as const) {
        const alias = idx.alias(k, rec[k]);
        if (alias && !idx.resolve(alias.id)) return reject(unresolved);
      }
      const original = idx.originalId(order, rec);
      let target = original ? idx.resolve(original) : undefined;
      const absorbed = original !== undefined && original !== target?.id;
      const changed = new Set<string>();
      const set = (row: Row, f: string, v: unknown) => {
        // A row on the ledger takes these fields only from the projector's write-back (register.ts).
        if (v === undefined || same(row[f], v) || (row.stream && LEDGER_OWNED.account.has(f))) return;
        if (preexisting.has(row.id)) history.push({ object: "account", id: row.id, field: f, oldValue: str(row[f]), newValue: str(v) });
        const old = row[f];
        row[f] = v;
        row.fieldUpdatedAt[f] = now;
        changed.add(f);
        if (f === "sfId" || f === "domain") idx.rekey(row, f, old);
      };
      if (target) {
        if (preexisting.has(target.id) && !ownerAdmitted(body.accountScope, target.ownerId)) return reject("Company is unavailable.");
        if (body.keepExisting) { owners.push(original ?? target.id); landed.push(target.id); return; }
        if (rec.sfId && target.sfId && target.sfId !== rec.sfId && !absorbed)
          return reject(`domain ${rec.domain} is already linked to Salesforce id ${target.sfId}`);
        if (rec.domain !== target.domain) {
          const holder = idx.find("domain", rec.domain);
          if (holder && holder.id !== target.id) return reject(`domain ${rec.domain} belongs to another account (${holder.id})`);
        }
        if (rec.sfId && target.sfId !== rec.sfId) {
          const holder = idx.find("sfId", rec.sfId);
          if (holder && holder.id !== target.id) return reject(`Salesforce id ${rec.sfId} is already linked to ${holder.id}`);
          if (!absorbed && preexisting.has(target.id)) merged++;
        }
        if (!absorbed) set(target, "sfId", rec.sfId);
        if (!absorbed && !idx.alias("domain", rec.domain)) set(target, "domain", rec.domain);
      } else {
        const byDomain = idx.find("domain", rec.domain);
        if (byDomain) return reject(`domain ${rec.domain} already exists (${byDomain.id}) and matchBy does not include domain`);
        const bySf = rec.sfId ? idx.find("sfId", rec.sfId) : undefined;
        if (bySf) return reject(`Salesforce id ${rec.sfId} already exists (${bySf.id}) and matchBy does not include sfId`);
        let id = accountIdFor(rec.domain);
        if (idx.hasId(id)) id = `acc_${h(`sf:${rec.sfId ?? `${rec.domain}:${now}:${index}`}`)}`;
        target = { id, sfId: rec.sfId ?? null, domain: rec.domain, name: rec.name, status: "new", segmentIds: [], fieldUpdatedAt: {}, version: 0 };
        for (const f of ["sfId", "domain", "name"]) if (target[f]) target.fieldUpdatedAt[f] = now;
        idx.add(target);
        changed.add("domain").add("name");
        if (rec.sfId) changed.add("sfId");
        created++;
      }
      for (const f of ACCOUNT_FIELDS) {
        if (absorbed && f === "linkedinUrl") continue;
        // A guarded name replaces only the placeholder it names, whatever the fill mode.
        if (f === "name" && rec.nameIfCurrently !== undefined && preexisting.has(target.id)) {
          if (target.name === rec.nameIfCurrently) set(target, f, rec.name);
          continue;
        }
        if (!keep(body.fill, preexisting.has(target.id), target[f])) set(target, f, rec[f]);
      }
      owners.push(original ?? target.id);
      landed.push(target.id);
      if (changed.size) {
        const t = touched.get(target.id) ?? new Set<string>();
        for (const f of changed) t.add(f);
        touched.set(target.id, t);
      }
    });

    const newRows: Row[] = [];
    const updRows: Row[] = [];
    for (const id of touched.keys()) (preexisting.has(id) ? updRows : newRows).push(idx.rows.get(id)!);
    const stage = (rows: Row[]) => JSON.stringify(rows.map((r) => ({ ...r, fieldUpdatedAt: JSON.stringify(r.fieldUpdatedAt) })));
    if (updRows.length) {
      await c.run(`CREATE OR REPLACE TEMP TABLE stage_accounts AS SELECT * FROM (SELECT unnest(from_json($j, '[${ACCOUNT_SHAPE}]'), recursive := true))`, { j: stage(updRows) });
      const changedFields = new Set(updRows.flatMap((r) => [...touched.get(r.id)!]));
      const assignments = ["sfId", "domain", ...ACCOUNT_FIELDS].filter((f) => changedFields.has(f))
        .map((f) => `${f} = ${f === "segmentIds" ? "coalesce(s.segmentIds, []::VARCHAR[])" : `s.${f}`}`);
      await c.run(`UPDATE accounts SET ${assignments.join(", ")},
          fieldUpdatedAt = s.fieldUpdatedAt::JSON, source = $src, updatedAt = $now, version = accounts.version + 1
        FROM stage_accounts s WHERE accounts.id = s.id`, { src: body.source, now });
      await c.run(`DROP TABLE stage_accounts`);
    }
    if (newRows.length) {
      await c.run(`INSERT INTO accounts (id, sfId, domain, name, industry, employees, country, linkedinUrl, status, ownerId, segmentIds, source, updatedAt, version, fieldUpdatedAt)
        SELECT id, sfId, domain, name, industry, employees, country, linkedinUrl, coalesce(status, 'new'), ownerId, coalesce(segmentIds, []::VARCHAR[]),
          $src, $now, 1, fieldUpdatedAt::JSON
        FROM (SELECT unnest(from_json($j, '[${ACCOUNT_SHAPE}]'), recursive := true))`, { j: stage(newRows), src: body.source, now });
    }
    if (body.approvalId && body.accountScope && !body.accountScope.unowned && newRows.length)
      await c.run(`INSERT INTO idempotency (key, result, ts) SELECT $prefix || id, 'true', $now
        FROM (SELECT unnest(from_json($ids, '["VARCHAR"]')) AS id)`, {
        prefix: `approval:${body.approvalId}:`, now, ids: JSON.stringify(newRows.map(r => r.id)),
      });
    const touchedIds = [...touched.keys()];
    // A changed domain can bring in waiting contacts and change the company's buyer fit.
    const acquired = touchedIds.filter((id) => touched.get(id)!.has("domain"));
    await linkContactsByDomain(c, now, { domains: acquired.map((id) => String(idx.rows.get(id)!.domain)) });
    const rescored = touchedIds.filter((id) => !preexisting.has(id) || [...touched.get(id)!].some((f) => ACCOUNT_SCORED.has(f)));
    if (rescored.length) {
      await c.run(refitSql(`WHERE a.id IN (${inList(rescored)})`));
    }
    await writeHistory(c, history, body.source, body.source, now);
    await writeChanges(c, touchedIds.sort().map((id) => {
      const r = idx.rows.get(id)!;
      return { object: "account", id, values: Object.fromEntries([...touched.get(id)!].map((f) => [f, r[f] ?? null])) };
    }), "upsert", body.source, now);
    const ids = [...new Set(landed)];
    const result: UpsertResult = { upserted: ids.length, ids, landed, created, merged, rejected,
      ...(owners.some((id, i) => id !== landed[i]) ? { originals: owners } : {}) };
    await saveResult(c, key, result, { request });
    return result;
  });
}

/** Legacy fit (one weight set, contract < 1.14.0) for accounts alias `a`, from the icp_* weight tables. */
const LEGACY_FIT = `LEAST(100, GREATEST(0,
      coalesce((SELECT max(base) FROM icp_meta), 0) + coalesce(i.w, 0) + coalesce(co.w, 0) + coalesce(e.w, 0)))`;

/** An accepted AI-field answer matches a custom criterion: one of its values, or a number in its range. NULL when unknown. */
const CUSTOM_MATCH = (a: string) => `CASE WHEN cu.vals IS NOT NULL
      THEN list_contains(cu.vals, lower(json_extract_string(${a}.custom, cu.path)))
      ELSE TRY_CAST(json_extract_string(${a}.custom, cu.path) AS DOUBLE) BETWEEN coalesce(cu.lo, -1e308) AND coalesce(cu.hi, 1e308) END`;

/** A gate's buyer rows of `kind` (db.ts icp_gate_buyer) hold a value matching `cond` on buyer alias `x`. */
const buyerHas = (icp: string, kinds: string, cond: string) => `EXISTS (SELECT 1 FROM icp_gate_buyer x WHERE x.icp = ${icp} AND x.kind IN (${kinds}) AND ${cond})`;

/**
 * (accountId, icp) for every gate with a buyer and every account with a live contact who is one (contract
 * 1.30.0): no exclude word in their title, and a title word, or a level of the gate's with its department or a
 * topic word when it names any. Over the accounts `where` selects (alias `a`), or all.
 */
const gateBuyers = (where: string, source = "accounts") => `
  SELECT DISTINCT ct.accountId, b.icp FROM (
    SELECT accountId, lower(title) AS t, ${classifyTitleSql(SENIORITY, "lower(title)")} AS lvl, ${classifyTitleSql(DEPARTMENT, "lower(title)")} AS dept
    FROM contacts WHERE deletedAt IS NULL AND coalesce(accountId, '') <> '' AND coalesce(title, '') <> ''
      ${where || source !== "accounts" ? `AND accountId IN (SELECT a.id FROM ${source} a ${where})` : ""}
  ) ct CROSS JOIN (SELECT DISTINCT icp FROM icp_gate_buyer) b
  WHERE NOT ${buyerHas("b.icp", "'exclude'", "contains(ct.t, x.v)")}
    AND (${buyerHas("b.icp", "'title'", "contains(ct.t, x.v)")}
      OR (${buyerHas("b.icp", "'level'", "x.v = ct.lvl")}
        AND (NOT ${buyerHas("b.icp", "'department', 'topic'", "true")}
          OR ${buyerHas("b.icp", "'department', 'topic'", "((x.kind = 'department' AND x.v = ct.dept) OR (x.kind = 'topic' AND contains(ct.t, x.v)))")})))`;

/**
 * (account, icp, fit) for every ICP gate an account passes (contract 1.14.0): each
 * include set it names holds the account's value (unknown fails), no exclusion
 * matches, every custom criterion matches, and (1.30.0) when the gate names a
 * buyer, one of its contacts is one. Fit is its rank inside that gate.
 */
const gatePasses = (where: string, buyers: boolean, source = "accounts") => `
  SELECT a3.id, g.icp, round(100 * (g.base + coalesce(gi.w, 0) + coalesce(gc.w, 0) + coalesce(ge.w, 0)) / g.max) AS fit
  FROM ${source} a3 CROSS JOIN icp_gate g
  LEFT JOIN icp_gate_industry gi ON gi.icp = g.icp AND gi.k = ${industryKeySql("a3.industry")}
  LEFT JOIN icp_gate_country gc ON gc.icp = g.icp AND gc.k = ${countryKeySql("a3.country")}
  LEFT JOIN (SELECT a4.id, b.icp, max(b.w) AS w FROM ${source} a4 JOIN icp_gate_employees b ON a4.employees BETWEEN b.lo AND b.hi
    ${where.replaceAll("a.id", "a4.id")} GROUP BY a4.id, b.icp) ge ON ge.id = a3.id AND ge.icp = g.icp
  WHERE (NOT g.needIndustry OR gi.k IS NOT NULL)
    AND (NOT g.needCountry OR gc.k IS NOT NULL)
    AND (NOT g.needEmployees OR ge.id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM icp_gate_exclude x WHERE x.icp = g.icp
      AND x.k = CASE x.dim WHEN 'industry' THEN ${industryKeySql("a3.industry")} ELSE ${countryKeySql("a3.country")} END)
    AND NOT EXISTS (SELECT 1 FROM icp_gate_custom cu WHERE cu.icp = g.icp AND NOT coalesce(${CUSTOM_MATCH("a3")}, false))
    ${buyers ? `AND (NOT EXISTS (SELECT 1 FROM icp_gate_buyer gb0 WHERE gb0.icp = g.icp)
      OR EXISTS (SELECT 1 FROM (${gateBuyers(where, source)}) gb WHERE gb.accountId = a3.id AND gb.icp = g.icp))` : ""}
    ${where ? `AND ${where.replace(/^WHERE /, "").replaceAll("a.id", "a3.id")}` : ""}`;

/**
 * The UPDATE that recomputes `fit` and `icpIds` for the accounts `where` selects
 * (a WHERE clause on alias `a`, or "" for all). With ICP gates stored, fit is the
 * best score among the gates an account passes, 0 outside them; without, the
 * legacy weights score it and icpIds is empty. `buyers: false` leaves out the buyer
 * check, for migrations that run before its table exists (db.ts 10).
 */
/**
 * Refit the accounts these contacts belong to, and `before`, the ones they belonged to before the write: a
 * contact's title or company decides whether its account has a buyer (1.30.0).
 */
export async function refitAccountsOfContacts(c: DuckDBConnection, contactIds: readonly string[], before: readonly string[] = []) {
  const prev = before.filter(Boolean);
  if (!contactIds.length && !prev.length) return;
  const now = contactIds.length ? `SELECT accountId FROM contacts WHERE id IN (${contactIds.map(lit).join(", ")})` : "";
  const was = prev.map(lit).join(", ");
  await c.run(refitSql(`WHERE a.id IN (${[now, was ? `SELECT unnest([${was}])` : ""].filter(Boolean).join(" UNION ")})`));
}

export function refitSql(where = "", opts: { buyers?: boolean } = {}): string {
  const source = where ? "refit_scope" : "accounts";
  const head = where ? `WITH refit_scope AS MATERIALIZED (SELECT a.id, a.industry, a.country, a.employees, a.custom FROM accounts a ${where}) ` : "";
  return `${head}UPDATE accounts SET fit = f.fit, icpIds = f.icpIds FROM (
    SELECT a.id,
      CASE WHEN EXISTS (SELECT 1 FROM icp_gate) THEN coalesce(p.fit, 0) ELSE ${LEGACY_FIT} END AS fit,
      coalesce(p.icpIds, []::VARCHAR[]) AS icpIds
    FROM ${source} a
    LEFT JOIN icp_industry i ON i.k = ${industryKeySql("a.industry")}
    LEFT JOIN icp_country co ON co.k = ${countryKeySql("a.country")}
    LEFT JOIN (SELECT a2.id, sum(b.w) AS w FROM ${source} a2 JOIN icp_employees b ON a2.employees BETWEEN b.lo AND b.hi
      GROUP BY a2.id) e ON e.id = a.id
    LEFT JOIN (SELECT id, max(fit) AS fit, list(icp ORDER BY icp) AS icpIds FROM (${gatePasses("", opts.buyers ?? true, source)}) GROUP BY id) p ON p.id = a.id
  ) f WHERE accounts.id = f.id ${opts.buyers === false ? "" : "AND accounts.mergedInto IS NULL"} AND (accounts.fit IS DISTINCT FROM f.fit OR coalesce(accounts.icpIds, []::VARCHAR[]) IS DISTINCT FROM f.icpIds)`;
}

/**
 * Per gate, its members and the accounts it can't decide: none of its criteria
 * fails on a known value, but at least one is unknown (an empty field, an
 * unanswered AI field) or, with a buyer (1.30.0), no contact there is one yet.
 * Those join the gate once the value is filled or a buyer is added.
 */
export const ICP_STATS_SQL = `
  SELECT g.icp AS id,
    (SELECT count(*) FROM accounts a WHERE a.deletedAt IS NULL AND list_contains(coalesce(a.icpIds, []::VARCHAR[]), g.icp)) AS members,
    (SELECT count(*) FROM accounts a WHERE a.deletedAt IS NULL AND NOT list_contains(coalesce(a.icpIds, []::VARCHAR[]), g.icp)
      AND (NOT g.needIndustry OR a.industry IS NULL OR EXISTS (SELECT 1 FROM icp_gate_industry gi WHERE gi.icp = g.icp AND gi.k = ${industryKeySql("a.industry")}))
      AND (NOT g.needCountry OR a.country IS NULL OR EXISTS (SELECT 1 FROM icp_gate_country gc WHERE gc.icp = g.icp AND gc.k = ${countryKeySql("a.country")}))
      AND (NOT g.needEmployees OR a.employees IS NULL OR EXISTS (SELECT 1 FROM icp_gate_employees b WHERE b.icp = g.icp AND a.employees BETWEEN b.lo AND b.hi))
      AND NOT EXISTS (SELECT 1 FROM icp_gate_exclude x WHERE x.icp = g.icp
        AND x.k = CASE x.dim WHEN 'industry' THEN ${industryKeySql("a.industry")} ELSE ${countryKeySql("a.country")} END)
      AND NOT EXISTS (SELECT 1 FROM icp_gate_custom cu WHERE cu.icp = g.icp AND NOT coalesce(${CUSTOM_MATCH("a")}, true))
      AND ((g.needIndustry AND a.industry IS NULL) OR (g.needCountry AND a.country IS NULL) OR (g.needEmployees AND a.employees IS NULL)
        OR EXISTS (SELECT 1 FROM icp_gate_custom cu WHERE cu.icp = g.icp AND json_extract_string(a.custom, cu.path) IS NULL)
        OR EXISTS (SELECT 1 FROM icp_gate_buyer b WHERE b.icp = g.icp))) AS unverified
  FROM icp_gate g ORDER BY g.icp`;

// ---------- contacts ----------

const CONTACT_FIELDS = ["fullName", "title", "email", "emailStatus", "linkedinUrl", "status"] as const;
const CONTACT_ALL = `id, sfId, ownerId, accountId, IF(accountId = viaTargetId, viaAccountId, NULL) AS viaAccountId, fullName, title, email, emailStatus, linkedinUrl, status, fieldUpdatedAt, version, stream, mergedInto, accountLedger, additionalEmails`;
const CONTACT_SHAPE = JSON.stringify({
  id: "VARCHAR", sfId: "VARCHAR", accountId: "VARCHAR", viaAccountId: "VARCHAR", fullName: "VARCHAR", title: "VARCHAR", email: "VARCHAR", emailStatus: "VARCHAR",
  linkedinUrl: "VARCHAR", status: "VARCHAR", fieldUpdatedAt: "VARCHAR", version: "INTEGER",
});

export async function upsertContacts(ws: Workspace, body: UpsertContactsBody): Promise<UpsertResult> {
  const key = `contacts.upsert:${body.idempotencyKey}`;
  const order = matchOrder(body.merge, ["email", "linkedinUrl"]);
  // Legacy callers (no sfIds, no merge hints) keep the 1.1.0 behaviour: an unknown account fails the batch with 400.
  const legacy = !body.merge && body.records.every((r) => !r.sfId && !r.accountSfId);
  const recs = body.records.map((r) => ({ ...r, email: r.email?.toLowerCase(), accountDomain: r.accountDomain ? normDomain(r.accountDomain) : undefined }));
  return ws.write(async (c) => {
    const prior = await priorResult<UpsertResult>(c, key);
    if (prior) return replayUpsert(c, "contacts", prior, body.followMerged);
    const now = Date.now();
    // Resolve accounts.
    const accCols = "id, sfId, domain, ownerId, mergedInto";
    const accRows = await all(c, `SELECT ${accCols} FROM accounts WHERE id IN (${inList(recs.flatMap((r) => (r.accountId ? [r.accountId] : [])))})
      OR domain IN (${inList(recs.flatMap((r) => (r.accountDomain ? [r.accountDomain] : [])))})
      OR sfId IN (${inList(recs.flatMap((r) => (r.accountSfId ? [r.accountSfId] : [])))}) ${BEST_LAST}`);
    const accountRedirects = body.followMerged && await loadSurvivors(c, "accounts", accRows, accCols);
    const accounts = new Matches(["sfId", "domain"], accRows, accountRedirects);
    const originals = recs.map(r => r.accountId ? (accounts.hasId(r.accountId) ? r.accountId : undefined)
      : r.accountSfId ? accounts.original("sfId", r.accountSfId)?.id : accounts.original("domain", r.accountDomain)?.id);
    if (legacy) {
      const missing = recs.filter((_, i) => !originals[i]).map((r) => r.accountId ?? r.accountDomain);
      if (missing.length) throw new HttpError(400, `unknown account(s): ${[...new Set(missing)].slice(0, 10).join(", ")}`);
    }
    const accIdsFor = originals.map(id => id && accounts.resolve(id)?.id);
    const approved = new Set(body.approvalId && body.accountScope && !body.accountScope.unowned
      ? (await all(c, `SELECT key FROM idempotency WHERE key IN (${inList(accIdsFor.map(id => `approval:${body.approvalId}:${id}`))})`)).map(r => r.key)
      : []);
    const candIds = recs.flatMap((r, i) => (accIdsFor[i] ? [contactIdFor(accIdsFor[i]!, r), contactIdFor(accIdsFor[i]!, { fullName: r.fullName })] : []));
    // Name-only records (no sfId, email or LinkedIn) can be the same person another
    // source stored with a LinkedIn URL: load same-name contacts in their accounts.
    const nameOnly = (r: (typeof recs)[number]) => !r.sfId && !r.email && !r.linkedinUrl;
    // Records that can match by account + name: name-only ones, and LinkedIn-only ones
    // (a person another source stored by name, maybe since given an email by a rep).
    const loose = (r: (typeof recs)[number]) => !r.sfId && !r.email;
    const byNameAccounts = recs.flatMap((r, i) => (loose(r) && accIdsFor[i] ? [accIdsFor[i]!, originals[i]!] : []));
    const byNameNames = recs.flatMap((r, i) => (loose(r) && accIdsFor[i] ? [r.fullName.toLowerCase()] : []));
    const existing = await all(c, `SELECT ${CONTACT_ALL} FROM contacts
      WHERE sfId IN (${inList(recs.flatMap((r) => (r.sfId ? [r.sfId] : [])))})
        OR lower(email) IN (${inList(recs.flatMap((r) => (r.email ? [r.email] : [])))})
        OR list_has_any(list_transform(coalesce(additionalEmails, []::VARCHAR[]), x -> lower(x)), [${inList(recs.flatMap((r) => (r.email ? [r.email] : [])))}]::VARCHAR[])
        OR lower(linkedinUrl) IN (${inList(recs.flatMap((r) => (r.linkedinUrl ? [r.linkedinUrl.toLowerCase()] : [])))})
        OR stream IN (${inList(recs.flatMap((r) => (r.stream ? [r.stream] : [])))})
        OR id IN (${inList(candIds)})
        OR (accountId IN (${inList(byNameAccounts)}) AND lower(fullName) IN (${inList(byNameNames)})) ${BEST_LAST}`);
    const idOfStream = new Map(existing.flatMap((r) => (r.stream ? [[String(r.stream), String(r.id)] as const] : [])));
    const redirects = body.followMerged ? await loadSurvivors(c, "contacts", existing, CONTACT_ALL) : new Map<string, string | null>();
    const idx = new Matches(["sfId", "email", "linkedinUrl"], existing, body.followMerged && redirects);
    // account + lower(name) -> the contacts with that name there; a match needs exactly one.
    const sameName = new Map<string, Set<string>>();
    const nameKeyOf = new Map<string, string>(); // contact id -> its key in sameName
    const indexName = (id: string, accountId: unknown, fullName: unknown) => {
      const old = nameKeyOf.get(id);
      if (old) sameName.get(old)?.delete(id);
      const k = `${accountId}\u0000${String(fullName).toLowerCase()}`;
      sameName.set(k, (sameName.get(k) ?? new Set()).add(id));
      nameKeyOf.set(id, k);
    };
    for (const r of existing) indexName(String(r.id), accounts.resolve(String(r.accountId))?.id ?? r.accountId, r.fullName);
    const namesAt = (accountId: string, fullName: string) => {
      const ids = sameName.get(`${accountId}\u0000${fullName.toLowerCase()}`) ?? [];
      return new Set([...ids].map(id => redirects.get(id) ?? id));
    };
    /** Among same-name contacts in an account, the one with no identity (no CRM id, email or LinkedIn), lowest id first. */
    const unidentified = (accountId: string, fullName: string): Row | undefined =>
      [...namesAt(accountId, fullName)]
        .sort()
        .map((id) => idx.rows.get(id))
        .find((r) => r && !r.sfId && !r.email && !r.linkedinUrl);
    const preexisting = new Set(idx.rows.keys());
    const confirmed = new Set<string>();
    const relinked = new Set<string>();
    const touched = new Map<string, Set<string>>();
    const history: HistoryRow[] = [];
    const rejected: Rejected[] = [];
    const landed: string[] = [];
    const owners: string[] = [];
    let created = 0;
    let merged = 0;

    recs.forEach((sent, index) => {
      // A person the ledger already knows here is found by their stream: their email may differ from the one sent (a person
      // edited it, the record is archived, or the projector has not caught up), and matching by it would add them again.
      const known = sent.stream ? idOfStream.get(sent.stream) : undefined;
      const rec = known ? { ...sent, sfId: undefined, email: undefined, emailStatus: undefined, linkedinUrl: undefined, status: undefined } : sent;
      const reject = (reason: string) => rejected.push({ index, ...(rec.sfId ? { sfId: rec.sfId } : {}), reason });
      const accountId = accIdsFor[index];
      if (!accountId && originals[index]) return reject(unresolved);
      if (!accountId) return reject(`unknown account: ${rec.accountId ?? rec.accountSfId ?? rec.accountDomain}`);
      const owner = accounts.rows.get(accountId)?.ownerId;
      if (!ownerAdmitted(body.accountScope, owner) && (owner || !approved.has(`approval:${body.approvalId}:${accountId}`))) return reject("Company is unavailable.");
      const viaAccountId = originals[index] === accountId ? null : originals[index];
      for (const key of ["sfId", "email", "linkedinUrl"] as const) {
        const alias = idx.alias(key, rec[key]);
        if (!alias) continue;
        const live = idx.resolve(alias.id);
        if (!live) return reject(unresolved);
        if (rec.sfId && rec.sfId !== alias.sfId && rec.sfId !== live.sfId && !samePerson(rec.fullName, live)) {
          return reject(`${key === "email" ? "Email" : "LinkedIn profile"} ${rec[key]} belongs to a merged person with a different name.`);
        }
      }
      let original = known ?? idx.originalId(order, rec);
      let target = original ? idx.resolve(original) : undefined;
      if (known && !target) return reject(unresolved);
      // Legacy identity: the computed id (email / linkedin / account+name hash).
      const computedId = contactIdFor(accountId, rec);
      if (!target && (redirects.get(computedId) === null || (loose(rec) && [...namesAt(accountId, rec.fullName)].some(id => redirects.get(id) === null)))) return reject(unresolved);
      if (!target && !rec.sfId) { target = idx.resolve(computedId); if (target) original = computedId; }
      // A name-only record's computed id is just account + name: when several people
      // there share the name, it identifies none of them (whichever kept the id), so it
      // goes to the unidentified same-name contact instead (created once, then reused).
      if (target && !known && nameOnly(rec) && namesAt(accountId, rec.fullName).size > 1) {
        target = unidentified(accountId, rec.fullName);
        original = undefined;
      }
      if (!target && rec.sfId && !rec.email && !rec.linkedinUrl) {
        const byName = idx.resolve(computedId);
        if (byName && redirects.has(computedId) && !samePerson(rec.fullName, byName))
          return reject(`${rec.fullName} matches a merged person with a different name.`);
        if (byName && (!byName.sfId || redirects.has(computedId))) { target = byName; original = computedId; }
      }
      // The reverse order: a name-only record for a person another source already
      // stored with a LinkedIn URL (or under another id). Only an unambiguous match.
      if (!target && nameOnly(rec)) {
        const ids = namesAt(accountId, rec.fullName);
        if (ids.size === 1) target = idx.rows.get([...ids][0]);
        else if (ids.size > 1) target = unidentified(accountId, rec.fullName);
      }
      // A LinkedIn-identified person already stored by name only (from a source
      // with no profile URL) is the same contact: attach to it, don't fork.
      if (!target && !rec.sfId && !rec.email && rec.linkedinUrl) {
        const ids = namesAt(accountId, rec.fullName);
        const byName = ids.size === 1 ? idx.rows.get([...ids][0]) : undefined;
        // An email a rep found doesn't make it another person; only a different LinkedIn identity does.
        if (byName && !byName.sfId && !byName.linkedinUrl) target = byName;
      }
      if (rec.stream && !known && target?.stream && target.stream !== rec.stream) return reject(`email ${rec.email} belongs to another person (${target.id})`);
      if (!original && target) {
        const matches = sameName.get(`${accountId}\u0000${rec.fullName.toLowerCase()}`);
        if (matches && !matches.has(target.id)) original = [...matches].find(id => redirects.get(id) === target!.id);
      }
      const absorbed = original !== undefined && original !== target?.id;
      const changed = new Set<string>();
      const set = (row: Row, f: string, v: unknown) => {
        // A contact whose companies are on the ledger takes its account from its primary edge (associations.ts).
        if (v === undefined || same(row[f], v) || (row.stream && LEDGER_OWNED.contact.has(f)) || (f === "accountId" && row.accountLedger === true)) return;
        if (preexisting.has(row.id)) history.push({ object: "contact", id: row.id, field: f, oldValue: str(row[f]), newValue: str(v) });
        const old = row[f];
        row[f] = v;
        row.fieldUpdatedAt[f] = now;
        changed.add(f);
        if (f === "sfId" || f === "email" || f === "linkedinUrl") idx.rekey(row, f, old);
      };
      if (target) {
        if (preexisting.has(target.id) && !ownerAdmitted(body.contactScope, target.ownerId)) return reject("Person is unavailable.");
        if (body.keepExisting) { owners.push(original ?? target.id); landed.push(target.id); return; }
        if (rec.sfId && !lacksContactId(target.sfId) && target.sfId !== rec.sfId && !absorbed)
          return reject(`contact ${target.id} is already linked to Salesforce id ${target.sfId}`);
        if (rec.sfId && target.sfId !== rec.sfId) {
          const holder = idx.find("sfId", rec.sfId);
          if (holder && holder.id !== target.id) return reject(`Salesforce id ${rec.sfId} is already linked to ${holder.id}`);
        }
        if (rec.email && rec.email !== (typeof target.email === "string" ? target.email.toLowerCase() : null)) {
          const holder = idx.find("email", rec.email);
          if (holder && holder.id !== target.id) return reject(`email ${rec.email} belongs to another contact (${holder.id})`);
        }
        if (!absorbed) {
          if (rec.sfId && !target.sfId && preexisting.has(target.id)) merged++;
          set(target, "sfId", rec.sfId);
        }
        // Fill-only never moves an existing contact to another account.
        if (!keep(body.fill, preexisting.has(target.id), target.accountId)) {
          // Domain inference does not stamp accountId. An explicit assignment
          // confirms it even when the company itself does not change.
          if (target.accountId === accountId && !target.accountLedger && target.fieldUpdatedAt.accountId === undefined) {
            target.fieldUpdatedAt.accountId = now;
            confirmed.add(target.id);
          }
          if (!target.accountLedger && target.viaAccountId !== viaAccountId) {
            target.viaAccountId = viaAccountId;
            relinked.add(target.id);
          }
          set(target, "accountId", accountId);
        }
      } else {
        for (const [k, v] of [["sfId", rec.sfId], ["email", rec.email], ["linkedinUrl", rec.linkedinUrl]] as const) {
          const holder = v ? idx.find(k, v) : undefined;
          if (holder) return reject(`${k} ${v} already exists (${holder.id}) and matchBy does not allow matching it`);
        }
        let id = computedId;
        if (idx.hasId(id)) id = `con_${h(`sf:${rec.sfId ?? `${accountId}:${now}:${index}`}`)}`;
        target = { id, sfId: rec.sfId ?? null, accountId, viaAccountId, fullName: rec.fullName, status: "new", fieldUpdatedAt: {}, version: 0 };
        for (const f of ["sfId", "accountId", "fullName"]) if (target[f]) target.fieldUpdatedAt[f] = now;
        idx.add(target);
        changed.add("accountId").add("fullName");
        if (rec.sfId) changed.add("sfId");
        created++;
      }
      const emailBefore = target.email;
      for (const f of CONTACT_FIELDS) {
        if (absorbed && (f === "email" || f === "emailStatus" || f === "linkedinUrl")) continue;
        // A merged alias stays with its original row for undo.
        if (f === "linkedinUrl" && idx.alias(f, rec.linkedinUrl)) continue;
        if ((f === "email" || f === "emailStatus") && idx.alias("email", rec.email)) continue;
        // A status counts only for the address it was given for: one sent with an address the row did not take is
        // ignored, and an address the row takes brings its own status or none.
        if (f === "emailStatus" && rec.email && showsNewAddress(target.email, rec.email)) continue;
        if (f === "emailStatus" && showsNewAddress(emailBefore, target.email)) set(target, f, rec.emailStatus ?? null);
        else if (!keep(body.fill, preexisting.has(target.id), target[f])) set(target, f, rec[f]);
      }
      // Keep the same-name index current within the batch (a renamed or moved row
      // leaves its old key), so matching never depends on record order.
      indexName(target.id, target.accountId, target.fullName);
      owners.push(original ?? target.id);
      landed.push(target.id);
      if (changed.size) {
        const t = touched.get(target.id) ?? new Set<string>();
        for (const f of changed) t.add(f);
        touched.set(target.id, t);
      }
    });

    const newRows: Row[] = [];
    const updRows: Row[] = [];
    for (const id of touched.keys()) (preexisting.has(id) ? updRows : newRows).push(idx.rows.get(id)!);
    const stage = (rows: Row[]) => JSON.stringify(rows.map((r) => ({ ...r, fieldUpdatedAt: JSON.stringify(r.fieldUpdatedAt) })));
    // Changed rows already carry the stamp. A confirmation alone is metadata:
    // keep the version, field history and change feed untouched.
    const links = [...relinked].filter(id => !touched.has(id)).map(id => ({ id, via: idx.rows.get(id)!.viaAccountId }));
    if (links.length) await c.run(`UPDATE contacts SET viaAccountId = l.via, viaTargetId = IF(l.via IS NULL, NULL, accountId) FROM
      (SELECT unnest(from_json($links, '[{"id":"VARCHAR","via":"VARCHAR"}]'), recursive := true)) l WHERE contacts.id = l.id`, { links: JSON.stringify(links) });
    const stamps = [...confirmed].filter(id => !touched.has(id));
    if (stamps.length) {
      await c.run(`UPDATE contacts SET fieldUpdatedAt = json_merge_patch(coalesce(fieldUpdatedAt, '{}'::JSON), json_object('accountId', $now))
        WHERE id IN (${inList(stamps)})`, { now });
    }
    if (updRows.length) {
      await c.run(`CREATE OR REPLACE TEMP TABLE stage_contacts AS SELECT * FROM (SELECT unnest(from_json($j, '[${CONTACT_SHAPE}]'), recursive := true))`, { j: stage(updRows) });
      await c.run(`UPDATE contacts SET sfId = s.sfId, accountId = s.accountId, viaAccountId = s.viaAccountId, viaTargetId = IF(s.viaAccountId IS NULL, NULL, s.accountId), fullName = s.fullName, title = s.title, email = s.email,
          emailStatus = s.emailStatus, linkedinUrl = s.linkedinUrl, status = s.status, fieldUpdatedAt = s.fieldUpdatedAt::JSON,
          source = $src, updatedAt = $now, version = contacts.version + 1
        FROM stage_contacts s WHERE contacts.id = s.id`, { src: body.source, now });
      await c.run(`DROP TABLE stage_contacts`);
    }
    if (newRows.length) {
      await c.run(`INSERT INTO contacts (id, sfId, accountId, viaAccountId, viaTargetId, fullName, title, email, emailStatus, linkedinUrl, status, source, updatedAt, version, fieldUpdatedAt)
        SELECT id, sfId, accountId, viaAccountId, IF(viaAccountId IS NULL, NULL, accountId), fullName, title, email, emailStatus, linkedinUrl, coalesce(status, 'new'), $src, $now, 1, fieldUpdatedAt::JSON
        FROM (SELECT unnest(from_json($j, '[${CONTACT_SHAPE}]'), recursive := true))`, { j: stage(newRows), src: body.source, now });
    }
    await writeHistory(c, history, body.source, body.source, now);
    const touchedIds = [...touched.keys()].sort();
    await writeChanges(c, touchedIds.map((id) => {
      const r = idx.rows.get(id)!;
      return { object: "contact", id, values: Object.fromEntries([...touched.get(id)!].map((f) => [f, r[f] ?? null])) };
    }), "upsert", body.source, now);
    const ids = [...new Set(landed)];
    // Only a person's title or company decides whether an account has a buyer (gateBuyers; upserts never write
    // deletedAt), so only new people and those whose title or company changed refit, with the company a moved
    // person was at before this write: they may have been its only buyer.
    const accountBefore = new Map(existing.map((r) => [String(r.id), String(r.accountId ?? "")]));
    const buyerChanged = touchedIds.filter((id) => !preexisting.has(id) || touched.get(id)!.has("title") || touched.get(id)!.has("accountId"));
    await refitAccountsOfContacts(c, buyerChanged,
      buyerChanged.filter((id) => touched.get(id)!.has("accountId")).map((id) => accountBefore.get(id) ?? ""));
    const result: UpsertResult = { upserted: ids.length, ids, landed, created, merged, rejected,
      ...(owners.some((id, i) => id !== landed[i]) ? { originals: owners } : {}) };
    await saveResult(c, key, result);
    return result;
  });
}
