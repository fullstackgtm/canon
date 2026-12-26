// One register of accounts and contacts (docs/cp0-object-layer.md, "One register
// of accounts and contacts", contract 1.8.0).
//
// The `accounts` and `contacts` tables hold every company and person the
// workspace knows. A row linked to a ledger stream (`stream`) takes its registry
// fields only from the ledger: the projector calls writeBackRegister in the same
// transaction that applies the stream's entries, so the row, its field history
// and the outbox move together. Derived and TAM-only columns (fit, segments,
// revenue estimates, traits, sfId, a contact's status) stay the service's own.
// A contact's emailStatus became the ledger's at 1.58.0.
import { createHash } from "node:crypto";
import type { DuckDBConnection } from "@duckdb/node-api";
import { showsNewAddress } from "./core/canon/policy.ts";
import { project, type FoldState } from "./core/objects/fold.ts";
import type { ResolvedObjectDef } from "./core/objects/registry.ts";
import { enqueueContacts, queueProjectedContacts } from "./associations.ts";
import { REGISTER_COLUMNS } from "./core/objects/listSpec.ts";
import { all, lit, SETTLE_LINKS } from "./db.ts";
import {
  accountIdFor, linkContactsByDomain, normDomain, refitAccountsOfContacts, refitSql, parseFua, writeChangeRows, writeChanges, writeHistory, writeHistoryRows,
  type AttributedChange, type AttributedHistory,
} from "./upsert.ts";

export type RegisterObject = "account" | "contact";
export const REGISTER_OBJECTS: readonly RegisterObject[] = ["account", "contact"];
export const isRegisterObject = (o: string): o is RegisterObject => o === "account" || o === "contact";

type Spec = {
  table: "accounts" | "contacts";
  /** Registry fieldId -> column, for the fields the ledger owns on a linked row. Custom fields go to `custom`. */
  columns: Readonly<Record<string, string>>;
  /** Columns that cannot hold null, and what a value the ledger cleared is stored as. */
  emptyAs: Readonly<Record<string, string>>;
  /** The natural key an unlinked row is found by, from the projected values. */
  key: (values: Record<string, unknown>) => { column: string; value: string } | null;
  /** The id a new row gets: the one a TAM upsert of the same record would compute. */
  idFor: (values: Record<string, unknown>, streamId: string) => string;
};

const h = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 20);
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

const SPECS: Record<RegisterObject, Spec> = {
  account: {
    table: "accounts",
    columns: REGISTER_COLUMNS.account,
    emptyAs: { name: "", domain: "", status: "new" },
    key: (v) => {
      const d = text(v.domain);
      return d ? { column: "domain", value: normDomain(d) } : null;
    },
    idFor: (v, streamId) => (text(v.domain) ? accountIdFor(text(v.domain)!) : `acc_s_${h(streamId)}`),
  },
  contact: {
    table: "contacts",
    columns: REGISTER_COLUMNS.contact,
    emptyAs: { fullName: "" },
    key: (v) => {
      const e = text(v.email);
      return e ? { column: "email", value: e.toLowerCase() } : null;
    },
    idFor: (v, streamId) => (text(v.email) ? `con_${h(`e:${text(v.email)!.toLowerCase()}`)}` : `con_s_${h(streamId)}`),
  },
};

/** The record-service id a stream was seeded from: a `record:<object>:<id>` source among its facts. */
const seededFrom = (object: RegisterObject, st: FoldState) => refsWith(`record:${object}:`, st);

/** Whether a person's row has no Salesforce contact yet. An import once gave rows a lead's id (00Q…), which the contact it was converted to takes over. */
export const lacksContactId = (sfId: unknown) => sfId == null || String(sfId).startsWith("00Q");

/** The Salesforce ids a stream's Salesforce sources name (`salesforce:<object>:<sfId>`, lib/canon/partyLedger.ts partySource). */
const salesforceIds = (object: RegisterObject, st: FoldState) => refsWith(`salesforce:${object}:`, st);

/** What follows `prefix` in every source ref among a stream's facts and snapshot watermarks. */
function refsWith(prefix: string, st: FoldState): string[] {
  const ids = new Set<string>();
  for (const f of Object.values(st.fields)) {
    for (const fact of [...f.candidates, ...f.pending, ...f.observed]) {
      if (fact.sourceRef.startsWith(prefix)) ids.add(fact.sourceRef.slice(prefix.length));
    }
  }
  // A snapshot's watermark outlives facts a later value superseded.
  for (const w of st.watermarks) if (w.sourceRef.startsWith(prefix)) ids.add(w.sourceRef.slice(prefix.length));
  return [...ids];
}

