"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { useIntegrationAvailable, useShowKeys } from "@/components/integration-gate";
import { getErrorMessage } from "@/lib/utils";

const plainButton = "border border-border px-3 py-2 text-sm hover:bg-muted disabled:opacity-50";

export function MapMyMarket({ icpId }: { icpId?: string }) {
  const data = useQuery(api.tamInvestigations.read, {}), run = data?.run;
  // Reading a source's companies runs on the deployment's model key (tamInvestigationWorker.ts).
  const available = useIntegrationAvailable("openrouter"), showKeys = useShowKeys();
  const plan = useMutation(api.tamInvestigations.plan);
  const start = useMutation(api.tamInvestigations.start);
  const stop = useMutation(api.tamInvestigations.stop);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [cap, setCap] = useState(500);
  const storedCap = run?.capCredits;
  useEffect(() => { if (storedCap !== undefined) setCap(storedCap); }, [storedCap]);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(getErrorMessage(e)); } finally { setBusy(false); }
  };
  if (!data?.canMap) return null;

  const prepare = () => plan({ ...(icpId ? { icpId } : {}), ...(Number.isSafeInteger(cap) && cap > 0 ? { capCredits: cap } : {}) });
  const here = run?.icpId === icpId;
  const name = run?.icpName ? `"${run.icpName}"` : here ? "this ICP" : "another ICP";
  // Only plans made before empty ones ended by themselves wait with no sources. Planning again replaces them.
  const waiting = run?.status === "awaiting_start" && run.plan.sources.length > 0 ? run : null;
  const active = run && (waiting || ["planning", "running", "paused_at_cap"].includes(run.status));
  if (!available && !run) return null;
  const page = run && `/dashboard/icps/investigations/${run._id}`;
  const drop = run && <button onClick={() => void act(() => stop({ investigationId: run._id }))} disabled={busy} className={plainButton}>Drop this plan</button>;
  return <section aria-labelledby="map-market-title" className="mt-8 border-t border-border pt-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 id="map-market-title" className="font-display text-lg font-semibold">Map my market</h2>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">Find companies in public directories, specialist job titles and relevant registries. Review the companies and their evidence before adding them to your CRM.</p></div>
      {!active && <button onClick={() => void act(prepare)} disabled={busy || !icpId} className={plainButton}>{busy ? "Planning…" : "Map my market"}</button>}
    </div>
    {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
    {run?.status === "planning" && <div className="mt-3 flex flex-wrap items-center gap-3 text-sm"><p className="flex items-center gap-2"><Loader2 className="size-4 shrink-0 animate-spin" /> Choosing sources and estimating credits for {name}…</p>{drop}</div>}
    {waiting && (here ? <div className="mt-4 border border-border bg-card p-4">
      <p className="font-medium break-words">Plan for {name}: estimated {waiting.estimateCredits.toLocaleString()} credits</p>
      <p className="mt-1 text-sm text-muted-foreground">1 credit per kept company. Planning, duplicates and rejects are free. Free monthly credits are used first.</p>
      <ul className="my-3 list-inside list-disc text-sm">{waiting.plan.sources.map((s) => <li key={`${s.kind}:${s.ref}`}>{s.label} · about {s.estimatedCompanies} companies</li>)}</ul>
      <label className="flex items-center gap-2 text-sm">Credit cap <input aria-label="Credit cap" type="number" min={1} step={1} value={cap} onChange={(e) => setCap(Number(e.target.value))} className="w-24 border border-border bg-background px-2 py-1" /></label>
      <p className="mt-2 text-xs text-muted-foreground">Reserve up to {Math.min(waiting.estimateCredits, cap).toLocaleString()} credits. Unused credits return when the run ends.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button onClick={() => void act(async () => { await start({ investigationId: waiting._id, capCredits: cap }); window.location.assign(page!); })} disabled={busy || !Number.isSafeInteger(cap) || cap < 1} className="bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50">Start mapping</button>
        <button onClick={() => void act(async () => { await stop({ investigationId: waiting._id }); await prepare(); })} disabled={busy} className={plainButton}>Plan again</button>
        {drop}
      </div>
      <p className="mt-3 text-xs text-muted-foreground">If you changed the ICP, plan again to use the change.</p>
    </div> : <div className="mt-4 border border-border bg-card p-4 text-sm">
      <p className="font-medium break-words">A plan for {name} is waiting to start</p>
      <p className="mt-1 text-muted-foreground">Canon maps one ICP at a time. Start that plan from its own ICP, or drop it to map this one.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {run?.icpName && <Link href={`/dashboard/icps?sel=${encodeURIComponent(waiting.icpId)}`} scroll={false} className={plainButton}>Open its ICP</Link>}
        {drop}
      </div>
    </div>)}
    {run && !waiting && run.status !== "planning" && <div className="mt-3 max-w-2xl space-y-2 text-sm">
      {run.status === "awaiting_start" ? <><p>The last plan for {name} found nothing to look in. Map again to replace it.</p>{drop}</>
        : <p className="break-words">{active ? "Map" : "Last map"} for {name}: <Link className="underline" href={page!}>Open market investigation</Link> · {run.status.replaceAll("_", " ")} · {run.counts.kept} kept · {run.spentCredits} {run.spentCredits === 1 ? "credit" : "credits"}</p>}
      {run.reviewOpen && run.counts.kept > 0 && !active && <p><Link className="underline" href={`/dashboard/imports/${run.jobId}`}>Review {run.counts.kept} {run.counts.kept === 1 ? "company" : "companies"}</Link></p>}
      {!active && run.status !== "awaiting_start" && !run.counts.kept && <p className="text-muted-foreground">{run.events.at(-1)?.message}</p>}
      {active && !here && <p className="text-muted-foreground">Canon maps one ICP at a time. You can map this one when that map ends.</p>}
      {!active && !run.plan.sources.length && data.paidOff && showKeys && <p className="text-muted-foreground">The setting for paid lookups is TREG_PAID_CALLS=on, on the server.</p>}
    </div>}
  </section>;
}
