"use client";

/** Find more records that fit a market: the ICP as a sentence, the count it gives, and the source to search with. */
import { useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Loader2 } from "lucide-react";
import type { Id } from "../../../../convex/_generated/dataModel";
import { api } from "../../../../convex/_generated/api";
import { marketIsNarrow } from "../../../../convex/lib/addRecords";
import type { IcpSpec } from "../../../../modules/kernel/icpSpec";
import { excludeCount } from "@/components/crm/icp-fields";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useCurrentVisit } from "@/lib/use-current-visit";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { PLAN_LIMIT, PLAN_NOTE } from "@/lib/fill-prefill";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { count, plural } from "@/lib/plural";
import { SearchSentence } from "./sentence";
import { Foot, pad, quiet } from "./shell";
import { SourceChoice, startCap, testOf } from "./sources";
import { missing, useMarketPreview, useMarketSizes } from "./use-market";

/** Close the dialog and open the review of a search that was just started, unless the person has moved on. */
export function useReview(onStarted: () => void) {
  const { session, busy, run } = useViewerTask();
  const router = useRouter();
  const current = useCurrentVisit(session, usePathname(), useSearchParams().toString());
  return {
    session, busy, run,
    open(jobId: Id<"backgroundJobs">, message: string): undefined {
      if (!current()) return;
      void viewerToast(session).success(message);
      onStarted();
      router.push(`/dashboard/imports/${jobId}`);
    },
  };
}