/** What the ledger says a linked row's owned columns hold. A domain is stored normalized, as upserts store it. */
/** Which source a column's value came from, and when that value became true: its outbox origin and its fieldUpdatedAt. */
/** `merged`: the value is one a merge picked (CP15a, a `…:merge:<id>` source), which the outbox marks so no CRM sync pushes it. */
/** `dataset`: Canon filled a blank with it from a free dataset (1.72.0) or a Salesforce lead, which nobody approved for a CRM; its outbox op is `fill`. */
type Winner = { kind: string; at: number | null; actor: string; merged?: true; dataset?: true };

/** A source ref a merge or its undo wrote under (lib/canon/partyMerge.ts). */
const isDatasetRef = (ref: string) => ref.startsWith("people-data-labs:") || ref.startsWith("salesforce:lead:");
export const isMergeRef = (ref: string) => ref.includes(":merge:") || ref.includes(":unmerge:");

type RevertedFields = ReadonlyMap<string, FoldState["fields"][string] | null>;

function ownedValues(object: RegisterObject, def: ResolvedObjectDef, st: FoldState, reverted?: RevertedFields): {
  values: Record<string, unknown>; byColumn: Map<string, unknown>; custom: Record<string, unknown> | null; deletedAt: number | null; winners: Map<string, Winner>;
} {
  const spec = SPECS[object];
  const row = project(def, st);
  const winnerOf = (fieldId: string): Winner => {
    const meta = row.meta[fieldId];
    const fact = meta?.factId ? st.fields[fieldId]?.candidates.find((f) => f.factId === meta.factId) : undefined;
    const kind = meta?.sourceKind ?? "ledger";
    // A person's fact names them in its source (`user:<userId>:…`); any other source acts as itself.
    const actor = fact && kind === "user" ? fact.sourceRef.split(":")[1] || "user" : kind;
    return { kind, at: fact ? fact.validFrom ?? fact.observedAt : null, actor, ...(reverted?.get(fieldId) === (st.fields[fieldId] ?? null) || fact && isMergeRef(fact.sourceRef) ? { merged: true as const } : {}), ...(fact && isDatasetRef(fact.sourceRef) ? { dataset: true as const } : {}) };
  };
  const values: Record<string, unknown> = {};
  for (const [fieldId, value] of Object.entries(row.values)) {
    const f = def.byFieldId.get(fieldId as never);
    if (f) values[f.apiName] = value;
  }
  const byColumn = new Map<string, unknown>();
  const winners = new Map<string, Winner>();
  // An erased record keeps nothing: every owned column is cleared, not left as the row had it.
  if (st.lifecycle.status === "erased") {
    for (const column of Object.values(spec.columns)) {
      byColumn.set(column, Object.hasOwn(spec.emptyAs, column) ? spec.emptyAs[column] : null);
      winners.set(column, { kind: "ledger", at: st.lifecycle.at, actor: "ledger" });
    }
    winners.set("custom", { kind: "ledger", at: st.lifecycle.at, actor: "ledger" });
    return { values: {}, byColumn, custom: null, deletedAt: st.lifecycle.at, winners };
  }
  for (const [apiName, column] of Object.entries(spec.columns)) {
    const f = def.byApiName.get(apiName);
    // A field the ledger never resolved is left as the row has it (dealRowPatch's rule): a stream that never
    // asserted a country does not clear the one a TAM import found.
    if (!f || !row.meta[f.fieldId]?.factId) continue;
    let v = values[apiName] ?? null;
    if (column === "domain" && typeof v === "string") v = normDomain(v) || null;
    // A cleared value clears the row too; a column that cannot be null takes its empty form (a released domain is "", never matched).
    if (v === null && Object.hasOwn(spec.emptyAs, column)) v = spec.emptyAs[column];
    byColumn.set(column, v);
    winners.set(column, winnerOf(f.fieldId));
  }
  // A person's other emails and phones never repeat their primary, whichever sources the two fields resolved from.
  for (const [primary, others] of [["email", "additionalEmails"], ["phone", "additionalPhones"]] as const) {
    const list = byColumn.get(others);
    const p = String(byColumn.get(primary) ?? values[primary] ?? "").trim().toLowerCase();
    if (object !== "contact" || !Array.isArray(list) || !p) continue;
    const kept = list.filter((x) => String(x).trim().toLowerCase() !== p);
    if (kept.length !== list.length) byColumn.set(others, kept.length ? kept : null);
  }
  const custom: Record<string, unknown> = {};
  let customWinner: Winner | null = null;
  for (const [apiName, v] of Object.entries(values)) {
    if (!apiName.startsWith("custom.") || v === null) continue;
    custom[apiName] = v;
    const w = winnerOf(def.byApiName.get(apiName)!.fieldId);
    if (!customWinner || (w.at ?? 0) > (customWinner.at ?? 0)) customWinner = w;
  }
  winners.set("custom", customWinner ?? { kind: "ledger", at: null, actor: "ledger" });
  const deletedAt = st.lifecycle.status === "active" ? null : st.lifecycle.at;
  return { values, byColumn, custom: Object.keys(custom).length ? custom : null, deletedAt, winners };
}

