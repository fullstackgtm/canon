"use client";

import { useState } from "react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { ChevronRight } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { useViewerSession } from "@/components/shell/viewer-session";
import { cn, getErrorMessage } from "@/lib/utils";

type Trial = FunctionReturnType<typeof api.moduleTrials.run>;
type Tried = Trial["calls"][number];

const fold = "flex cursor-pointer list-none items-start gap-1 py-1 [&::-webkit-details-marker]:hidden";
const arrow = "mt-0.5 h-3 w-3 shrink-0 transition-transform";

/** "3 of 20 statements differ". */
const differs = (c: Tried) => (c.noun === null ? "gives another result" : `${c.differ} of ${c.tried} ${c.noun} differ`);

/** What a new version changes on the workspace's own records (convex/moduleTrials.ts): run by a person on the install screen, nothing saved. */
export function TryOnYourData(props: Omit<FunctionArgs<typeof api.moduleTrials.run>, "timeZone">) {
  const session = useViewerSession();
  const [trial, setTrial] = useState<Trial | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function onTry() {
    if (!session.isActive() || busy) return;
    setBusy(true); setError(null);
    try {
      await session.run((client) => client.action(api.moduleTrials.run, { ...props, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
        (next) => { setTrial(next); }, (e) => { setError(getErrorMessage(e)); });
    } finally { setBusy(false); }
  }
  return (
    <section className="space-y-2 border border-border p-3">
      <h4 className="text-xs font-medium text-muted-foreground">Try it before you decide</h4>
      <p className="text-xs text-muted-foreground">Runs the installed version and this one on the same records you can see, and shows where their results differ. Nothing is saved or sent.</p>
      <button type="button" className="inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50" disabled={busy} onClick={() => void onTry()}>
        {busy ? "Trying…" : trial ? "Try again" : "Try on your data"}
      </button>
      {busy && <p className="text-xs text-muted-foreground" role="status">This can take a minute.</p>}
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
      {trial && !busy && <Result trial={trial} />}
    </section>
  );
}

function Result({ trial }: { trial: Trial }) {
  const tried = trial.calls.reduce((n, c) => n + c.tried, 0), differ = trial.calls.reduce((n, c) => n + c.differ, 0);
  const same = trial.calls.filter((c) => c.tried > 0 && c.differ === 0);
  const missed = new Map<string, string[]>();
  for (const s of trial.skipped) missed.set(s.why, [...(missed.get(s.why) ?? []), s.label]);
  for (const c of trial.calls) for (const u of c.untried) missed.set(u.why, [...(missed.get(u.why) ?? []), u.count > 1 ? `${c.label} (${u.count} times)` : c.label]);
  return (
    <div className="space-y-2">
      <p className="font-medium" role="status">
        {!tried ? "None of it could be tried on your data." : differ ? `${differ} of ${tried} results differ.` : `No difference on the ${tried} ${tried === 1 ? "example" : "examples"} tried.`}
      </p>
      {trial.calls.filter((c) => c.differ > 0).map((c, i) => (
        <details key={i} className="group/call border-t border-border text-sm" open>
          <summary className={fold}><ChevronRight className={cn(arrow, "group-open/call:rotate-90")} /><span><span className="font-medium">{c.label}</span>: {differs(c)}</span></summary>
          <ul className="space-y-1 pb-2 pl-4">
            {c.examples.map((x, i) => <li key={i}><Example name={x.name ?? (c.noun === null ? "What changes" : `Example ${i + 1}`)} x={x} from={trial.from} to={trial.to} /></li>)}
          </ul>
        </details>
      ))}
      {same.length > 0 && (
        <details className="group/same border-t border-border text-xs">
          <summary className={fold}><ChevronRight className={cn(arrow, "group-open/same:rotate-90")} />No difference on what was tried: {same.length}</summary>
          <ul className="space-y-0.5 pb-2 pl-4 text-muted-foreground">{same.map((c, i) => <li key={i}>{c.label}{c.noun === null ? "" : `: ${c.tried} ${c.noun}`}</li>)}</ul>
        </details>
      )}
      {missed.size > 0 && (
        <details className="group/missed border-t border-border text-xs">
          <summary className={fold}><ChevronRight className={cn(arrow, "group-open/missed:rotate-90")} />Not tried: {[...missed.values()].reduce((n, l) => n + l.length, 0)}</summary>
          <ul className="space-y-1.5 pb-2 pl-4">{[...missed].map(([why, labels]) => <li key={why}>{why} <span className="text-muted-foreground">{labels.join(", ")}</span></li>)}</ul>
        </details>
      )}
      <p className="text-xs text-muted-foreground">
        {trial.stopped === "time" ? "It stopped after a minute, so some examples weren't reached. " : trial.stopped === "limit" ? "It stopped at 200 examples. " : ""}
        It tries at most 20 examples of each, so other records can still differ. Both sides are worked out now: a figure stored earlier may differ from both. Its pages, forms and approvals aren&apos;t tried, and it can&apos;t say whether Canon would accept every write.
      </p>
    </div>
  );
}

function Example({ name, x, from, to }: { name: string; x: Tried["examples"][number]; from: string; to: string }) {
  return (
    <details className="group/example text-xs">
      <summary className={fold}><ChevronRight className={cn(arrow, "group-open/example:rotate-90")} /><span className="min-w-0 break-words">{name}</span></summary>
      <dl className="space-y-2 pb-2 pl-4">
        {x.changes.map((c, i) => (
          <div key={i} className="min-w-0">
            <dt className="break-words text-muted-foreground">{[c.what, c.name !== name && c.name, c.field].filter(Boolean).join(" · ")}</dt>
            <dd className="grid grid-cols-2 gap-2">
              <span className="min-w-0 break-words"><span className="block text-muted-foreground">Installed v{from}</span>{c.before}</span>
              <span className="min-w-0 break-words font-medium"><span className="block font-normal text-muted-foreground">New v{to}</span>{c.after}</span>
            </dd>
          </div>
        ))}
        {x.more > 0 && <p className="text-muted-foreground">And {x.more} more.</p>}
      </dl>
    </details>
  );
}
