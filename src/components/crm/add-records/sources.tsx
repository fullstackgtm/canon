"use client";

/** Which source runs the search: the free one, or a paid one tried on 25 people first. */
import { useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { Check, Loader2, X } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { IcpSpec } from "../../../../modules/kernel/icpSpec";
import { count, plural } from "./phrases";
import { quiet, textLink } from "./shell";

export type Catalog = NonNullable<FunctionReturnType<typeof api.providerTests.catalog>>;
export type Provider = Catalog["providers"][number];
export type ProviderTest = Catalog["tests"][number];

export const credits = (n: number) => plural(Math.floor(n), "credit", "credits");
const usd = (n: number) => (n >= 0.1 ? `$${n.toFixed(2)}` : n >= 0.001 ? `$${n.toFixed(4)}` : `$${n.toFixed(5)}`);

const searched = (s: Pick<IcpSpec, "market" | "persona">) => JSON.stringify([
  s.market.industries, s.market.employeeBands, s.market.countries, s.persona.levels, s.persona.departments, s.persona.titles, s.persona.countries ?? [],
].map((list) => [...list].sort()));

/** The provider's newest test of exactly this search: another search's result says nothing about it. */
export function testOf(catalog: Catalog, provider: string, spec: IcpSpec): ProviderTest | undefined {
  // A backend from before this page sends tests without the search they ran.
  return catalog.tests.find((t) => t.provider === provider && t.market && t.persona && searched(t) === searched(spec));
}

/** The cap a run starts with: what the whole search would cost, as far as the balance goes. */
export const startCap = (provider: Provider, test: ProviderTest | undefined, balance: number) =>
  Math.max(provider.minRunCapCredits, Math.floor(Math.min(balance, (test && fullCost(provider, test)) ?? balance)));

/** What running the whole search would cost: only people who meet the bar are kept and charged. */
function fullCost(provider: Provider, test: ProviderTest): number | null {
  const share = test.returned ? (test.acceptable ?? 0) / test.returned : 0;
  return test.available !== undefined ? Math.ceil(test.available * share * provider.creditsPerRecord) : null;
}

function TestResult({ test }: { test: ProviderTest }) {
  const [open, setOpen] = useState(false);
  if (test.status === "running") return <p className={`flex items-center gap-2 ${quiet}`}><Loader2 className="size-3.5 animate-spin" />Trying 25 people…</p>;
  if (test.status === "failed") return <p className="text-sm text-destructive">{test.error ?? "The test failed."}</p>;
  const good = test.acceptable ?? 0;
  const cost = test.costUsd ?? 0;
  return (
    <div className="grid gap-1 text-sm">
      <p>
        <span className="font-medium">{good} of {test.returned ?? 0} usable</span>
        <span className="text-muted-foreground"> · {test.onTarget ?? 0} on target{test.known !== undefined && ` · ${test.known} at companies you have`} · cost {usd(cost)}{good > 0 ? ` (${usd(cost / good)} each)` : ""}</span>
      </p>
      {test.sample.length > 0 && <button type="button" onClick={() => setOpen(!open)} className={`${textLink} w-fit`}>{open ? "Hide them" : `See ${test.sample.length} of them`}</button>}
      {open && (
        <ul className="grid gap-1.5">
          {test.sample.map((s, i) => (
            <li key={i} className="flex min-w-0 items-start gap-2">
              {s.acceptable ? <Check aria-label="Usable" className="mt-1 size-3.5 shrink-0 text-primary" /> : <X aria-label="Not usable" className="mt-1 size-3.5 shrink-0 text-destructive" />}
              <span className="min-w-0">
                {s.linkedinUrl ? <a href={s.linkedinUrl} target="_blank" rel="noreferrer" className="hover:underline">{s.name}</a> : s.name}
                <span className="text-muted-foreground">{s.title ? ` · ${s.title}` : ""}{s.company ? ` · ${s.company}` : ""}{s.domain ? ` (${s.domain})` : ""}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function SourceChoice({ catalog, source, onSource, free, spec, cap, onCap, balance, onTest }: {
  catalog: Catalog; source: string; onSource: (id: string) => void; free: string; spec: IcpSpec;
  cap: number; onCap: (cap: number) => void; balance: number;
  /** Test the chosen source again, when the month's free tests allow one. */
  onTest?: () => void;
}) {
  const row = (id: string, name: string, note: string) => (
    <label className="flex cursor-pointer items-start gap-3 py-3">
      <input type="radio" name="add-source" value={id} checked={source === id} onChange={() => onSource(id)} className="mt-0.5 size-5 shrink-0 accent-primary" />
      <span className="min-w-0"><span className="block text-base sm:text-sm">{name}</span><span className={`block ${quiet}`}>{note}</span></span>
    </label>
  );
  const exclusions = spec.exclude.industries.length + spec.exclude.countries.length + spec.exclude.titles.length > 0;
  return (
    <fieldset>
      <legend className="mt-6 mb-1 text-sm font-medium">Search with</legend>
      <div className="divide-y divide-border border-y border-border">
        {row("free", "Free source", free)}
        {catalog.providers.map((p) => {
          const test = testOf(catalog, p.id, spec);
          const all = test?.status === "done" ? fullCost(p, test) : null;
          return (
            <div key={p.id}>
              {row(p.id, p.label, `${credits(p.creditsPerRecord)} for each person kept. ${p.note}`)}
              {source === p.id && (
                <div className="grid gap-3 pb-4 pl-8">
                  {exclusions && <p className={quiet}>Your exclusions don&apos;t apply to paid sources.</p>}
                  {test && <TestResult test={test} />}
                  {test?.status === "done" && (test.acceptable ?? 0) > 0 && (
                    <>
                      <p className={quiet}>
                        {all !== null
                          ? `About ${count(test.available!)} people match, so all of them would cost about ${credits(all)}.`
                          : "This source doesn't say how many people match. It searches until it reaches your limit."}
                      </p>
                      <label className="flex flex-wrap items-center gap-2 text-sm">
                        Spend up to
                        <input type="number" inputMode="numeric" min={p.minRunCapCredits} max={Math.floor(balance)} value={cap || ""} onChange={(e) => onCap(Number(e.target.value))}
                          className="w-28 border border-border bg-card px-2 py-1.5 outline-none focus:border-primary" />
                        <span className="text-muted-foreground">of your {credits(balance)}</span>
                      </label>
                      {onTest && <button type="button" onClick={onTest} className={`${textLink} w-fit`}>Test it again</button>}
                      {balance < p.minRunCapCredits && <p className={quiet}>A search needs at least {credits(p.minRunCapCredits)}. Buy credits in Settings, under Billing &amp; usage.</p>}
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}