/** Register columns that hold a list (a person's other emails and phones, 1.28.0), stored as VARCHAR[]. */
const LIST_COLUMNS: ReadonlySet<string> = new Set(["additionalEmails", "additionalPhones"]);
/** A value as its column is written: `custom` as JSON text, an empty list as null. */
const stored = (column: string, v: unknown) => (v == null || LIST_COLUMNS.has(column) && !(Array.isArray(v) && v.length) ? null : column === "custom" ? JSON.stringify(v) : v);

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const str = (v: unknown) => (v === null || v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v));

/** A value as DuckDB returns it, for comparison: integers come back as bigint or number, JSON as text. */
function cell(column: string, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number(v);
  if (column === "custom" && typeof v === "string") return JSON.parse(v);
  return v;
}

/** Streams decided and written together. It bounds what one round of statements holds in memory. */
const SLICE = 500;

type Found = Record<string, unknown>;
type Out = {
  written: Map<string, string>;
  refit: string[];
  /** Contacts whose buyer inputs (title, deletedAt; gateBuyers) changed. */
  buyerChanged: Set<string>;
  /** Restored contacts whose companies are on the ledger: their primary link is resolved again. */
  relink: string[];
  /** Domains an account row took: the contacts waiting for them link once every slice is written. */
  domains: string[];
  /** Streams with a row in register_pending. */
  waiting: Set<string>;
  settle: boolean;
};

/**
 * Link each stream to its register row and write the ledger's values back.
 * Each changed field's outbox row and history name the source and actor of its
 * winning value, so the Salesforce sync skips its own changes.
 * `states` holds each stream once. Returns the ids written, per stream. `slice` changes only how many streams
 * share a round of statements, never what is written (register.test.ts holds
 * a slice of one against a full one).
 */
export async function writeBackRegister(
  c: DuckDBConnection,
  object: RegisterObject,
  def: ResolvedObjectDef,
  states: readonly FoldState[],
  now: number,
  reverted: ReadonlyMap<string, RevertedFields> = new Map(),
  slice = SLICE,
): Promise<Map<string, string>> {
  const waiting = object === "account" ? (await all(c, `SELECT DISTINCT stream FROM register_pending`)).map((r) => String(r.stream)) : [];
  const out: Out = { written: new Map(), refit: [], buyerChanged: new Set(), relink: [], domains: [], waiting: new Set(waiting), settle: false };
  for (let n = 0; n < states.length; n += slice) await writeSlice(c, object, def, states.slice(n, n + slice), now, reverted, out);
  const { written, refit, buyerChanged, relink, domains } = out;
  if (out.settle) await c.run(SETTLE_LINKS);
  if (object === "contact") {
    if (relink.length) await enqueueContacts(c, relink);
    await queueProjectedContacts(c, [...written.values()]);
    await refitAccountsOfContacts(c, [...buyerChanged]);
  } else {
    const landed = await retryPendingDomains(c, now, refit);
    await linkContactsByDomain(c, now, { domains: [...domains, ...landed] });
  }
  if (refit.length) {
    await c.run(refitSql(`WHERE a.id IN (${refit.map(lit).join(", ")})`));
  }
  return written;
}

