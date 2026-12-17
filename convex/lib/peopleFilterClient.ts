import { ConvexError } from "convex/values";
import { may, type Access } from "./access.ts";
import { IN_VALUES_MAX, isFilterGroupId, LIST_LIMIT_MAX, ListRequestError, SCOPE_IDS_MAX, type CompanyPredicate, type ListFilter, type ListRow, type RegisterListRow } from "./objects/listSpec.ts";
import { relatedPeopleField, splitPeopleFilters } from "./objects/peopleFilters.ts";
import { atLeastVersion, type RecordClient } from "./recordClient.ts";

export const PEOPLE_FILTER_DEAL_BATCH = 20;

/** Hydrate only the requested relationships, through the caller's scoped client. */
export async function peopleColumnRows(client: RecordClient, ws: string, rows: readonly RegisterListRow[], relations: readonly ("company" | "deal")[], dealsOf: (id: string) => Promise<string[]>): Promise<ListRow[]> {
  if (!relations.length || !rows.length) return [...rows];
  const related = new Map(rows.map((r) => [r.id, {} as NonNullable<ListRow["related"]>]));
  for (const relation of new Set(relations)) {
    if (relation === "company") await client.checkReadFields?.("contact", ["accountId"]);
    const idsByRow = new Map<string, string[]>();
    for (const row of rows) idsByRow.set(row.id, relation === "company" ? (row.accountId ? [row.accountId] : []) : await dealsOf(row.id));
    const ids = [...new Set([...idsByRow.values()].flat())];
    const found = new Map<string, ListRow>();
    const batch = Math.min(IN_VALUES_MAX, LIST_LIMIT_MAX);
    for (let i = 0; i < ids.length; i += batch) {
      const req = { filter: [{ field: "id", op: "in" as const, value: ids.slice(i, i + batch) }], limit: batch };
      const page = relation === "company" ? await client.listRegister(ws, "account", req) : await client.listObjects(ws, "deal", req);
      for (const row of page.rows) found.set(row.id, row);
    }
    for (const row of rows) related.get(row.id)![relation] = [...new Set(idsByRow.get(row.id))].flatMap((id) => found.get(id) ?? []);
  }
  return rows.map((row) => ({ ...row, related: related.get(row.id)! }));
}

/** Resolve relationship predicates before the contact list or aggregate applies its own scope, count and cursor. */
export function peopleFilterClient(client: RecordClient, accesses: readonly Access[], members: (streams: string[]) => Promise<string[]>): RecordClient {
  const prepare = async <T extends { filter?: readonly ListFilter[]; company?: CompanyPredicate }>(ws: string, req: T): Promise<T> => {
    if (!req.filter?.some((f) => relatedPeopleField(f.field))) return req;
    if (!accesses.every((a) => may(a, "contact", "read"))) throw new ConvexError("People filters require access to people");
    const { account, contact, deal } = splitPeopleFilters(req.filter);

    if (account.length) {
      if (!accesses.every((a) => may(a, "account", "read"))) throw new ConvexError("Company filters require access to companies");
      await client.checkReadFields?.("contact", ["accountId"]);
      await client.checkReadFields?.("account", account.map((f) => f.field));
      if (client.mode === "http" && !atLeastVersion(await client.contractVersion(), "1.51.0")) {
        throw new ListRequestError("Company filters need record service 1.51.0 or newer. Ask an admin to update the record service.");
      }
    }

    if (deal.length && !accesses.every((a) => may(a, "deal", "read"))) throw new ConvexError("Opportunity filters require access to opportunities");
    // Each group asks whether one visible deal matches all its clauses. Different groups may match different deals.
    const dealGroups = new Map<number | undefined, ListFilter[]>();
    for (const { orGroup, ...clause } of deal) {
      if (orGroup !== undefined && !isFilterGroupId(orGroup)) throw new ListRequestError("Invalid opportunity filter group");
      const clauses = dealGroups.get(orGroup) ?? [];
      clauses.push(clause);
      dealGroups.set(orGroup, clauses);
    }
    for (const [orGroup, clauses] of dealGroups) {
      const ids = new Set<string>();
      let cursor: string | null = null;
      let scanned = 0;
      do {
        const page = await client.listObjects(ws, "deal", { filter: clauses, limit: LIST_LIMIT_MAX, ...(cursor ? { cursor } : {}) });
        scanned += page.rows.length;
        if (page.total > SCOPE_IDS_MAX || scanned > SCOPE_IDS_MAX) {
          throw new ConvexError(`The filter matches more than ${SCOPE_IDS_MAX} opportunities. Narrow the opportunity filters.`);
        }
        for (let i = 0; i < page.rows.length; i += PEOPLE_FILTER_DEAL_BATCH) {
          const streams = page.rows.slice(i, i + PEOPLE_FILTER_DEAL_BATCH).map((r) => r.id);
          for (const id of await members(streams)) ids.add(id);
          if (ids.size > IN_VALUES_MAX) {
            throw new ConvexError(`The matching opportunities include more than ${IN_VALUES_MAX} people. Narrow the opportunity filters.`);
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
      // Register ids are nonempty. An empty match set must still add a predicate.
      contact.push({ field: "id", ...(ids.size ? { op: "in", value: [...ids].sort() } : { op: "eq", value: "" }), ...(orGroup !== undefined && orGroup > 0 ? { orGroup } : {}) });
    }

    return {
      ...req,
      filter: contact,
      ...(account.length ? { company: { fields: ["fit", "icpIds"], ...req.company, filter: [...(req.company?.filter ?? []), ...account] } } : {}),
    };
  };

  return {
    ...client,
    async listBatch(ws, queries) {
      return client.listBatch(ws, await Promise.all(queries.map(async (q) =>
        q.kind === "register" && q.object === "contact" ? { ...q, body: await prepare(ws, q.body) } : q)));
    },
    async listRegister(ws, object, req) {
      return client.listRegister(ws, object, object === "contact" ? await prepare(ws, req) : req);
    },
    async aggregateBatch(ws, object, reqs) {
      return client.aggregateBatch(ws, object, object === "contact" ? await Promise.all(reqs.map((req) => prepare(ws, req))) : reqs);
    },
    async aggregate(ws, object, req) {
      return client.aggregate(ws, object, object === "contact" ? await prepare(ws, req) : req);
    },
  };
}
