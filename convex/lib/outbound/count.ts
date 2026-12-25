/**
 * How many people an audience holds, how many have an email and which custom
 * fields they carry, asked of the record service instead of read row by row.
 * The total and emails are what counting the resolved people (resolve.ts) would give. Which custom fields are in use
 * is a hint, not a list of what an export will carry: an export reads their values from the ledger, which the service
 * trails by seconds.
 *
 * Pure: no database access, no Node-only imports.
 */
import { FILTERS_MAX, LIST_LIMIT_MAX, type ListFilter, type ListRequest, type ListResponse } from "../objects/listSpec.ts";
import { emailKey, variableName } from "./audience.ts";

export type AudienceCount = { total: number; withEmail: number; customVariables: string[] };

export type CountPorts = {
  /** Contact lists, answered in order. */
  lists(requests: ListRequest[]): Promise<ListResponse[]>;
  /** False when the reader's role hides emails: nobody has one, as far as they can see. */
  seesEmail: boolean;
  /** The custom contact fields in use that the reader sees, by apiName. */
  customFields: readonly string[];
  /** The people added one at a time whom the filter does not match: each one's email and the custom fields they have. */
  added(ids: string[]): Promise<Array<{ email?: string | null; customFields: string[] }>>;
};

/** Related conditions are judged person by person, and a full filter has no room for the condition a count adds. */
export const countable = (filter: readonly ListFilter[], related: readonly unknown[] = []) => !related.length && filter.length < FILTERS_MAX;

export async function countAudience(ports: CountPorts, filter: readonly ListFilter[], addedIds: readonly string[] = []): Promise<AudienceCount> {
  const emails: ListRequest[] = ports.seesEmail ? [{ filter: [...filter, { field: "email", op: "notEmpty" }], fields: [], limit: 1 }] : [];
  const ids = [...new Set(addedIds)];
  const overlaps: ListRequest[] = [];
  for (let i = 0; i < ids.length; i += LIST_LIMIT_MAX) {
    overlaps.push({ filter: [...filter, { field: "id", op: "in", value: ids.slice(i, i + LIST_LIMIT_MAX) }], fields: [], skipCount: true, limit: LIST_LIMIT_MAX });
  }
  // Asked together, so a person whose record changes meanwhile is not counted by both the filter and the added list.
  // A batch answers 20 queries from one snapshot, which is about 3,600 added people.
  const { fields, pages: [first, ...rest] } = await withKnownFields(ports, (named) => [{ filter, fields: named, limit: LIST_LIMIT_MAX }, ...emails, ...overlaps]);
  const matched = new Set(rest.slice(emails.length).flatMap((page) => page.rows.map((r) => r.id)));
  const beyond = ids.filter((id) => !matched.has(id));
  const [people, used] = await Promise.all([beyond.length ? ports.added(beyond) : [], usedFields(ports, filter, fields, first)]);

  return {
    total: first.total + people.length,
    withEmail: (emails.length ? rest[0].total : 0) + people.filter((p) => emailKey(p.email)).length,
    customVariables: [...new Set([...used, ...people.flatMap((p) => p.customFields)].map(variableName))].sort(),
  };
}

const has = (row: ListResponse["rows"][number], field: string) => {
  const value = row.values[field];
  return Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined && value !== "";
};

/** The custom fields somebody the filter matches has a value for: those on its first page, then a check for the rest, as many to a query as its filter has room for. */
async function usedFields(ports: CountPorts, filter: readonly ListFilter[], fields: readonly string[], first: ListResponse): Promise<string[]> {
  const used = fields.filter((field) => first.rows.some((row) => has(row, field)));
  if (first.rows.length >= first.total) return used;
  // A group the filter does not use; there are as many as a filter has conditions, and a countable one has room.
  const anyGroup = Array.from({ length: FILTERS_MAX }, (_, i) => i + 1).find((id) => !filter.some((f) => f.anyGroup === id));
  let left = chunks(fields.filter((field) => !used.includes(field)), FILTERS_MAX - filter.length);
  while (left.length) {
    const pages = await ports.lists(left.map((some) => ({
      filter: [...filter, ...some.map((field): ListFilter => ({ field, op: "notEmpty", anyGroup }))], fields: some, skipCount: true, limit: LIST_LIMIT_MAX,
    })));
    left = left.flatMap((some, i) => {
      const { rows } = pages[i];
      const found = some.filter((field) => rows.some((row) => has(row, field)));
      used.push(...found);
      if (rows.length < LIST_LIMIT_MAX) return [];
      // A full page may hide the others. One of blank formulas only says nothing about them, so each is asked alone.
      return found.length ? chunks(some.filter((field) => !found.includes(field)), some.length) : some.length > 1 ? chunks(some, 1) : [];
    });
  }
  return used;
}

/** A custom field the service has not read into its definitions yet has no values there to find: asked again without it. */
async function withKnownFields(ports: CountPorts, requests: (fields: string[]) => ListRequest[]): Promise<{ fields: string[]; pages: ListResponse[] }> {
  let fields = [...ports.customFields];
  for (;;) {
    try {
      return { fields, pages: await ports.lists(requests(fields)) };
    } catch (cause) {
      const unread = /^unknown field (custom\.\S+)$/.exec(String((cause as Error | undefined)?.message))?.[1];
      if (!unread || !fields.includes(unread)) throw cause;
      fields = fields.filter((field) => field !== unread);
    }
  }
}

const chunks = <T>(xs: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