/**
 * Decide these streams in order against rows read once, then write the changes with one statement per table.
 *
 * Deciding from rows read at the start gives what a read per stream would. A stream takes only a row no other
 * stream holds, and a row written here is held from then on, so an earlier stream can only take a row away
 * from a later one: `row.stream` is set as it is taken. The ids and Salesforce ids taken are tracked the same way.
 * A company moving to another domain is the exception: any row can hold that domain, so the table is asked, after
 * writing what is queued if any of it involves that domain. A holder folded away is gone for the streams after it, and its id is free again.
 */
async function writeSlice(
  c: DuckDBConnection, object: RegisterObject, def: ResolvedObjectDef, states: readonly FoldState[], now: number,
  reverted: ReadonlyMap<string, RevertedFields>, out: Out,
): Promise<void> {
  const spec = SPECS[object];
  const items = states.map((st) => {
    const owned = ownedValues(object, def, st, reverted.get(st.streamId));
    return { st, ...owned, key: spec.key(owned.values)?.value ?? null, newId: spec.idFor(owned.values, st.streamId), seeded: seededFrom(object, st), sfIds: salesforceIds(object, st) };
  });
  // One object per row, whichever lookup found it, so a row taken through one is taken in all.
  const rows = new Map<string, Found>();
  const lookup = async (column: string, values: readonly string[]) => {
    const found = new Map<string, Found[]>();
    if (!values.length) return found;
    // A literal IN on the bare column is what lets DuckDB use its index. `lower(email)` has none, and its values travel as a parameter.
    const list = column === "lower(email)" ? `SELECT unnest(from_json($k, '["VARCHAR"]'))` : [...new Set(values)].map(lit).join(", ");
    for (const { matched, ...r } of await all(c, `SELECT *, ${column} AS matched FROM ${spec.table} WHERE ${column} IN (${list})`,
      column === "lower(email)" ? { k: JSON.stringify(values) } : {})) {
      const row = rows.get(String(r.id)) ?? r;
      rows.set(String(r.id), row);
      found.set(String(matched), [...(found.get(String(matched)) ?? []), row]);
    }
    return found;
  };
  const taken = async (column: "id" | "sfId", values: readonly string[]) => new Set(values.length
    ? (await all(c, `SELECT ${column} AS v FROM ${spec.table} WHERE ${column} IN (${[...new Set(values)].map(lit).join(", ")})`)).map((r) => String(r.v)) : []);
  const byStream = await lookup("stream", items.map((i) => i.st.streamId));
  const unlinked = items.filter((i) => !byStream.has(i.st.streamId));
  const bySeed = await lookup("id", unlinked.flatMap((i) => i.seeded));
  const bySf = await lookup("sfId", unlinked.flatMap((i) => i.sfIds));
  const byKey = await lookup(object === "account" ? "domain" : "lower(email)", unlinked.flatMap((i) => i.key ?? []));
  const idTaken = await taken("id", unlinked.map((i) => i.newId));
  const sfTaken = await taken("sfId", items.flatMap((i) => (i.sfIds.length === 1 && lacksContactId(byStream.get(i.st.streamId)?.[0].sfId) ? i.sfIds : [])));

  let queue: Queue = { inserts: [], updates: [], history: [], changes: [], domains: new Set() };
  const flush = async () => {
    const { inserts, updates, history, changes } = queue;
    queue = { inserts: [], updates: [], history: [], changes: [], domains: new Set() };
    await insertRows(c, spec.table, inserts);
    await updateRows(c, spec.table, updates);
    await writeHistoryRows(c, history, now);
    await writeChangeRows(c, changes, now);
  };

  for (const { st, values, byColumn, custom, deletedAt, winners, key, newId, seeded, sfIds } of items) {
    const kindOf = (column: string) => winners.get(column)?.kind ?? "ledger";
    const actorOf = (column: string) => winners.get(column)?.actor ?? "ledger";
    // Changed columns grouped by the source each value came from: each group's history and outbox row name it,
    // so the Salesforce sync skips exactly the fields Salesforce set and pushes everyone else's.
    const bySource = (columns: readonly string[]) => {
      const groups = new Map<string, string[]>();
      for (const col of columns) groups.set(kindOf(col), [...(groups.get(kindOf(col)) ?? []), col]);
      return groups;
    };
    const valueOf = (col: string) => (col === "custom" ? custom : byColumn.get(col));
    const pick = (cols: readonly string[]) => Object.fromEntries(cols.map((col) => [col, valueOf(col)]));
    const free = (found: readonly Found[]) => found.filter((r) => r.stream == null).sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1))[0];

    let row = byStream.get(st.streamId)?.[0]
      ?? free(seeded.flatMap((id) => bySeed.get(id) ?? []))
      // A Salesforce-imported row is the record its Salesforce id names, whatever else it lacks (a contact with no email).
      ?? free(sfIds.flatMap((id) => bySf.get(id) ?? []))
      // A row another Salesforce record holds is not this one, whatever its domain or email says.
      ?? free((key === null ? [] : byKey.get(key) ?? []).filter((r) => !sfIds.length || lacksContactId(r.sfId) || sfIds.includes(String(r.sfId))));
    // The Salesforce id this stream may give its row: exactly one names it and no other row holds it.
    const freeSfId = sfIds.length === 1 && !sfTaken.has(sfIds[0]) ? sfIds[0] : null;

    if (!row) {
      if (deletedAt !== null && st.lifecycle.status !== "deleted") continue; // merged or erased before it ever had a row
      const id = idTaken.has(newId) ? `${spec.table === "accounts" ? "acc" : "con"}_s_${h(st.streamId)}` : newId;
      idTaken.add(id);
      if (freeSfId) sfTaken.add(freeSfId);
      const latest = [...winners.entries()].filter(([col]) => byColumn.has(col)).sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))[0]?.[1];
      queue.inserts.push(newRow(object, id, st, byColumn, custom, deletedAt, values, `ledger:${latest?.kind ?? "ledger"}`, now, winners, freeSfId));
      for (const [origin, cols] of bySource([...byColumn.keys()])) {
        for (const op of ["upsert", "fill"]) {
          const part = cols.filter((col) => Boolean(winners.get(col)?.dataset) === (op === "fill"));
          if (part.length) queue.changes.push({ object, id, values: pick(part), op, origin });
        }
      }
      if (object === "account") out.refit.push(id);
      if (object === "account" && byColumn.get("domain")) {
        out.domains.push(byColumn.get("domain") as string);
        queue.domains.add(byColumn.get("domain") as string);
      }
      if (object === "contact") out.buyerChanged.add(id);
      out.written.set(st.streamId, id);
      continue;
    }

    // A row already past this state (an imported register row while its stream's history replays) keeps its columns.
    if (row.stream === st.streamId && Number(row.ledgerVersion ?? 0) > st.version) continue;
    const id = String(row.id);
    row.stream = st.streamId;
    // A domain waiting for its holder is dropped once the ledger wants another (or none).
    if (out.waiting.has(st.streamId)) {
      await c.run(`DELETE FROM register_pending WHERE stream = $s AND domain IS DISTINCT FROM $d`, { s: st.streamId, d: (byColumn.get("domain") as string | undefined) ?? null });
    }
    // The row's status is about the row's address: the ledger's other one, which it holds no status for, has none.
    if (object === "contact" && !byColumn.has("emailStatus") && row.emailStatus != null && showsNewAddress(row.email, byColumn.get("email"))) {
      byColumn.set("emailStatus", null);
      winners.set("emailStatus", winners.get("email")!);
    }
    const changed: string[] = [];
    for (const [column, v] of byColumn) if (!same(cell(column, row[column]), v)) changed.push(column);
    if (!same(cell("custom", row.custom), custom)) changed.push("custom");

    // A domain the ledger moved to that an unlinked row holds is the same company by identity: fold that row into this one.
    // Only a real domain is an identity: a cleared one ("") matches nothing.
    if (object === "account" && changed.includes("domain") && byColumn.get("domain")) {
      const domain = byColumn.get("domain") as string;
      if (queue.domains.has(domain)) await flush();
      const holder = (await all(c, `SELECT * FROM accounts WHERE domain = $d AND id <> $id AND mergedInto IS NULL LIMIT 1`, { d: domain, id }))[0];
      // Two Salesforce records cannot be one company here: keep the row's domain rather than lose either link.
      // The stream's own Salesforce ids count, even when the row was linked by its record id and has none yet.
      const ours = row.sfId != null ? [String(row.sfId)] : sfIds;
      const sfClash = holder && holder.sfId != null && ours.length > 0 && !ours.includes(String(holder.sfId));
      if (holder && (holder.stream != null || sfClash)) {
        changed.splice(changed.indexOf("domain"), 1);
        // Another record still holds it (the projector can apply a claim before the release that frees it): retry once free.
        if (holder.stream != null) {
          await c.run(`DELETE FROM register_pending WHERE stream = $s`, { s: st.streamId });
          await c.run(`INSERT INTO register_pending VALUES ($s, $d, $at, $kind, $actor)`, {
            s: st.streamId, d: domain, at: winners.get("domain")?.at ?? now, kind: kindOf("domain"), actor: actorOf("domain"),
          });
          out.waiting.add(st.streamId);
        }
      } else if (holder) {
        await foldAccount(c, row, holder, now);
        row = (await all(c, `SELECT * FROM accounts WHERE id = $id`, { id }))[0];
        queue.changes.push({ object: "account", id: String(holder.id), values: { mergedInto: id }, op: "delete", origin: kindOf("domain") });
        const gone = rows.get(String(holder.id));
        if (gone) gone.stream = st.streamId;
        idTaken.delete(String(holder.id));
      }
    }

    const mergedInto = st.lifecycle.status === "merged" ? st.lifecycle.into : null;
    const set: Found = { id, stream: st.streamId, ledgerVersion: st.version, deletedAt, mergedInto };
    // A row linked by domain or email takes the stream's Salesforce identity, as a new row does: the sync finds it by it.
    if (lacksContactId(row.sfId) && freeSfId) {
      set.sfId = freeSfId;
      sfTaken.add(freeSfId);
    }
    const fua = parseFua(row.fieldUpdatedAt);
    const before = JSON.stringify(fua);
    for (const column of changed) {
      set[column] = stored(column, valueOf(column));
      // When the value became true at its source (a Salesforce commit time), not when it was written back:
      // the Salesforce sync compares these against later events.
      fua[column] = winners.get(column)?.at ?? now;
    }
    // Every owned column's time is when its winning value became true, changed or not (a newer confirmation
    // of the same value, or a link to a row that already had it): the Salesforce sync compares these.
    for (const col of byColumn.keys()) if (!changed.includes(col) && winners.get(col)?.at != null) fua[col] = winners.get(col)!.at!;
    if (changed.length || JSON.stringify(fua) !== before) set.fieldUpdatedAt = JSON.stringify(fua);
    if (changed.length) {
      const latest = changed.map((col) => winners.get(col)).sort((a, b) => (b?.at ?? 0) - (a?.at ?? 0))[0];
      Object.assign(set, { source: `ledger:${latest?.kind ?? "ledger"}`, updatedAt: now, version: Number(row.version) + 1 });
      for (const [kind, cols] of bySource(changed)) {
        // Each field's history names whoever set its winning value.
        for (const actor of new Set(cols.map(actorOf))) {
          for (const field of cols) {
            if (actorOf(field) === actor) queue.history.push({ object, id, field, oldValue: str(cell(field, row[field])), newValue: str(valueOf(field)), actor, source: `ledger:${kind}` });
          }
        }
        // A value a merge picked goes out as op `merge`, and one from a free dataset or a Salesforce lead as `fill`: no CRM sync pushes either.
        const opOf = (col: string) => (winners.get(col)?.merged ? "merge" : winners.get(col)?.dataset ? "fill" : "edit");
        for (const op of ["edit", "merge", "fill"]) {
          const part = cols.filter((col) => opOf(col) === op);
          if (part.length) queue.changes.push({ object, id, values: pick(part), op, origin: kind });
        }
      }
      if (object === "account" && changed.some((col) => col === "industry" || col === "country" || col === "employees" || col === "custom")) out.refit.push(id);
    }
    queue.updates.push(set);
    if (object === "account") for (const d of [row.domain, set.domain]) if (d) queue.domains.add(String(d));
    if (object === "account" && changed.includes("domain")) {
      if (out.waiting.has(st.streamId)) await c.run(`DELETE FROM register_pending WHERE stream = $s`, { s: st.streamId });
      if (byColumn.get("domain")) {
        out.domains.push(byColumn.get("domain") as string);
        // Domain changes can link waiting buyer contacts below, so refit this account too.
        out.refit.push(id);
      }
    }
    if (object === "account" && row.mergedInto !== mergedInto) {
      out.settle = true;
      if (mergedInto === null) out.refit.push(id);
    }
    if (object === "contact") {
      if (row.deletedAt != null && deletedAt === null && row.accountLedger) out.relink.push(id);
      const deletedBefore = row.deletedAt == null ? null : Number(row.deletedAt);
      if (changed.includes("title") || deletedBefore !== deletedAt) out.buyerChanged.add(id);
    }
    out.written.set(st.streamId, id);
  }
  await flush();
}

