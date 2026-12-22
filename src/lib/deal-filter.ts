import type { ListFilter, ListSort } from "../../convex/lib/objects/listSpec.ts";

export type DealStatus = "open" | "won" | "lost";

export const DEAL_FILTER_DEFAULTS = { status: "open", q: "" };
export type DealFilter = typeof DEAL_FILTER_DEFAULTS;

export const DEAL_STATUSES: ReadonlyArray<{ key: DealStatus | "all"; label: string }> = [
  { key: "open", label: "Open" },
  { key: "won", label: "Won" },
  { key: "lost", label: "Lost" },
  { key: "all", label: "All" },
];

type DealOutcome = { isClosed?: boolean; isWon?: boolean };

export function dealStatusOf({ isClosed, isWon }: DealOutcome): DealStatus | null {
  if (isClosed === false) return "open";
  if (isClosed !== true || typeof isWon !== "boolean") return null;
  return isWon ? "won" : "lost";
}

export function dealStageText(deal: DealOutcome & { stage?: string | null }, label: (stage: string) => string) {
  const status = dealStatusOf(deal);
  if (status === "won") return "Closed won";
  if (status === "lost") return "Closed lost";
  return deal.stage ? label(deal.stage) : deal.isClosed ? "Closed" : "";
}

export const isDefaultDealFilter = (state: Partial<DealFilter>) => !state.q && (state.status || DEAL_FILTER_DEFAULTS.status) === DEAL_FILTER_DEFAULTS.status;

/** A Stage filter on every stage of this name: a chart lane holds all pipelines' stages that share one. */
export const STAGE_NAMED = "name:";
/** The Owner filter's value for deals nobody owns. */
export const NO_OWNER = "none";

/** What the page filters by, as it stands in the URL; `status` is the one in force (a role may not see outcomes). */
export type DealListState = { status: string; owner: string; type: string; pipeline: string; stage: string; from: string; to: string };
type StageChoice = { value: string; label: string; pipeline: string };
/** A search with the accounts it matched (deals.accountMatches). */
export type DealSearch = { q: string; companyIds: readonly string[]; dealIds: readonly string[] };

const STATUS_FILTER: Record<string, ListFilter[]> = {
  open: [{ field: "isClosed", op: "eq", value: false }],
  won: [{ field: "isClosed", op: "eq", value: true }, { field: "isWon", op: "eq", value: true }],
  lost: [{ field: "isClosed", op: "eq", value: true }, { field: "isWon", op: "eq", value: false }],
};
const ANY_MATCH = 1;

/**
 * The page's filters as the record service takes them. A field the reader's role hides (`visible`) is left out, so a
 * link shared by someone who sees it still opens. A stage or pipeline that no longer exists matches nothing.
 */
export function dealListFilter(state: DealListState, search: DealSearch, stages: readonly StageChoice[], visible: (field: string) => boolean): ListFilter[] {
  const out: ListFilter[] = [...(STATUS_FILTER[state.status] ?? [])];
  const stageIn = (values: string[]) => out.push({ field: "stage", op: "in", value: values.length ? values : [""] });
  if (state.owner && visible("ownerId")) out.push(state.owner === NO_OWNER ? { field: "ownerId", op: "empty" } : { field: "ownerId", op: "eq", value: state.owner });
  if (state.type && visible("dealType")) out.push({ field: "dealType", op: "eq", value: state.type });
  if (visible("stage")) {
    if (state.pipeline) stageIn(stages.filter((s) => s.pipeline === state.pipeline).map((s) => s.value));
    if (state.stage.startsWith(STAGE_NAMED)) stageIn(stages.filter((s) => s.label === state.stage.slice(STAGE_NAMED.length)).map((s) => s.value));
    else if (state.stage) stageIn([state.stage]);
  }
  if (visible("closeDate")) {
    if (state.from) out.push({ field: "closeDate", op: "gte", value: state.from });
    if (state.to) out.push({ field: "closeDate", op: "lte", value: state.to });
  }
  if (search.q) {
    out.push({ field: "name", op: "contains", value: search.q, anyGroup: ANY_MATCH });
    if (search.companyIds.length && visible("companyId")) out.push({ field: "companyId", op: "in", value: [...search.companyIds], anyGroup: ANY_MATCH });
    if (search.dealIds.length) out.push({ field: "id", op: "in", value: [...search.dealIds], anyGroup: ANY_MATCH });
  }
  return out;
}

/** The columns a header sorts by: the ones the record service orders as the page shows them. */
export const DEAL_SORTS = ["name", "amount", "closeDate"] as const;
export type DealSortKey = (typeof DEAL_SORTS)[number];

/** The sort in the URL ("-amount"), or close date when it names a column that no longer sorts or is hidden. */
export function dealListSort(sort: string, visible: (field: string) => boolean): ListSort | undefined {
  const field = sort.replace(/^-/, "") as DealSortKey;
  if (DEAL_SORTS.includes(field) && visible(field)) return { field, dir: sort.startsWith("-") ? "desc" : "asc" };
  return visible("closeDate") ? { field: "closeDate", dir: "asc" } : undefined;
}
