// Duplicate candidates over the register (contract 1.24.0, CP15b). The matching is the pure
// core/objects/duplicates.ts, shared with the Convex fake; this reads the live rows it runs over.
// A row merged into another, or deleted, has `deletedAt` set and is not a candidate.
import { DuckDBScalarFunction, VARCHAR, type DuckDBConnection } from "@duckdb/node-api";
import { domainFamily, domainKey, linkedinKey, nameKey, findDuplicates, type DuplicateGroup, type DuplicateObject, type DuplicateRow } from "./core/objects/duplicates.ts";
import { all, one } from "./db.ts";
import { legacyScopeSql } from "./ops.ts";
import { HttpError } from "./errors.ts";
import type { Workspace } from "./workspace.ts";

export type DuplicatesResponse = { groups: DuplicateGroup[]; total: number };

/** The scan cap applies before filtering out singletons. */
export const DUPLICATE_SCAN_MAX = 500_000;

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

// DuckDB lower() and RE2 disagree with JS on Unicode case folding and whitespace.
// Normalize one vector at a time with the core functions. The two private contact
// keys mirror emailKey and personKey in core/objects/duplicates.ts.
const normalizers = {
  dup_domain: domainKey, dup_family: domainFamily, dup_name: nameKey, dup_linkedin: linkedinKey,
  dup_email: (s: string) => s.trim().toLowerCase(),
  dup_person: (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim(),
};

export function registerDuplicateKeys(c: DuckDBConnection) {
  for (const [name, normalize] of Object.entries(normalizers)) {
    c.registerScalarFunction(DuckDBScalarFunction.create({
      name, parameterTypes: [VARCHAR], returnType: VARCHAR,
      mainFunction: (_, input, output) => {
        const values = input.getColumnVector(0);
        for (let i = 0; i < input.rowCount; i++) {
          const key = normalize(String(values.getItem(i) ?? ""));
          output.setItem(i, key || null);
        }
        output.flush();
      },
    }));
  }
}

export async function existingProfiles(w: Workspace, profiles: { key: string; fullName: string; accountId?: string }[]) {
  return w.snapshot(async c => {
    const matches = await all(c, `WITH incoming AS (
      SELECT unnest(from_json($profiles, '[{"key":"VARCHAR","fullName":"VARCHAR","accountId":"VARCHAR"}]'), recursive := true)
    )
    SELECT i.key FROM incoming i JOIN contacts c ON dup_linkedin(c.linkedinUrl) = i.key
      WHERE c.deletedAt IS NULL
    UNION
    SELECT i.key FROM incoming i JOIN contacts c ON c.accountId = i.accountId AND lower(c.fullName) = lower(i.fullName)
      WHERE c.deletedAt IS NULL AND coalesce(c.linkedinUrl, '') = '' AND coalesce(c.sfId, '') = ''
      GROUP BY i.key, i.accountId, i.fullName
      HAVING (SELECT count(*) FROM contacts n WHERE n.deletedAt IS NULL AND n.accountId = i.accountId AND lower(n.fullName) = lower(i.fullName)) = 1`,
    { profiles: JSON.stringify(profiles) });
    return matches.map(row => String(row.key));
  });
}

/** Who has each profile, however their address is written: how many people, and one of them. */
export async function profileHolders(w: Workspace, keys: string[]) {
  return w.snapshot(async c => {
    const held = await all(c, `SELECT dup_linkedin(linkedinUrl) AS key, min(id) AS id, count(*) AS people FROM contacts
      WHERE deletedAt IS NULL AND linkedinUrl <> '' AND dup_linkedin(linkedinUrl) IN (SELECT unnest(from_json($keys, '["VARCHAR"]')))
      GROUP BY 1`, { keys: JSON.stringify(keys) });
    return held.map(row => ({ key: String(row.key), id: String(row.id), people: Number(row.people) }));
  });
}

export async function registerDuplicates(w: Workspace, object: DuplicateObject, limit: number, scope?: { owners: readonly string[]; unowned: boolean }): Promise<DuplicatesResponse> {
  return w.snapshot(c => duplicatesIn(c, object, limit, scope));
}

export async function duplicatesIn(c: DuckDBConnection, object: DuplicateObject, limit: number,
  scope?: { owners: readonly string[]; unowned: boolean }, page?: { offset?: number; listed?: string[] }): Promise<DuplicatesResponse> {
  // A scope (CP14, 1.29.0): candidates among the records the caller sees, so a group never names a hidden one.
  const params: Record<string, string> = {};
  const visible = scope ? ` AND ${legacyScopeSql(scope, params)}` : "";
  const account = object === "account";
  const source = `${account ? "accounts" : "contacts"} WHERE deletedAt IS NULL${visible}`;
  const columns = account ? "id, name, domain, linkedinUrl, industry AS detail"
    : "id, fullName AS name, email, additionalEmails, linkedinUrl, accountId, title AS detail";
  const keys = account
    ? `['l' || dup_linkedin(linkedinUrl), 'd' || dup_domain(domain), 'f' || dup_family(domain), 'n' || dup_name(name)]`
    : `list_concat(['l' || dup_linkedin(linkedinUrl),
        CASE WHEN accountId <> '' AND contains(dup_person(name), ' ') THEN 'p' || dup_person(name) || '@' || accountId END],
        list_distinct(list_transform(list_prepend(email, coalesce(additionalEmails, [])), e -> 'e' || dup_email(e))))`;
  const count = await one(c, `SELECT count(*) AS n FROM ${source}`, params);
  if (Number(count!.n) > DUPLICATE_SCAN_MAX) throw new HttpError(422, `duplicate detection reads at most ${DUPLICATE_SCAN_MAX} records in memory; narrow the scope`);
  // Keep even generic shared keys. Dropping part of a large bucket can make
  // it fall under the core's bucket cap and manufacture a match.
  const rows = await all(c, `WITH live AS MATERIALIZED (SELECT rowid AS pos, ${columns} FROM ${source}),
    keys AS MATERIALIZED (SELECT pos, unnest(${keys}) AS k FROM live),
    shared AS (SELECT k FROM keys WHERE k IS NOT NULL GROUP BY k HAVING count(*) > 1)
    SELECT * EXCLUDE (pos) FROM live SEMI JOIN (SELECT pos FROM keys JOIN shared USING (k)) USING (pos)
    ORDER BY pos`, params);
  const groups = findDuplicates(object, rows.map((r): DuplicateRow => ({
    id: String(r.id), name: String(r.name ?? ""), domain: str(r.domain), email: str(r.email),
    ...(Array.isArray(r.additionalEmails) && r.additionalEmails.length ? { otherEmails: r.additionalEmails.map(String) } : {}), linkedinUrl: str(r.linkedinUrl), accountId: str(r.accountId), detail: str(r.detail),
  })));
  const listed = page?.listed && new Set(page.listed);
  const offset = page?.offset ?? 0;
  const selected = listed ? groups.filter(g => g.members.some(m => listed.has(m.id))) : groups.slice(offset, offset + limit);
  return { groups: selected, total: groups.length };
}