/** What a slice has decided and not yet written. A row is in it at most once. `domains`: every one a queued row holds, takes or leaves. */
type Queue = { inserts: Found[]; updates: Found[]; history: AttributedHistory[]; changes: AttributedChange[]; domains: Set<string> };

/** A new register row's columns. */
function newRow(
  object: RegisterObject, id: string, st: FoldState, byColumn: Map<string, unknown>,
  custom: Record<string, unknown> | null, deletedAt: number | null, values: Record<string, unknown>, source: string, now: number,
  winners: ReadonlyMap<string, Winner>,
  sfId: string | null,
): Found {
  const cols: Found = Object.fromEntries([...byColumn].map(([column, v]) => [column, stored(column, v)]));
  if (object === "account") {
    cols.domain ??= "";
    cols.name ??= text(values.name) ?? "";
    cols.status ??= "new";
  } else {
    cols.fullName ??= text(values.fullName) ?? "";
    // Which account a person works at arrives with associations (CP3).
    cols.accountId = "";
    cols.status = "new";
  }
  return Object.assign(cols, {
    id, stream: st.streamId, ledgerVersion: st.version, deletedAt, sfId, custom: stored("custom", custom),
    source, updatedAt: now, version: 1, fieldUpdatedAt: JSON.stringify(Object.fromEntries([...byColumn.keys()].map((k) => [k, winners.get(k)?.at ?? now]))),
  });
}

