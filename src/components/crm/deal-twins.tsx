"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { Copy, GitMerge, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { TwinCard } from "../../../convex/dealTwins";
import { EmptyState, LoadingRows } from "@/components/dashboard";
import { RecordLink } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { dayOf } from "@/lib/day-words";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { ViewerClient } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";
import { formatCurrency, getErrorMessage } from "@/lib/utils";
import { useDealNames } from "./deal-review";

const CRM = { hubspot: "HubSpot", salesforce: "Salesforce" } as const;
const SAME = { id: "Same ID in the CRM", name: "Same name", company: "Same company", amount: "Same amount", closeDate: "Same close date" } as const;
/** Pairs one call takes (convex/dealTwins.ts, JOIN_MAX). */
const AT_ONCE = 20;
const btn = "inline-flex items-center gap-1 border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50";

/** The workspace's word for deals, one or many, inside a sentence. */
function useDealWord() {
  const names = useDealNames();
  return (count: number) => (count === 1 ? names.label : names.pluralLabel).toLowerCase();
}

/** While deals a CRM brought may be here twice: that totals can count them twice, and the way to settle them. */
export function DealTwinsNotice({ className }: { className?: string }) {
  const waiting = useOptionalQuery(api.dealTwins.waiting, {});
  const word = useDealWord();
  if (!waiting?.length) return null;
  return (
    <section aria-label={`${word(2)} that may be here twice`} className={className}>
      <ul className="divide-y divide-warning/40 border border-warning/40 bg-warning/10">
        {waiting.map(({ provider, count, canAct }) => (
          <li key={provider} className="flex flex-wrap items-center justify-between gap-3 px-3 py-3 text-sm">
            <div className="min-w-0 flex-1 basis-60">
              <p className="font-medium">{count === null ? `Some ${word(2)} may be here twice` : `${count.toLocaleString()} ${word(count)} may be here twice`}</p>
              <p className="text-muted-foreground">
                {count === null ? `Some of those from ${CRM[provider]} look like ones that were already here.` : `${CRM[provider]} has ${count === 1 ? "one that looks" : "ones that look"} like ${count === 1 ? "one" : "those"} you already had.`}{" "}
                Until {count === 1 ? "it is" : "they are"} settled, totals can count {count === 1 ? "it" : "them"} twice.{canAct ? "" : " An admin or manager can settle them."}
              </p>
            </div>
            {canAct && <Link className="view-action view-action-primary shrink-0" href="/dashboard/duplicates?object=deal">Settle {count === 1 ? "it" : "them"}</Link>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Deal({ deal, from }: { deal: TwinCard; from: string }) {
  const facts = [deal.company, deal.amount === null || !deal.currency ? null : formatCurrency(deal.amount, deal.currency), deal.stage, deal.closeDate && `Closes ${dayOf(deal.closeDate)}`];
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{from}</p>
      <p className="break-words text-sm font-medium"><RecordLink object="deal" id={deal.id} className="hover:underline">{deal.name}</RecordLink></p>
      <p className="break-words text-xs text-muted-foreground">{facts.filter(Boolean).join(" · ") || "—"}</p>
    </div>
  );
}

/** The workspace's deals next to the CRM's that look like them: the clear pairs joined at once, the rest one at a time (docs/crm-later.md). */
export function DealTwins() {
  const session = useViewerSession();
  const word = useDealWord();
  const [view, setView] = useState<FunctionReturnType<typeof api.dealTwins.list> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refused, setRefused] = useState<Record<string, string>>({});
  const latest = useRef(0);
  const running = useRef(false);
  const load = useCallback(async () => {
    const request = ++latest.current;
    await session.run((client) => client.action(api.dealTwins.list, {}), (next) => {
      if (request !== latest.current) return;
      setView(next);
      setError(null);
    }, (cause) => { if (request === latest.current) setError(getErrorMessage(cause)); });
  }, [session]);
  useEffect(() => {
    void load();
    const counter = latest;
    return () => { counter.current++; };
  }, [load]);

  /** Do some work, say how it went and read the list again, also after a failure half way. */
  async function run<T>(what: string, work: (client: ViewerClient) => Promise<T>, done: (value: T) => undefined) {
    // The message's Undo stays there to press again while the first press works.
    if (running.current) return;
    running.current = true;
    setBusy(what);
    try {
      await session.run(work, done, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
      await load();
    } finally {
      running.current = false;
      setBusy(null);
    }
  }

  const undoAll = (mergeIds: readonly string[]) => void run("undo", async (client) => {
    const failed: unknown[] = [];
    for (const mergeId of mergeIds) await client.action(api.recordMerges.undo, { mergeId }).catch((cause) => { failed.push(cause); });
    return failed;
  }, (failed) => {
    const undone = mergeIds.length - failed.length;
    if (undone) void viewerToast(session).success(mergeIds.length === 1 ? `Two ${word(2)} again` : `${undone} joins undone${failed.length ? `, ${failed.length} not` : ""}`);
    if (failed.length) void viewerToast(session).error(getErrorMessage(failed[0]));
  });

  const joinPairs = (what: string, pairs: ReadonlyArray<{ own: string; twin: string }>, onlyClear: boolean) => void run(what, async (client) => {
    const joined: string[] = [];
    const failed: Record<string, string> = {};
    let stopped: unknown;
    for (let i = 0; i < pairs.length && !stopped; i += AT_ONCE) {
      // Those before a call that broke are joined, and can still be undone from the message.
      await client.action(api.dealTwins.join, { pairs: pairs.slice(i, i + AT_ONCE), onlyClear }).then((out) => {
        joined.push(...out.joined.map((j) => j.mergeId));
        for (const f of out.failed) failed[f.own] = f.reason;
      }, (cause) => { if (!joined.length) throw cause; stopped = cause; });
    }
    return { joined, failed, stopped };
  }, ({ joined, failed, stopped }) => {
    setRefused(failed);
    const left = Object.keys(failed).length;
    if (joined.length) {
      void viewerToast(session).success(`${joined.length.toLocaleString()} ${word(joined.length)} joined${left ? `, ${left} left to settle one at a time` : ""}`, { action: { label: "Undo", onClick: () => undoAll(joined) }, duration: 12_000 });
    } else if (left) void viewerToast(session).error(Object.values(failed)[0]);
    if (stopped) void viewerToast(session).error(getErrorMessage(stopped));
  });

  if (error) return <p className="text-sm text-destructive">{error}</p>;
  if (!view) return <LoadingRows />;
  if (!view.pairs.length) {
    return <EmptyState icon={Copy} title={`No ${word(2)} here twice`} description={`When a connected HubSpot or Salesforce brings ${word(2)} that look like ones you already had, they are listed here.`} />;
  }
  const { canAct } = view;
  const clear = view.pairs.flatMap((p) => p.twins.flatMap((t) => (t.clear ? [{ own: p.own.id, twin: t.id }] : [])));
  return (
    <div className="space-y-4" aria-busy={busy !== null}>
      <div className="flex flex-wrap items-center justify-between gap-3 border border-border p-4">
        <div className="min-w-0 flex-1 basis-72 text-sm">
          <p className="font-medium" aria-live="polite">{view.count.toLocaleString()}{view.exact ? "" : "+"} {word(view.count)} to settle{clear.length > 0 && view.count > clear.length ? `, ${clear.length.toLocaleString()} of them clear` : ""}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            A joined {word(1)} follows your CRM from then on. The notes, calls, tasks, people and next step added in Canon stay, and so does any value changed here since it was added. You can undo it.
          </p>
        </div>
        {canAct && clear.length > 0 && (
          <button type="button" className="view-action view-action-primary shrink-0" disabled={busy !== null} onClick={() => joinPairs("all", clear, true)}>
            <GitMerge className="size-3.5" /> {busy === "all" ? "Joining…" : clear.length === 1 ? "Join the clear match" : `Join all ${clear.length.toLocaleString()} clear matches`}
          </button>
        )}
      </div>
      <ul className="space-y-3">
        {view.pairs.map((p) => (
          <li key={p.own.id} className="space-y-3 border border-border p-4" aria-label={p.own.name}>
            <Deal deal={p.own} from="You had" />
            {p.own.typed && <p className="text-xs text-muted-foreground">Typed in by hand. Joining takes the CRM&rsquo;s values over what was typed when it was added; anything changed later stays.</p>}
            {p.twins.map((t) => (
              <div key={t.id} className="flex flex-wrap items-end justify-between gap-3 border-t border-border pt-3">
                <div className="min-w-0 flex-1 basis-60 space-y-1">
                  <Deal deal={t} from={`${CRM[t.crm!]} has`} />
                  <p className="text-xs">{t.clear && <span className="font-medium">Clear match: </span>}{t.reasons.map((r) => SAME[r]).join(" · ")}</p>
                  {t.company !== null && t.company === p.own.company && !t.reasons.includes("company") && (
                    <p className="text-xs text-muted-foreground">There are two records of {t.company}. <Link className="underline" href="/dashboard/duplicates?object=account">Merge those too</Link></p>
                  )}
                </div>
                {canAct && <div className="flex flex-wrap gap-2">
                  <button type="button" className={btn} disabled={busy !== null} aria-label={`Join ${p.own.name} with ${CRM[t.crm!]}'s ${t.name}`} onClick={() => joinPairs(t.id, [{ own: p.own.id, twin: t.id }], false)}><GitMerge className="h-3 w-3" /> {busy === t.id ? "Joining…" : "Same, join them"}</button>
                  <button type="button" className={btn} disabled={busy !== null} aria-label={`${p.own.name} and ${CRM[t.crm!]}'s ${t.name} are different`} onClick={() => void run(`no:${t.id}`, (client) => client.action(api.dealTwins.dismiss, { pairs: [{ own: p.own.id, twin: t.id }] }),
                    () => { void viewerToast(session).success("Kept as two. Canon won't ask about them again."); })}><X className="h-3 w-3" /> Different</button>
                </div>}
              </div>
            ))}
            {refused[p.own.id] && <p className="text-xs text-destructive" role="alert">{refused[p.own.id]}</p>}
          </li>
        ))}
      </ul>
      {!canAct && <p className="text-xs text-muted-foreground">Only admins and managers who can edit and delete every deal field can settle these.</p>}
    </div>
  );
}
