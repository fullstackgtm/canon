// Pages reserve ledger-owned links immediately. Only a complete snapshot of all
// shards can decide which primary to publish to the register and CRM outbox.
import type { DuckDBConnection } from "@duckdb/node-api";
import { project, type FoldState } from "./core/objects/fold.ts";
import { edgeOf, indexObjectDef, type ObjectDef, type Edge, type ResolvedObjectDef } from "./core/objects/registry.ts";
import { fieldColumn } from "./core/objects/listSpec.ts";
import { ident, rowTable, stateTable } from "./projection.ts";
import { all, lit } from "./db.ts";
import { linkContactsByDomain, refitAccountsOfContacts, refitSql, writeChanges, writeHistory } from "./upsert.ts";
import { redirectsForIds } from "./survivors.ts";
import { isMergeRef } from "./register.ts";

type Touched = { edge: Edge; kind: string; actor: string; merged: boolean; at: number; observedAt: number; streamId: string };

export function collectContact(ids: Set<string>, def: ResolvedObjectDef, state: FoldState) {
  const row = project(def, state);
  const edge = edgeOf(row.values, row.deletedAt);
  if (edge?.association === "contact_account") ids.add(edge.fromId);
}

export async function queueContacts(c: DuckDBConnection, ids: ReadonlySet<string>) {
  if (!ids.size) return;
  await enqueueContacts(c, [...ids]);
  await markLedgerContacts(c, [...ids]);
}

export async function enqueueContacts(c: DuckDBConnection, ids: string[]) {
  await c.run(`INSERT OR IGNORE INTO pending_association_contacts VALUES ${ids.map((id) => `(${lit(id)})`).join(", ")}`);
}

async function markLedgerContacts(c: DuckDBConnection, ids: string[]) {
  if (ids.length) await c.run(`UPDATE contacts SET accountLedger = true WHERE mergedInto IS NULL AND accountLedger IS NOT TRUE AND id IN (${ids.map(lit).join(", ")})`);
}

export async function queueAssociationBuild(c: DuckDBConnection, def: ResolvedObjectDef, build: number) {
  const col = (name: string) => ident(fieldColumn(def.byApiName.get(name)!.fieldId));
  const owners = `SELECT DISTINCT ${col("fromId")} FROM ${ident(rowTable("association", build))}
    WHERE ${col("association")} = 'contact_account' AND ${col("fromId")} IS NOT NULL`;
  await c.run(`INSERT OR IGNORE INTO pending_association_contacts ${owners}`);
  await c.run(`UPDATE contacts SET accountLedger = true WHERE mergedInto IS NULL AND accountLedger IS NOT TRUE
    AND id IN (${owners})`);
}

export async function hasPendingAssociations(c: DuckDBConnection) {
  return (await all(c, "SELECT 1 FROM pending_association_contacts UNION ALL SELECT 1 FROM pending_merge_links LIMIT 1")).length > 0;
}

async function edgesByContact(c: DuckDBConnection, def: ResolvedObjectDef, build: number, ids: string[]) {
  const edges = await contactEdges(c, def, build, ids);
  const states = edges.length ? await all(c, `SELECT state FROM ${ident(stateTable("association", build))}
    WHERE id IN (${edges.map((r) => lit(String(r.id))).join(", ")})`) : [];
  const byContact = new Map<string, Touched[]>();
  for (const record of states) {
    const st = JSON.parse(String(record.state)) as FoldState;
    const row = project(def, st);
    const edge = edgeOf(row.values, row.deletedAt);
    if (!edge || edge.association !== "contact_account") continue;
    // Whoever set the primary flag's winning value: a person (`user:<userId>`) or the register row it was seeded from.
    const kind = row.meta.primary?.sourceKind ?? "ledger";
    const fact = st.fields.primary?.candidates.find((f) => f.factId === row.meta.primary?.factId);
    const actor = kind === "user" && fact ? fact.sourceRef.split(":")[1] || "user" : kind;
    byContact.set(edge.fromId, [...(byContact.get(edge.fromId) ?? []), { edge, kind, actor, merged: Boolean(fact && isMergeRef(fact.sourceRef)), at: fact ? fact.validFrom ?? fact.observedAt : -Infinity, observedAt: fact?.observedAt ?? -Infinity, streamId: st.streamId }]);
  }
  return byContact;
}

