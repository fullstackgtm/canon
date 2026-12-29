"use client";

import { useEffect, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { TIER_PLAY, type PriorityTier, type SignalClass } from "../../../../../convex/lib/signalBacktest";
import { toast } from "@/lib/toast";
import Link from "next/link";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "../../../../../convex/_generated/api";
import { LoadingRows, ViewFrame } from "@/components/dashboard";
import { SelectField } from "@/components/ui/select";
import { cn, getErrorMessage } from "@/lib/utils";

const WINDOWS = [30, 60, 90, 180];

const pct = (r: number | null) => (r === null ? "–" : `${Math.round(r * 100)}%`);

export default function SignalsPage() {
  return (
    <ViewFrame title="Signals and priorities"
      description="Fit is the gate: an account outside every ICP is off the list. Signals then raise priority. The backtest shows which signals came before your wins more often than before your losses.">
      <p className="mb-6 text-sm"><Link href="/dashboard/icps" className="underline underline-offset-2 hover:text-foreground">Back to ICPs</Link></p>
      <Tiers />
      <Backtest />
    </ViewFrame>
  );
}

function Backtest() {
  const [windowDays, setWindowDays] = useState(90);
  const runBacktest = useAction(api.signalBacktest.run);
  // Keyed by window: a new pick shows loading until its own answer arrives.
  const [answer, setAnswer] = useState<{ windowDays: number; value: FunctionReturnType<typeof api.signalBacktest.run> }>();
  useEffect(() => {
    let live = true;
    runBacktest({ windowDays }).then((value) => { if (live) setAnswer({ windowDays, value }); },
      (e) => { if (live) { setAnswer({ windowDays, value: null }); void toast.error(getErrorMessage(e)); } });
    return () => { live = false; };
  }, [runBacktest, windowDays]);
  const result = answer?.windowDays === windowDays ? answer.value : undefined;
  const strong = useQuery(api.shell.strongSignals);
  const save = useMutation(api.signalBacktest.setStrong);
  const [picked, setPicked] = useState<SignalClass[] | null>(null);
  const chosen = picked ?? strong?.classes ?? [];
  const dirty = picked !== null && strong !== undefined && [...picked].sort().join() !== [...strong.classes].sort().join();
  const toggle = (c: SignalClass) => setPicked(chosen.includes(c) ? chosen.filter((x) => x !== c) : [...chosen, c]);
  return (
    <section aria-labelledby="backtest-heading" className="max-w-4xl">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="backtest-heading" className="font-display text-lg font-semibold">Signal backtest</h2>
          <p className="text-sm text-muted-foreground">
            Closed new-business deals, one per account, signals dated before each opportunity opened.
          </p>
        </div>
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          <span className="block">Window before the opportunity</span>
          <SelectField value={String(windowDays)} onValueChange={(v) => setWindowDays(Number(v))}
            options={WINDOWS.map((d) => ({ value: String(d), label: `${d} days` }))} className="w-32" />
        </label>
      </div>
      {result === undefined ? <LoadingRows /> : result === null ? null : <>
        <p className="mb-3 text-sm tabular-nums">
          Comparing {result.compared.won} won and {result.compared.lost} lost accounts.{" "}
          <span className="text-muted-foreground">
            Left out: {result.excluded.bothOutcomes} deals at accounts with both outcomes, {result.excluded.olderDealSameAccount} older deals at the same account,
            {" "}{result.excluded.notNewBusiness} expansion or renewal, {result.excluded.noDomain} without an account domain, {result.excluded.open} still open.
          </span>
        </p>
        {(result.truncated.deals || result.truncated.domains) && <p className="mb-3 text-sm text-amber-700 dark:text-amber-400">Only part of your history was read; the counts cover the first deals and accounts.</p>}
        {result.truncated.observations > 0 && <p className="mb-3 text-sm text-amber-700 dark:text-amber-400">{result.truncated.observations} accounts have more signal history than one read holds; their signals count as unknown.</p>}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-3 py-2 font-medium">Signal</th>
                <th className="px-3 py-2 font-medium">Before wins</th>
                <th className="px-3 py-2 font-medium">Before losses</th>
                <th className="px-3 py-2 font-medium">Difference</th>
                <th className="px-3 py-2 font-medium">Strong trigger</th>
              </tr>
            </thead>
            <tbody>
              {result.classes.map((c) => (
                <tr key={c.signalClass} className="border-b border-border/60">
                  <td className="px-3 py-2">{c.label}</td>
                  <td className="px-3 py-2 tabular-nums">{pct(c.wonRate)} <span className="text-muted-foreground">({c.won.present} of {c.won.known})</span></td>
                  <td className="px-3 py-2 tabular-nums">{pct(c.lostRate)} <span className="text-muted-foreground">({c.lost.present} of {c.lost.known})</span></td>
                  <td className={cn("px-3 py-2 tabular-nums", !c.enoughData && "text-muted-foreground")}>
                    {c.differencePts === null ? "–" : `${c.differencePts > 0 ? "+" : ""}${c.differencePts} pts`}
                    {!c.enoughData && <span className="ml-2 text-xs">too few known accounts</span>}
                  </td>
                  <td className="px-3 py-2">
                    <label className="inline-flex items-center gap-2">
                      <input type="checkbox" checked={chosen.includes(c.signalClass)} onChange={() => toggle(c.signalClass)} aria-label={`${c.label} is a strong trigger`} />
                      {result.suggestedStrong.includes(c.signalClass) && <span className="text-xs text-emerald-700 dark:text-emerald-400">suggested</span>}
                    </label>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <button type="button" className="view-action view-action-primary" disabled={!dirty}
            onClick={() => save({ classes: chosen }).then(() => { setPicked(null); void toast.success("Strong triggers saved"); }, (e) => void toast.error(getErrorMessage(e)))}>
            Save strong triggers
          </button>
          <span className="text-muted-foreground">
            {strong?.decided ? "Your saved choice sets the Priority column on Accounts." : "Nothing saved yet: Accounts uses hiring for sales as the strong trigger."}
            {" "}Suggested: enough known accounts and at least 10 points more often before wins.
          </span>
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          A signal counts as absent only when Canon was already watching that source for the account when the window opened; otherwise it is unknown and left out.
          This shows what separates wins from losses once an opportunity exists, not what creates one.
        </p>
      </>}
    </section>
  );
}

const TIERS: PriorityTier[] = ["full", "light", "nurture", "unranked", "off"];

function Tiers() {
  return (
    <section aria-labelledby="tiers-heading" className="mb-8 max-w-4xl">
      <h2 id="tiers-heading" className="font-display text-lg font-semibold">Priority tiers</h2>
      <p className="mb-3 text-sm text-muted-foreground">
        Each account on <Link href="/dashboard/accounts" className="underline underline-offset-2 hover:text-foreground">Accounts</Link> gets one, from its ICP fit and its recent signals.
      </p>
      <ul className="grid gap-2 text-sm sm:grid-cols-2">
        {TIERS.map((t) => (
          <li key={t} className="border border-border px-3 py-2">
            <div className="font-medium">{TIER_PLAY[t].label}</div>
            <div className="text-muted-foreground">{TIER_PLAY[t].play}</div>
          </li>
        ))}
      </ul>
    </section>
  );
}
