import type { DuckDBConnection } from "@duckdb/node-api";
import { all, lit } from "./db.ts";
import { refitSql, writeChanges, writeHistory } from "./upsert.ts";

type Table = "accounts" | "contacts";

/** Each seed supplies id and mergedInto. UNION visits each (original, id) once, so a cycle has no destination. */
function survivorsSql(table: Table, seeds: string) {
  return `WITH RECURSIVE path(original, id, destination) AS (
    SELECT id, id, mergedInto FROM (${seeds})
    UNION
    SELECT p.original, r.id, r.mergedInto FROM path p
      JOIN ${table} r ON r.stream = p.destination
  ) SELECT original, id FROM path WHERE destination IS NULL`;
}

/** Load the final rows together, preserving the original keys for matching and the original ids for undo. */
export async function loadSurvivors(c: DuckDBConnection, table: Table, matches: Record<string, unknown>[], columns: string) {
  const redirects = new Map<string, string | null>();
  const merged = matches.filter(r => r.mergedInto != null);
  if (!merged.length) return redirects;
  for (const row of merged) redirects.set(String(row.id), null);
  const seeds = JSON.stringify(merged.map(({ id, mergedInto }) => ({ id, mergedInto })));
  const paths = survivorsSql(table, `SELECT unnest(from_json($seeds, '[{"id":"VARCHAR","mergedInto":"VARCHAR"}]'), recursive := true)`);
  const rows = await all(c, `SELECT original, ${columns} FROM (${paths}) JOIN ${table} USING (id)`, { seeds });
  const loaded = new Set(matches.map(r => r.id));
  for (const { original, ...row } of rows) {
    redirects.set(String(original), String(row.id));
    if (!loaded.has(row.id)) {
      matches.push(row);
      loaded.add(row.id);
    }
  }
  return redirects;
}

export async function redirectsForIds(c: DuckDBConnection, table: Table, ids: readonly string[]) {
  if (!ids.length) return new Map<string, string | null>();
  const merged = await all(c, `SELECT id, mergedInto FROM ${table} WHERE mergedInto IS NOT NULL AND id IN (${ids.map(lit).join(",")})`);
  return loadSurvivors(c, table, merged, "id, mergedInto");
}

/** One transaction per batch. Resolve from the original company, even if the last survivor was itself merged. */
export async function settleMergedLinks(c: DuckDBConnection) {
  const limit = 5000;
  const paths = survivorsSql("accounts", `SELECT id, mergedInto FROM accounts WHERE mergedInto IS NOT NULL
    OR id IN (SELECT viaAccountId FROM contacts WHERE viaAccountId IS NOT NULL)`);
  const batch = await all(c, `
    SELECT p.id, p.accountId AS previous, r.original, r.id AS nextId FROM contacts p
      JOIN (${paths}) r ON IF(p.accountId = p.viaTargetId, p.viaAccountId, p.accountId) = r.original
      WHERE p.mergedInto IS NULL AND (p.accountId <> r.id OR (p.viaAccountId IS NOT NULL AND r.id = r.original))
      LIMIT ${limit}`);
  if (batch.length < limit) await c.run("DELETE FROM pending_merge_links");
  if (!batch.length) return 0;
  const now = Date.now();
  await c.run(`UPDATE contacts SET accountId = m.nextId, viaAccountId = nullif(m.original, m.nextId), viaTargetId = nullif(m.nextId, m.original),
      version = version + 1, updatedAt = $now
    FROM (SELECT unnest(from_json($batch, '[{"id":"VARCHAR","original":"VARCHAR","nextId":"VARCHAR"}]'), recursive := true)) m
    WHERE contacts.id = m.id`, { batch: JSON.stringify(batch), now });
  const moves = batch.filter(r => r.previous !== r.nextId);
  await writeHistory(c, moves.map(r => ({ object: "contact", id: String(r.id), field: "accountId",
    oldValue: String(r.previous), newValue: String(r.nextId) })), "ledger", "ledger:merge", now);
  await writeChanges(c, moves.map(r => ({ object: "contact", id: String(r.id), values: { accountId: r.nextId } })), "merge", "ledger", now);
  const affected = new Set(moves.flatMap(r => [String(r.previous), String(r.nextId)]));
  if (affected.size) await c.run(refitSql(`WHERE a.id IN (${[...affected].map(lit).join(",")})`));
  return moves.length;
}
