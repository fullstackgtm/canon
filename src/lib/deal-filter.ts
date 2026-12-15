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

export const matchesDealStatus = (status: string | undefined, deal: DealOutcome) =>
  status === "all" || dealStatusOf(deal) === (status || DEAL_FILTER_DEFAULTS.status);

export const isDefaultDealFilter = (state: Partial<DealFilter>) => !state.q && (state.status || DEAL_FILTER_DEFAULTS.status) === DEAL_FILTER_DEFAULTS.status;
