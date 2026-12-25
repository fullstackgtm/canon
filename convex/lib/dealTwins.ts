/**
 * Which of a workspace's own deals look like deals a CRM sync brought (docs/crm-later.md). A person who started with a
 * spreadsheet, or typed deals by hand, and connects HubSpot or Salesforce later has both.
 *
 * A pair is `clear` only when nothing else could be meant: one name, one company, one deal on each side, both open or
 * both closed the same way, due at about the same time. A file that CRM exported may carry its deal's own id, and then the
 * id decides instead. Even a clear pair waits for a person. Everything else that could be one deal is settled one at a time.
 */
import { parseDateCell } from "./objects/csvRecords.ts";
import { nameKey } from "./objects/duplicates.ts";

/** What matching reads of a deal. */
export type TwinDeal = {
  id: string; name: string; companyId?: string; amount?: number; currency: string; closeDate: string; isClosed: boolean; isWon: boolean;
};
export type TwinReason = "id" | "name" | "company" | "amount" | "closeDate";
export type TwinCandidate<D extends TwinDeal = TwinDeal> = { deal: D; reasons: TwinReason[]; clear: boolean };

/** Two deals of one name further apart than this may be two years' renewals. An open deal's date moves more than a closed one's. */
const APART_MS = { open: 92 * 86_400_000, closed: 31 * 86_400_000 };

/** A deal's name as people compare it. A name of punctuation alone is no name. */
export const dealNameKey = (name: string) => nameKey(name) || name.trim().toLowerCase();

const sameState = (a: TwinDeal, b: TwinDeal) => {
  if (a.isClosed !== b.isClosed || (a.isClosed && a.isWon !== b.isWon)) return false;
  const [x, y] = [parseDateCell(a.closeDate), parseDateCell(b.closeDate)];
  return x !== null && y !== null && Math.abs(x - y) <= APART_MS[a.isClosed ? "closed" : "open"];
};

/** Why two deals may be one, or none when they are not worth asking about. A name says so anywhere; at one company, so does the same money or the same day. */
export function twinReasons(a: TwinDeal, b: TwinDeal): TwinReason[] {
  const name = dealNameKey(a.name) === dealNameKey(b.name);
  const company = a.companyId !== undefined && a.companyId === b.companyId;
  const amount = a.amount !== undefined && a.amount > 0 && a.amount === b.amount && a.currency === b.currency;
  const closeDate = a.closeDate !== "" && a.closeDate === b.closeDate;
  if (!name && !(company && (amount || closeDate))) return [];
  return [...(name ? ["name" as const] : []), ...(company ? ["company" as const] : []), ...(amount ? ["amount" as const] : []), ...(closeDate ? ["closeDate" as const] : [])];
}

/**
 * The CRM deals one of the workspace's own may be, likeliest first. `rivals`: the workspace's other unjoined deals with
 * this name at this company. With one, no pair of them is clear. `ids`: whether the file `own` came from gave it an id of
 * that deal's CRM, and whether it is that deal's.
 */
export function twinsOf<D extends TwinDeal>(own: TwinDeal, crm: readonly D[], rivals: number, ids: (deal: D) => "same" | "other" | "none" = () => "none"): TwinCandidate<D>[] {
  const same = crm.filter((deal) => ids(deal) === "same");
  if (same.length === 1) return [{ deal: same[0], reasons: ["id", ...twinReasons(own, same[0])], clear: true }];
  const found = crm.flatMap((deal) => {
    const reasons = twinReasons(own, deal);
    return reasons.length ? [{ deal, reasons }] : [];
  });
  const named = found.filter((f) => f.reasons.includes("name") && f.reasons.includes("company"));
  const clear = rivals === 0 && named.length === 1 && ids(named[0].deal) === "none" && sameState(own, named[0].deal) ? named[0].deal : null;
  const weight = (r: readonly TwinReason[]) => (r.includes("name") ? 4 : 0) + (r.includes("company") ? 2 : 0) + (r.includes("amount") ? 1 : 0) + (r.includes("closeDate") ? 1 : 0);
  return found.map((f) => ({ ...f, clear: f.deal === clear })).sort((a, b) => weight(b.reasons) - weight(a.reasons));
}
