// Edge streams (CP3, contract 1.20.0; convex/lib/objects/associations.ts). The
// projector keeps them in p_association like any object; for contact-to-company
// edges it also writes the contact's register accountId from its primary edge,
// in the same transaction, and marks the contact `accountLedger` so upserts and
// domain linking leave that accountId alone from then on.
//
// A contact's edges in one batch are resolved together: an active primary edge
// among them sets the account; otherwise a removed edge clears the account
// while it is that edge's company. Convex keeps at most one primary per
// contact at the source. While projections overlap during a move, the newest
// winning primary fact decides between them, including across rebuild chunks.
import type { DuckDBConnection } from "@duckdb/node-api";
import { project, type FoldState } from "./core/objects/fold.ts";
import { edgeOf, indexObjectDef, type ObjectDef, type Edge, type ResolvedObjectDef } from "./core/objects/registry.ts";
import { fieldColumn } from "./core/objects/listSpec.ts";
import { ident, rowTable, stateTable } from "./projection.ts";
import { all, lit } from "./db.ts";
import { refitSql, writeChanges, writeHistory } from "./upsert.ts";
import { isMergeRef } from "./register.ts";

type Touched = { edge: Edge; kind: string; actor: string; merged: boolean; at: number; observedAt: number; streamId: string };

export async function writeBackAssociations(c: DuckDBConnection, def: ResolvedObjectDef, states: readonly FoldState[], now: number, buildId?: number) {
  const incoming = states;
  const primaryContacts = new Set(states.flatMap((st) => {
    const row = project(def, st), edge = edgeOf(row.values, row.deletedAt);
    return edge?.association === "contact_account" && edge.active && edge.primary ? [edge.fromId] : [];
  }));
  if (primaryContacts.size) {
    const build = buildId ?? Number((await all(c, `SELECT build_id FROM projection_builds WHERE object = 'association' AND status = 'done'`))[0]?.build_id);
    if (Number.isFinite(build)) {
      const projected = await primaryStates(c, def, build, [...primaryContacts]);
      const replaced = new Set(incoming.map((st) => st.streamId));
      states = [...incoming, ...projected.filter((st) => !replaced.has(st.streamId))];
    }
  }
  const byContact = new Map<string, Touched[]>();
  for (const st of states) {
    const row = project(def, st);
    const edge = edgeOf(row.values, row.deletedAt);
    if (!edge || edge.association !== "contact_account") continue;
    // Whoever set the primary flag's winning value: a person (`user:<userId>`) or the register row it was seeded from.
    const kind = row.meta.primary?.sourceKind ?? "ledger";
    const fact = st.fields.primary?.candidates.find((f) => f.factId === row.meta.primary?.factId);
    const actor = kind === "user" && fact ? fact.sourceRef.split(":")[1] || "user" : kind;
    byContact.set(edge.fromId, [...(byContact.get(edge.fromId) ?? []), { edge, kind, actor, merged: Boolean(fact && isMergeRef(fact.sourceRef)), at: fact ? fact.validFrom ?? fact.observedAt : -Infinity, observedAt: fact?.observedAt ?? -Infinity, streamId: st.streamId }]);
  }
  // A person moving decides whether either company has a buyer (contract 1.30.0): both are refit below.
  const moved = new Set<string>();
  for (const [contactId, touched] of byContact) {
    const contact = (await all(c, `SELECT accountId, accountLedger FROM contacts WHERE id = $id LIMIT 1`, { id: contactId }))[0];
    if (!contact) continue;
    const current = String(contact.accountId ?? "");
    const primary = touched.filter((t) => t.edge.active && t.edge.primary).sort((a, b) =>
      b.at - a.at || b.observedAt - a.observedAt || (a.streamId < b.streamId ? -1 : a.streamId > b.streamId ? 1 : 0))[0];
    // Only a removed edge clears its company: a demoted one is always demoted alongside the edge promoted in its
    // place, which can be on another shard and so be applied later.
    const cleared = !primary && touched.some((t) => !t.edge.active && t.edge.toId === current);
    const next = primary ? primary.edge.toId : cleared ? "" : current;
    if (next === current) {
      if (contact.accountLedger !== true) await c.run(`UPDATE contacts SET accountLedger = true WHERE id = $id`, { id: contactId });
      continue;
    }
    const by = primary ?? touched.find((t) => t.edge.toId === current)!;
    await c.run(`UPDATE contacts SET accountId = $a, accountLedger = true, updatedAt = $now, version = version + 1 WHERE id = $id`, { a: next, now, id: contactId });
    for (const id of [current, next]) if (id) moved.add(id);
    await writeHistory(c, [{ object: "contact", id: contactId, field: "accountId", oldValue: current, newValue: next }], by.actor, `ledger:${by.kind}`, now);
    // A move a merge or its undo made goes out as op `merge`, which no CRM sync pushes.
    await writeChanges(c, [{ object: "contact", id: contactId, values: { accountId: next } }], by.merged ? "merge" : "edit", by.kind, now);
  }
  if (moved.size) await c.run(refitSql(`WHERE a.id IN (${[...moved].map(lit).join(", ")})`));
}

/** Apply an edge projected before its contact existed, before domain linking can guess a company. */
export async function applyPrimaryAssociations(c: DuckDBConnection, contactIds: readonly string[], now: number) {
  if (!contactIds.length) return;
  const [build] = await all(c, `SELECT build_id, def FROM projection_builds WHERE object = 'association' AND status = 'done'`);
  if (!build) return;
  const def = indexObjectDef(JSON.parse(String(build.def)) as ObjectDef);
  const contacts = await all(c, `SELECT id FROM contacts WHERE id IN (${contactIds.map(lit).join(", ")}) AND accountLedger IS NOT TRUE`);
  if (!contacts.length) return;
  await writeBackAssociations(c, def, await primaryStates(c, def, Number(build.build_id), contacts.map((r) => String(r.id))), now);
}

async function primaryStates(c: DuckDBConnection, def: ResolvedObjectDef, build: number, contactIds: readonly string[]): Promise<FoldState[]> {
  const col = (apiName: string) => ident(fieldColumn(def.byApiName.get(apiName)!.fieldId));
  // Two steps, each a plain IN on an indexed column (projection.ts lookupIndexes): DuckDB uses an index only for a
  // scan filtered on that column alone, so the edge's other conditions are checked here, on the few rows it returns
  // (any other filter in the query, even in an outer select, is pushed into the scan and turns the index off).
  const edges = (await all(c, `SELECT id, ${col("association")} AS association, ${col("primary")} AS "primary", deleted_at
    FROM ${ident(rowTable("association", build))} WHERE ${col("fromId")} IN (${contactIds.map(lit).join(", ")})`))
    .filter((r) => r.association === "contact_account" && r.primary === true && r.deleted_at == null);
  if (!edges.length) return [];
  const rows = await all(c, `SELECT state FROM ${ident(stateTable("association", build))} WHERE id IN (${edges.map((r) => lit(String(r.id))).join(", ")})`);
  return rows.map((r) => JSON.parse(String(r.state)) as FoldState);
}