/** Register columns that hold a number, read as DOUBLE and stored as the column's own type. */
const NUMBER_COLUMNS: ReadonlySet<string> = new Set(["employees", "annualRevenue", "ledgerVersion", "deletedAt", "updatedAt", "version"]);

/** A subquery with one struct `r` per row of the JSON parameter $j. */
const staged = (cols: readonly string[], more: Record<string, unknown> = {}) => `(SELECT unnest(from_json($j, '[${JSON.stringify({
  ...Object.fromEntries(cols.map((n) => [n, LIST_COLUMNS.has(n) ? ["VARCHAR"] : NUMBER_COLUMNS.has(n) ? "DOUBLE" : "VARCHAR"])), ...more,
})}]')) AS r)`;

/**
 * Insert rows. A column one row has and another lacks is stored as null, not as the column's default: `newRow`
 * sets every column it can own that has a default or cannot be null.
 */
async function insertRows(c: DuckDBConnection, table: Spec["table"], rows: readonly Found[]) {
  if (!rows.length) return;
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  await c.run(`INSERT INTO ${table} (${cols.join(", ")}) SELECT ${cols.map((n) => `r.${n}`).join(", ")} FROM ${staged(cols)}`, { j: JSON.stringify(rows) });
}

/** Update rows by id, each only in the columns it names. */
async function updateRows(c: DuckDBConnection, table: Spec["table"], rows: readonly Found[]) {
  if (!rows.length) return;
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const sets = cols.filter((n) => n !== "id").map((n) => `${n} = ${rows.every((r) => Object.hasOwn(r, n)) ? `r.${n}` : `CASE WHEN list_contains(r.sets, '${n}') THEN r.${n} ELSE ${table}.${n} END`}`);
  await c.run(`UPDATE ${table} SET ${sets.join(", ")} FROM ${staged(cols, { sets: ["VARCHAR"] })} WHERE ${table}.id = r.id`,
    { j: JSON.stringify(rows.map((r) => ({ ...r, sets: Object.keys(r) }))) });
}

