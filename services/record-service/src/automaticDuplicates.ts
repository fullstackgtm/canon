import type { DuckDBConnection } from "@duckdb/node-api";
import { all, lit, one } from "./db.ts";
import { findDuplicates } from "./core/objects/duplicates.ts";
import { duplicatesIn } from "./duplicates.ts";
import { ident, rowTable } from "./projection.ts";
import { buildsOf, throughOf } from "./projector.ts";
import type { DuplicatesBody } from "./contract.ts";
import type { Workspace } from "./workspace.ts";

// The projector commits all objects and the shard cursor together. A mirrored object
// without its first build, or an unfinished rebuild, can't prove absence of a lookup.
async function references(c: DuckDBConnection, people: { id: string; stream: string | null }[]) {
  const incomplete = await one(c, `SELECT 1 FROM projection_builds WHERE status = 'building'
    UNION ALL SELECT 1 FROM ledger_mirror m WHERE NOT EXISTS
      (SELECT 1 FROM projection_builds b WHERE b.object = m.object AND b.status = 'done') LIMIT 1`);
  if (incomplete) return null;
  const tables = new Map([["custom_records", false], ["accounts", false], ["contacts", true]]);
  for (const [object, { build }] of await buildsOf(c)) tables.set(rowTable(object, build), object === "contact");

  // Search the serialized row, including keys. Extract only exact JSON strings
  // matching a register or stream id, so expansion never materializes unrelated values.
  const owners = new Map<string, string>();
  for (const { id, stream } of people) {
    owners.set(id, id);
    if (stream) owners.set(stream, id);
  }
  if (!owners.size || [...owners.keys()].some(id => !/^[a-zA-Z0-9_-]+$/.test(id))) return null;
  const pattern = lit(`"(${[...owners.keys()].join("|")})"`);
  const linked = new Set<string>();
  for (const [table, contacts] of tables) {
    const owner = contacts ? `CASE WHEN p.id IN (${[...owners.keys()].map(lit)}) THEN p.id END` : "NULL";
    const matches = await all(c, `SELECT DISTINCT ${owner} AS owner,
      unnest(regexp_extract_all(to_json(p)::VARCHAR, ${pattern}, 1)) AS target FROM ${ident(table)} p`);
    for (const { owner, target } of matches) {
      const person = owners.get(String(target))!;
      if (!owner || owners.get(String(owner)) !== person) linked.add(person);
    }
  }
  return linked;
}

export async function automaticDuplicates(w: Workspace, request: NonNullable<DuplicatesBody["automatic"]>) {
  const { ids } = request;
  return w.snapshot(async c => {
    const people = Number((await one(c, "SELECT count(*) AS n FROM contacts WHERE deletedAt IS NULL"))!.n);
    const scan = ids ? null : await duplicatesIn(c, "contact", 200, undefined, request);
    const wanted = ids ?? scan!.groups.flatMap(g => g.members.map(m => m.id));
    if (!wanted.length) return { people, total: scan?.total ?? 0, groups: [] };
    const rows = await all(c, `WITH history AS (
        SELECT id, min(ts) AS born, list(DISTINCT origin) AS origins
        FROM changes WHERE object = 'contact' AND id IN (${wanted.map(lit)}) GROUP BY id)
      SELECT p.* EXCLUDE(fieldUpdatedAt), h.born, h.origins, a.id AS liveCompany, a.stream AS companyStream, a.domain AS companyDomain
      FROM contacts p LEFT JOIN history h ON h.id = p.id
      LEFT JOIN accounts a ON p.accountId = a.id AND a.deletedAt IS NULL AND a.mergedInto IS NULL
      WHERE p.deletedAt IS NULL AND p.mergedInto IS NULL AND p.id IN (${wanted.map(lit)})`);
    // A recheck only needs the announced copies. Run the same grouping rule
    // on those rows and refuse a missing, split or changed group.
    const selected = scan?.groups ?? findDuplicates("contact", rows.map(r => ({
      id: String(r.id), name: String(r.fullName), accountId: String(r.accountId),
      email: r.email as string | null, otherEmails: r.additionalEmails as string[] | null, linkedinUrl: r.linkedinUrl as string | null,
    }))).filter(g => g.size === wanted.length);
    if (!selected.length) return { people, total: 0, groups: [] };
    const byId = new Map(rows.map(row => [row.id, row]));
    const linked = await references(c, rows.map(row => ({ id: String(row.id), stream: row.stream ? String(row.stream) : null })));
    if (!linked) return { people, total: 0, groups: [], unchecked: "Waiting for record projections" };
    const through = await throughOf(c);
    return { people, total: scan?.total ?? selected.length, groups: selected.map(g => ({
      size: g.size, rows: g.members.map(m => byId.get(m.id)), linked: g.members.map(m => m.id).filter(id => linked.has(id)), through,
    })) };
  }).catch((error: unknown) => {
    if (/out of memory|memory limit|duplicate detection reads at most/i.test(String(error))) {
      return { people: 0, total: 0, groups: [], unchecked: "Not checked tonight. The register exceeds the scan limit." };
    }
    throw error;
  });
}
