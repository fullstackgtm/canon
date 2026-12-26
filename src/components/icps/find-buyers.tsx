"use client";

/** From an ICP to the companies and people that fit it: the search on Accounts, or who can run it. */
import Link from "next/link";
import { Search } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { MAX_CHOSEN_ACCOUNTS, MAX_PLAN_COMPANIES } from "../../../convex/lib/addRecords";
import { canSearch, mayTurnOnSearch, onPlan, WHO_CAN_SEARCH } from "@/lib/fill-prefill";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { cn } from "@/lib/utils";

/**
 * Whether this workspace has data search at all, whether the viewer may run it and add what it finds, and whether they
 * may add a person themselves. None of them while it loads. Someone who can turn search on (with their ChatGPT plan, or an admin with a key)
 * counts as able to run it: every search opens on turning it on (turn-on-search.tsx) until that is done. `daily`: a data source is there for searches that run by themselves. `most`: companies one search covers.
 */
export function useBuyerSearch(): { on: boolean; mayRun: boolean; mayAdd: boolean; daily: boolean; most: number } {
  const context = useOptionalQuery(api.addRecords.context);
  return {
    on: Boolean(context && canSearch(context)), mayRun: Boolean(context?.canChoose && (canSearch(context) || mayTurnOnSearch(context))), mayAdd: Boolean(context?.canAddPerson),
    daily: Boolean(context?.configured), most: context && onPlan(context) ? MAX_PLAN_COMPANIES : MAX_CHOSEN_ACCOUNTS,
  };
}

/** Accounts, asking which companies to find buyers at. */
export const FIND_BUYERS_HREF = "/dashboard/accounts?find=buyers";

/** The search of one ICP, opened on Accounts. */
export const buyerSearchHref = (icpKey: string) => `/dashboard/accounts?fill=${encodeURIComponent(icpKey)}`;

export function FindBuyers({ icpKey, active, className }: { icpKey: string; active: boolean; className?: string }) {
  const { on, mayRun } = useBuyerSearch();
  if (!on && !mayRun) return null;
  if (!mayRun) return <p className={cn("text-xs text-muted-foreground", className)}>{WHO_CAN_SEARCH}</p>;
  if (!active) return <p className={cn("text-xs text-muted-foreground", className)}>Switch this ICP on to find companies and buyers that fit it.</p>;
  return (
    <div className={cn("flex flex-wrap items-center gap-3", className)}>
      <Link href={buyerSearchHref(icpKey)} className="view-action view-action-primary"><Search className="size-3.5" />Find companies and buyers</Link>
      <span className="text-xs text-muted-foreground">You choose who to add before anything is saved.</span>
    </div>
  );
}