/**
 * Domains linked rows wait for: each lands once every other row holding it is
 * itself moving to another domain. Resolved as a set, so accounts that swapped
 * domains on the ledger swap them here too, whatever order they were applied in.
 */
async function retryPendingDomains(c: DuckDBConnection, now: number, refit: string[]) {
  const pending = await all(c, `SELECT p.stream, p.domain, p.since, p.kind, p.actor, a.id, a.domain AS current, a.fieldUpdatedAt FROM register_pending p
    JOIN accounts a ON a.stream = p.stream AND a.mergedInto IS NULL
    ORDER BY p.since, p.stream`);
  if (!pending.length) return [];
  const holders = await all(c, `SELECT stream, domain FROM accounts WHERE mergedInto IS NULL AND domain IN (${pending.map((p) => lit(String(p.domain))).join(", ")})`);
  const owners = new Map<string, Array<string | null>>();
  for (const h of holders) {
    const domain = String(h.domain);
    const streams = owners.get(domain) ?? [];
    streams.push(h.stream == null ? null : String(h.stream));
    owners.set(domain, streams);
  }
  const shrinkFeasible = (moves: typeof pending) => {
    const moving = new Set(moves.map((p) => String(p.stream)));
    let previous;
    do {
      previous = moving.size;
      for (const p of moves) {
        if (owners.get(String(p.domain))?.some((h) => h === null || !moving.has(h))) moving.delete(String(p.stream));
      }
    } while (moving.size < previous);
    return moves.filter((p) => moving.has(String(p.stream)));
  };

  let landed = shrinkFeasible(pending);
  for (const domain of new Set(landed.map((p) => p.domain))) {
    const claims = landed.filter((p) => p.domain === domain);
    if (claims.length < 2) continue;
    // An older outsider cannot take a domain if that would break the swap that frees it.
    const others = landed.filter((p) => p.domain !== domain);
    const winner = claims.find((claim) => shrinkFeasible([...others, claim]).includes(claim));
    landed = shrinkFeasible(landed.filter((p) => p.domain !== domain || p === winner));
  }
  for (const r of landed) {
    const fua = { ...parseFua(r.fieldUpdatedAt), domain: Number(r.since) };
    await c.run(`UPDATE accounts SET domain = $d, fieldUpdatedAt = $fua::JSON, source = $src, updatedAt = $now, version = version + 1 WHERE id = $id`,
      { d: String(r.domain), fua: JSON.stringify(fua), src: `ledger:${r.kind}`, now, id: String(r.id) });
    await writeHistory(c, [{ object: "account", id: String(r.id), field: "domain", oldValue: str(r.current), newValue: String(r.domain) }], String(r.actor), `ledger:${r.kind}`, now);
    await writeChanges(c, [{ object: "account", id: String(r.id), values: { domain: String(r.domain) } }], "edit", String(r.kind), now);
    await c.run(`DELETE FROM register_pending WHERE stream = $s`, { s: String(r.stream) });
    refit.push(String(r.id));
  }
  return landed.map((r) => String(r.domain));
}

