/**
 * What a search on the Opportunities page lists: deals whose own name holds the words, or whose account's does.
 * `deals.search` and the page (src/lib/deal-filter.ts) build the same filter from it, so an answer is known by its filter.
 */
import type { ListFilter } from "./objects/listSpec.ts";

/** A search with the accounts it matched: `companyIds` for deals linked to a company, `dealIds` for deals a CRM sync tied to its own account. */
export type DealSearch = { q: string; companyIds: readonly string[]; dealIds: readonly string[] };
const ANY_MATCH = 1;

export function dealSearchFilter({ q, companyIds, dealIds }: DealSearch): ListFilter[] {
  if (!q) return [];
  return [
    { field: "name", op: "contains", value: q, anyGroup: ANY_MATCH },
    ...(companyIds.length ? [{ field: "companyId", op: "in" as const, value: [...companyIds], anyGroup: ANY_MATCH }] : []),
    ...(dealIds.length ? [{ field: "id", op: "in" as const, value: [...dealIds], anyGroup: ANY_MATCH }] : []),
  ];
}
