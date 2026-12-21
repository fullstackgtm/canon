/**
 * How much on-demand contact lookup a workspace gets on Canon's data balance (docs/pricing.md). A self-hosted
 * deployment pays for its own treg key, so its workspaces always count as paying.
 */
import type { Doc } from "../_generated/dataModel";
import { paidBalanceMicro } from "./creditPacks";
import { isSelfHost } from "./integrationsAvailable.ts";
import { FREE_PAID_EMAIL_HITS_PER_MONTH, FREE_PAID_PHONE_HITS_PER_MONTH, PAID_EMAIL_HITS_PER_MONTH, PAID_PHONE_HITS_PER_MONTH } from "./providers/registry";

type Org = Pick<Doc<"organizations">, "planTier" | "stripeSubscriptionId" | "metronomeContractId" | "creditBalanceMicro" | "creditUnit">;

/** Whether the workspace has ever paid: a plan, a past subscription, or credits (the first purchase opens the Metronome contract). */
const hasPaid = (org: Org) =>
  (org.planTier ?? "free") !== "free" || Boolean(org.stripeSubscriptionId) || Boolean(org.metronomeContractId) || paidBalanceMicro(org) > 0;

/**
 * Paid hits a month, and whether lookups also draw on the daily budget. Anyone can open free workspaces, so together
 * they share one budget; a workspace that has paid is bounded by its own allowance, and others can't use it up.
 */
export function lookupAllowance(org: Org | null): { emailHits: number; phoneHits: number; sharesBudget: boolean } {
  return isSelfHost() || (org && hasPaid(org))
    ? { emailHits: PAID_EMAIL_HITS_PER_MONTH, phoneHits: PAID_PHONE_HITS_PER_MONTH, sharesBudget: false }
    : { emailHits: FREE_PAID_EMAIL_HITS_PER_MONTH, phoneHits: FREE_PAID_PHONE_HITS_PER_MONTH, sharesBudget: true };
}

/** The most Canon spends on lookups per UTC day across all workspaces that have never paid. */
const FREE_BUDGET_USD = 50;

export function freeLookupBudgetCents(): number {
  const set = process.env.FREE_LOOKUPS_DAILY_USD?.trim();
  const usd = set ? Number(set) : FREE_BUDGET_USD;
  // A typo must not lift the cap.
  return Math.round((Number.isFinite(usd) && usd >= 0 ? usd : FREE_BUDGET_USD) * 100);
}