export function MarketView({ plan, object, start, icpKey, onStarted }: { /** It runs on the person's ChatGPT plan. */ plan?: boolean; object: "account" | "contact"; start: IcpSpec; icpKey?: string; onStarted: () => void }) {
  const { busy, run, open } = useReview(onStarted);
  const [spec, setSpec] = useState(start);
  const [source, setSource] = useState("free");
  const [cap, setCap] = useState<number | null>(null);
  const [error, setError] = useState("");
  const catalog = useOptionalQuery(api.providerTests.catalog);
  const wallet = useOptionalQuery(api.credits.summary);
  const narrow = marketIsNarrow(spec.market);
  const people = useMarketPreview(spec, plan);
  const companies = useMarketSizes(object === "account" && narrow ? [spec.market] : []);
  const total = people.preview?.total ?? null;
  const fresh = narrow ? missing(companies.sizes[0]) : null;

  const paid = catalog?.paidEnabled && catalog.canRun ? catalog : null;
  const provider = paid?.providers.find((p) => p.id === source);
  const test = paid && provider ? testOf(paid, provider.id, spec) : undefined;
  const usable = test?.status === "done" && (test.acceptable ?? 0) > 0;
  const balance = wallet?.spendable ?? 0;
  const limit = provider ? cap ?? startCap(provider, test, balance) : 0;
  const left = paid ? paid.allowance.limitUsd - paid.allowance.usedUsd : 0;

  const change = (next: IcpSpec) => { setSpec(next); setError(""); };
  const fail = (cause: unknown): undefined => { setError(getErrorMessage(cause)); };
  const { market, persona, exclude } = spec;
  const unsupported = provider && excludeCount(exclude) > 0;

  function go() {
    setError("");
    if (unsupported) return;
    if (!provider) {
      void run((client) => client.action(api.addRecords.startMarket, { market, persona, exclude, icpKey }),
        ({ jobId }) => open(jobId, plan ? "Searching the web. What it finds shows here as it comes in." : "Searching. Review what it finds before anything is added."), fail);
    } else if (usable) {
      void run((client) => client.action(api.paidRuns.start, { provider: provider.id, market, persona, capCredits: limit, confirmedCreditsPerRecord: provider.creditsPerRecord, icpKey }),
        ({ jobId }) => open(jobId, `${provider.label} is searching. Review what it finds before anything is added.`), fail);
    } else tryIt(provider.id);
  }
  /** What the test found, or why it failed, shows under the source as the catalog updates. */
  function tryIt(id: string) {
    setError("");
    void run((client) => client.action(api.providerTests.run, { provider: id, market, persona }), undefined, fail);
  }

  const running = paid?.tests.some((t) => t.status === "running") ?? false;
  const counted = people.current ? total : null;
  const foot = !narrow ? { label: object === "account" ? "Find companies" : "Find people", note: "Pick an industry, company size or location first.", disabled: true }
    : unsupported ? { label: "Find people", note: "Paid sources can’t apply exclusions. Choose the free source or remove the exclusions.", disabled: true }
    : provider && usable ? { label: `Find people with ${provider.label}`, note: `Uses up to ${plural(limit, "credit", "credits")}. You review them before they're added.`, disabled: limit < provider.minRunCapCredits || limit > balance }
    : provider ? { label: `Try 25 people from ${provider.label}`, note: provider.testCapUsd > left ? "This month's free tests are used up. They reset on the 1st." : "The test is on us and adds nothing to your CRM.", disabled: running || provider.testCapUsd > left }
    : plan ? { label: "Find companies and buyers", note: PLAN_NOTE, disabled: false }
    : {
      label: object === "account" ? "Find companies and buyers" : counted ? `Find ${plural(counted, "person", "people")}` : "Find people",
      note: "Free. You review them before they're added.", disabled: counted === 0,
    };

  /** The number the page is about comes first: companies to add, or people to add. */
  const lead = object === "account" && fresh !== null
    ? { value: `${count(fresh)} ${fresh === 1 ? "company" : "companies"}`, note: "you don't have yet", stale: companies.loading }
    : total !== null ? { value: object === "account" ? plural(total, "buyer", "buyers") : plural(total, "person", "people"), note: "match this search", stale: !people.current } : null;

  return (
    <>
      <div className={pad}>
        <SearchSentence spec={spec} onChange={change} lead={object === "account" ? "companies" : "people"} />
        {plan && <p className={`mt-5 ${quiet}`}>{PLAN_LIMIT} It searches the web, reads their websites and takes a few minutes. {persona.countries?.length ? "It can't check where a person is based. " : ""}What no page says is shown as not known.</p>}
        {narrow && !plan && (
          <div className="mt-5">
            <div role="status" aria-live="polite">
              {lead && <p className={cn("font-display text-2xl leading-tight font-semibold tabular-nums transition-opacity", lead.stale && "opacity-50")}>{lead.value} <span className="font-sans text-sm font-normal text-muted-foreground">{lead.note}</span></p>}
              {object === "account" && fresh !== null && total !== null && <p className={cn(quiet, !people.current && "opacity-50")}>{plural(total, "buyer", "buyers")} match in this market</p>}
              {people.counting && !lead && <p className={`flex items-center gap-2 ${quiet}`}><Loader2 className="size-3.5 animate-spin" />Counting…</p>}
              {people.failed && (
                <p className={quiet}>{total === null ? "The count didn't load." : "The count didn't update."} <button type="button" onClick={people.retry} className="font-medium text-primary underline-offset-2 hover:underline">Try again</button></p>
              )}
              {people.current && total === null && <p className={quiet}>The free source gave no count for this search.</p>}
              {people.current && total === 0 && <p className={quiet}>No one matches. Widen a part of the sentence.</p>}
            </div>
            {people.preview && people.preview.sample.length > 0 && (
              <ul className={cn("mt-3 divide-y divide-border border-y border-border transition-opacity", !people.current && "opacity-50")} aria-label="Some of them">
                {people.preview.sample.map((s, i) => (
                  <li key={i} className="py-2.5"><span className="block text-base sm:text-sm">{s.name}</span><span className={`block ${quiet}`}>{s.title ? `${s.title}, ` : ""}{s.company}</span></li>
                ))}
              </ul>
            )}
          </div>
        )}
        {narrow && paid && (
          <SourceChoice catalog={paid} source={source} onSource={(id) => { setSource(id); setCap(null); setError(""); }} spec={spec}
            free={counted !== null ? plural(counted, "person", "people") : "Costs nothing"} cap={limit} onCap={setCap} balance={balance}
            onTest={provider && !unsupported && !busy && !running && provider.testCapUsd <= left ? () => tryIt(provider.id) : undefined} />
        )}
      </div>
      <Foot {...foot} error={error} busy={busy} onClick={go} />
    </>
  );
}