/**
 * Fold an unlinked account row into a linked one that took its domain: its
 * contacts move over, and the service's own columns the linked row lacks (the
 * Salesforce id, revenue) come with it; segments and traits are combined,
 * the linked row's winning where both have a value. Then the duplicate goes.
 */
async function foldAccount(c: DuckDBConnection, into: Record<string, unknown>, from: Record<string, unknown>, now: number) {
  const fua = { ...parseFua(from.fieldUpdatedAt), ...parseFua(into.fieldUpdatedAt) };
  const segments = [...new Set([...((from.segmentIds as string[] | null) ?? []), ...((into.segmentIds as string[] | null) ?? [])])];
  const traits = { ...(from.traits ? JSON.parse(String(from.traits)) : {}), ...(into.traits ? JSON.parse(String(into.traits)) : {}) };
  const revenueFrom = into.revenue == null ? from : into;
  await c.run(`UPDATE contacts SET accountId = $to WHERE accountId = $from`, { to: String(into.id), from: String(from.id) });
  await c.run(`DELETE FROM accounts WHERE id = $from`, { from: String(from.id) });
  await c.run(`UPDATE accounts SET sfId = $sf, segmentIds = from_json($seg, '["VARCHAR"]'), traits = $traits, revenue = $rev, revenueSource = $rs, revenueConfidence = $rc,
      fieldUpdatedAt = $fua::JSON, updatedAt = $now WHERE id = $id`, {
    id: String(into.id), sf: (into.sfId ?? from.sfId ?? null) as string | null, seg: JSON.stringify(segments), traits: JSON.stringify(traits),
    rev: (revenueFrom.revenue ?? null) as number | null, rs: (revenueFrom.revenueSource ?? null) as string | null, rc: (revenueFrom.revenueConfidence ?? null) as number | null,
    fua: JSON.stringify(fua), now,
  });
}

/** Columns a linked row takes only from the ledger: an upsert or edit leaves them alone. */
export const LEDGER_OWNED: Record<RegisterObject, ReadonlySet<string>> = {
  account: new Set([...Object.values(SPECS.account.columns), "custom"]),
  contact: new Set([...Object.values(SPECS.contact.columns), "custom"]),
};