export async function flushPendingAssociations(c: DuckDBConnection, association: { def: ResolvedObjectDef; build: number } | undefined, after: string) {
  const batch = await all(c, "SELECT contact_id FROM pending_association_contacts WHERE contact_id > $cursor ORDER BY contact_id LIMIT 200", { cursor: after });
  if (!batch.length) return "";
  const ids = batch.map((r) => String(r.contact_id));
  const list = ids.map(lit).join(", ");
  const now = Date.now();
  const byContact = association ? await edgesByContact(c, association.def, association.build, ids) : new Map<string, Touched[]>();
  const contacts = await all(c, `SELECT id, accountId, IF(accountId = viaTargetId, viaAccountId, NULL) AS viaAccountId, accountLedger FROM contacts WHERE mergedInto IS NULL AND id IN (${list})`);
  const targets = new Set([...byContact.values()].flatMap(edges => edges.filter(t => t.edge.active && t.edge.primary).map(t => t.edge.toId)));
  for (const p of contacts) if (p.viaAccountId || p.accountId) targets.add(String(p.viaAccountId ?? p.accountId));
  const redirects = await redirectsForIds(c, "accounts", [...targets]);
  const unlinked: string[] = [];
  // A person moving decides whether either company has a buyer (contract 1.30.0): both are refit below.
  const moved = new Set<string>();
  const done = new Set(ids);
  for (const contact of contacts) {
    const contactId = String(contact.id);
    const touched = byContact.get(contactId) ?? [];
    const current = String(contact.accountId ?? "");
    const ledger = touched.length > 0 || contact.accountLedger === true;
    const original = String(contact.viaAccountId ?? current);
    if (!ledger && !original) {
      unlinked.push(contactId);
      continue;
    }
    touched.sort((a, b) => b.at - a.at || b.observedAt - a.observedAt ||
      (a.streamId < b.streamId ? -1 : a.streamId > b.streamId ? 1 : 0));
    const primary = touched.find((t) => t.edge.active && t.edge.primary);
    // An unrelated historical deletion must not clear a still-active demoted link.
    const removed = touched.find((t) => !t.edge.active && t.edge.toId === original)
      ?? (touched.some((t) => t.edge.active) ? undefined : touched[0]);
    const desired = primary?.edge.toId ?? (removed || (ledger && !touched.length) ? "" : original);
    const next = redirects.get(desired);
    // Keep an unresolved edge queued for the next pass without blocking the rest of this one.
    if (next === null) { done.delete(contactId); continue; }
    const via = next ? desired : null;
    const destination = next ?? desired;
    if (destination === current) {
      if ((ledger && !contact.accountLedger) || contact.viaAccountId !== via)
        await c.run(`UPDATE contacts SET accountLedger = $ledger, viaAccountId = $via, viaTargetId = IF($via IS NULL, NULL, accountId) WHERE id = $id`, { id: contactId, via, ledger });
      continue;
    }
    const by = primary ?? removed ?? { actor: "ledger", kind: "ledger", merged: false };
    await c.run(`UPDATE contacts SET accountId = $a, viaAccountId = $via, viaTargetId = IF($via IS NULL, NULL, $a), accountLedger = $ledger, updatedAt = $now, version = version + 1 WHERE id = $id`, { a: destination, via, ledger, now, id: contactId });
    for (const id of [current, destination]) if (id) moved.add(id);
    await writeHistory(c, [{ object: "contact", id: contactId, field: "accountId", oldValue: current, newValue: destination }], by.actor, `ledger:${by.kind}`, now);
    // A move a merge or its undo made goes out as op `merge`, which no CRM sync pushes.
    await writeChanges(c, [{ object: "contact", id: contactId, values: { accountId: destination } }], by.merged || via || !ledger ? "merge" : "edit", by.kind, now);
  }
  if (moved.size) await c.run(refitSql(`WHERE a.id IN (${[...moved].map(lit).join(", ")})`));
  if (done.size) await c.run(`DELETE FROM pending_association_contacts WHERE contact_id IN (${[...done].map(lit).join(", ")})`);
  if (unlinked.length) {
    const linked = await linkContactsByDomain(c, now, { contactIds: unlinked });
    await refitAccountsOfContacts(c, linked);
  }
  return ids.at(-1)!;
}

/** A contact arriving after its edges inherits ledger ownership even if every edge was deleted. */
export async function queueProjectedContacts(c: DuckDBConnection, contactIds: readonly string[]) {
  if (!contactIds.length) return;
  const contacts = await all(c, `SELECT id FROM contacts WHERE id IN (${contactIds.map(lit).join(", ")}) AND accountLedger IS NOT TRUE`);
  if (!contacts.length) return;
  // Another shard may still carry a primary or a deletion for this contact.
  const ids = contacts.map((r) => String(r.id));
  await enqueueContacts(c, ids);
  const [build] = await all(c, `SELECT build_id, def FROM projection_builds WHERE object = 'association' AND status = 'done'`);
  if (!build) return;
  const def = indexObjectDef(JSON.parse(String(build.def)) as ObjectDef);
  const edges = await contactEdges(c, def, Number(build.build_id), ids);
  await markLedgerContacts(c, edges.map((r) => String(r.contact_id)));
}

async function contactEdges(c: DuckDBConnection, def: ResolvedObjectDef, build: number, contactIds: readonly string[]) {
  const col = (apiName: string) => ident(fieldColumn(def.byApiName.get(apiName)!.fieldId));
  // Two steps, each a plain IN on an indexed column (projection.ts lookupIndexes): DuckDB uses an index only for a
  // scan filtered on that column alone, so the edge's other conditions are checked here, on the few rows it returns
  // (any other filter in the query, even in an outer select, is pushed into the scan and turns the index off).
  return (await all(c, `SELECT id, ${col("association")} AS association, ${col("fromId")} AS contact_id
    FROM ${ident(rowTable("association", build))} WHERE ${col("fromId")} IN (${contactIds.map(lit).join(", ")})`))
    .filter((r) => r.association === "contact_account");
}
