"use client";

/**
 * Why accounts aren't ranked, and what would rank them (icps.rankingGaps). Blanks an ICP checks are first looked up in
 * the free company data (convex/companyFill.ts), where this install has it; a CSV or the companies' websites are for the rest.
 */
import { useEffect, useEffectEvent, useRef, useState } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { buyersPhrase, oneOf } from "@/components/crm/add-records/phrases";
import { plural } from "@/lib/plural";
import { ConnectPlanLink } from "@/components/connect-plan";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useClickPlan } from "@/lib/use-click-plan";
import { getErrorMessage } from "@/lib/utils";

type Gaps = NonNullable<FunctionReturnType<typeof api.icps.rankingGaps>>;
const NAMES = { industry: "industry", country: "country", employees: "employee count" } as const;
/** Companies one call reads or saves (companyBasics.ts). On a Claude plan it reads one. */
const AT_ONCE = 4;
type Found = { id: string; name: string; fact: FunctionReturnType<typeof api.companyBasics.read>[number]["facts"][number] };
const btn = "inline-flex items-center gap-1.5 border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50";
const link = "underline underline-offset-2 hover:text-foreground";

export function RankingGaps({ tick, onFilled, onAdd }: {
  /** Read again when this changes: the list gained, lost or rescored accounts. */
  tick: string;
  /** Must change `tick`. */
  onFilled: () => void;
  onAdd: () => void;
}) {
  const viewer = useViewerSession();
  const { plan, name: planName, runsOn, pressOnly, click } = useClickPlan();
  const lookup = useQuery(api.companyFill.status);
  const [gaps, setGaps] = useState<Gaps | null>(null);
  // Accounts read once here. One whose site didn't say isn't offered again.
  const [tried, setTried] = useState<ReadonlySet<string>>(new Set());
  // What the websites say, waiting for the person to check it, and the values they unticked.
  const [found, setFound] = useState<readonly Found[]>([]);
  const [dropped, setDropped] = useState<ReadonlySet<Found>>(new Set());
  const [progress, setProgress] = useState("");
  const reading = useRef(false);
  const [result, setResult] = useState("");

  const refresh = useEffectEvent(() => {
    void viewer.run((client) => client.action(api.icps.rankingGaps, {}), (next) => { setGaps(next); }, () => undefined);
  });
  useEffect(() => { refresh(); }, [tick]);
  // A lookup that finishes while the page is open filled and ranked accounts it shows.
  const finishedAt = lookup?.finishedAt;
  const shown = useRef<number | null>(undefined);
  const filled = useEffectEvent(onFilled);
  useEffect(() => {
    if (finishedAt === undefined) return;
    if (shown.current !== undefined && shown.current !== finishedAt) filled();
    shown.current = finishedAt;
  }, [finishedAt]);

  if (!gaps || !gaps.total) return null;
  if (!gaps.hasIcp) {
    return <Box title="No ideal customer profile is on">
      <p>Canon ranks accounts by how well they match your ideal customer profile, and this workspace has none that is on. <Link href="/dashboard/icps" className={link}>Set one up</Link></p>
    </Box>;
  }
  const missing = (Object.keys(NAMES) as Array<keyof typeof NAMES>).filter((key) => gaps.missing[key]);
  if (gaps.ranked >= gaps.total) return null;
  const outside = gaps.outside.accounts;
  const title = gaps.ranked
    ? [
      `${gaps.ranked.toLocaleString()} of ${plural(gaps.total, "account", "accounts")} ranked`,
      gaps.incomplete ? `${gaps.incomplete.toLocaleString()} missing details` : "",
      outside ? `${gaps.outside.atLeast ? "at least " : ""}${outside.toLocaleString()} outside your profile` : "",
      gaps.buyers.length ? "some without a matching buyer" : "",
    ].filter(Boolean).join(" · ")
    : missing.length || gaps.buyers.length ? "None of these accounts can be ranked yet" : "None of these accounts match your ideal customer profile";
  const toRead = gaps.fillable.filter((id) => !tried.has(id));

  async function read() {
    if (reading.current) return; // A second press before the button is gone.
    reading.current = true;
    setResult("");
    const found: Found[] = [];
    let failed = 0, stopped = "";
    const atOnce = plan === "claude" ? 1 : AT_ONCE;
    for (let i = 0; i < toRead.length && !stopped && viewer.isActive(); i += atOnce) {
      setProgress(`Reading ${Math.min(i + atOnce, toRead.length)} of ${toRead.length}…`);
      await viewer.run((client) => client.action(api.companyBasics.read, { accountIds: toRead.slice(i, i + atOnce), ...click }), (rows) => {
        failed += rows.filter((r) => r.failed).length;
        found.push(...rows.flatMap((r) => r.facts.map((fact) => ({ id: r.id, name: r.name, fact }))));
        // A failed read may pass next time, so it stays on offer.
        setTried((seen) => new Set([...seen, ...rows.filter((r) => !r.failed).map((r) => r.id)]));
      }, (cause) => { stopped = getErrorMessage(cause); });
    }
    reading.current = false;
    setProgress("");
    setFound((before) => [...before, ...found]);
    setResult([stopped, failed ? `${plural(failed, "website", "websites")} couldn't be read; try again.` : "", found.length || failed || stopped ? "" : "Their websites don't say."].filter(Boolean).join(" "));
  }

  async function save() {
    const keep = found.filter((f) => !dropped.has(f));
    const accounts = [...Map.groupBy(keep, (f) => f.id)].map(([id, rows]) => ({ id, facts: rows.map((r) => r.fact) }));
    let saved = 0, kept = 0, stopped = "";
    const rejected: string[] = [];
    for (let i = 0; i < accounts.length && !stopped && viewer.isActive(); i += AT_ONCE) {
      setProgress(`Saving ${Math.min(i + AT_ONCE, accounts.length)} of ${accounts.length}…`);
      const batch = accounts.slice(i, i + AT_ONCE);
      await viewer.run((client) => client.action(api.companyBasics.save, { accounts: batch }), (done) => {
        saved += done.saved;
        kept += done.kept;
        rejected.push(...done.rejected.map((r) => `${[r.name || "A company", r.attribute && NAMES[r.attribute]].filter(Boolean).join(", ")}: ${r.reason.replace(/\.$/, "")}.`));
        offerAgain(done.rejected.map((r) => r.id));
        setFound((before) => before.filter((f) => !batch.some((b) => b.id === f.id)));
      }, (cause) => { stopped = getErrorMessage(cause); });
    }
    setProgress("");
    if (!stopped) setFound([]);
    setResult([`Saved ${plural(saved, "value", "values")}.`, kept ? `${kept} had been filled meanwhile and stayed as they were.` : "", rejected.length ? `Not saved: ${rejected.join(" ")}` : "", stopped].filter(Boolean).join(" "));
    onFilled();
  }

  /** What was read of these wasn't saved, so their websites are on offer again. */
  function offerAgain(ids: string[]) {
    setTried((seen) => new Set([...seen].filter((id) => !ids.includes(id))));
  }

  return (
    <Box title={title} folded={gaps.ranked > 0 && !progress && !result && !found.length}>
      <p>An account is ranked once everything your <Link href="/dashboard/icps" className={link}>ideal customer profile</Link> checks is known and matches.</p>
      {outside > 0 && <p><span className="font-medium text-foreground">{gaps.outside.atLeast ? "At least " : ""}{plural(outside, "account is", "accounts are")} outside it:</span> nothing is missing, but the industry, size or country isn&apos;t one it is for. If one of them is a good customer, <Link href="/dashboard/icps" className={link}>widen the profile</Link>; otherwise add accounts that fit it.</p>}
      {missing.length > 0 && (
        <div className="space-y-2">
          <p><span className="font-medium text-foreground">Missing:</span> {missing.map((key) => `${NAMES[key]} on ${plural(gaps.missing[key]!, "account", "accounts")}`).join(", ")}.</p>
          {lookup?.running ? <p role="status" className="flex items-center gap-1.5"><Loader2 className="size-3 shrink-0 motion-safe:animate-spin" /> Canon is looking these companies up in its free company data. The list updates by itself.</p> : <>
          {lookup?.down ? <p>Canon&apos;s free company data can&apos;t be reached right now. Canon tries again over the next two hours, and after that when someone opens Accounts.</p>
            : lookup?.finishedAt ? <p>Canon looked these companies up in its free company data and filled what it could. The rest needs you:</p> : null}
          <p>
            Add a spreadsheet with Website{missing.length > 1 ? "," : " and"} {oneOf(missing.map((key) => (key === "employees" ? "Employees" : key === "industry" ? "Industry" : "Country")), "").replace(" or ", " and ")} columns: a row with the website of an account you have updates that account.{missing.includes("country") && " Write the country out, as in United States."}
            {toRead.length > 0 && (plan === "key" ? ` Or have Canon read their websites on ${runsOn}, which you pay for. It reads only their own pages; ChatGPT can also search the web.`
              : plan ? ` Or have ${planName} read their websites on your plan.${plan === "claude" ? " Claude reads only their own pages; ChatGPT can also search the web." : ""}` : <> Or <ConnectPlanLink lead="connect" /> to read it from their websites.</>)}
            {tried.size > 0 && !toRead.length && " Their websites have been read, so add what is left from a spreadsheet or on the account's page."}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {toRead.length > 0 && !found.length && !progress && plan && (
              <button type="button" className={btn} onClick={() => void read()}>Read {plural(toRead.length, "website", "websites")}{pressOnly && ` with ${planName}`}</button>
            )}
            {progress && <span role="status" className="inline-flex items-center gap-1.5 text-xs"><Loader2 className="size-3 motion-safe:animate-spin" /> {progress}</span>}
            <button type="button" className={btn} onClick={onAdd}>Add a spreadsheet</button>
          </div>
          </>}
        </div>
      )}
      {found.length > 0 && !progress && (
        <div className="space-y-2" data-testid="website-facts">
          <p className="font-medium text-foreground">Check what their websites say. Nothing is saved yet.</p>
          <ul className="max-h-80 divide-y divide-border overflow-y-auto border border-border">
            {found.map((f) => (
              <li key={`${f.id}:${f.fact.attribute}`}>
                <label className="flex items-start gap-2 px-3 py-2">
                  <input type="checkbox" className="mt-1" checked={!dropped.has(f)} onChange={() => setDropped((d) => { const next = new Set(d); if (!next.delete(f)) next.add(f); return next; })} />
                  <span className="min-w-0 break-words">
                    <span className="font-medium text-foreground">{f.name}: {NAMES[f.fact.attribute]} <span className="capitalize">{typeof f.fact.value === "number" ? f.fact.value.toLocaleString() : f.fact.value}</span></span>
                    <br />“{f.fact.quote}” <a href={f.fact.sourceUrl} target="_blank" rel="noreferrer" className={link}>{new URL(f.fact.sourceUrl).hostname.replace(/^www\./, "")}</a>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={btn} disabled={found.every((f) => dropped.has(f))} onClick={() => void save()}>Save {plural(found.filter((f) => !dropped.has(f)).length, "value", "values")}</button>
            <button type="button" className={btn} onClick={() => { offerAgain(found.map((f) => f.id)); setFound([]); }}>Discard</button>
          </div>
        </div>
      )}
      {result && <p role="status" className="text-foreground">{result}</p>}
      {gaps.buyers.map((b) => (
        <p key={b.name}>
          <span className="font-medium text-foreground">{plural(b.accounts, "account matches", "accounts match")} {b.name}&apos;s market, but {b.accounts === 1 ? "has" : "have"} nobody who matches its buyer</span> ({buyersPhrase(b.persona)}){b.custom ? ", or no answer yet for its AI fields" : ""}.{" "}
          Under <Link href="/dashboard/contacts" className={link}>People</Link>, add a spreadsheet with name, title, email and company website, or add one person on the account&apos;s page.
        </p>
      ))}
    </Box>
  );
}

function Box({ title, folded = false, children }: { title: string; folded?: boolean; children: React.ReactNode }) {
  const body = <div className="mt-2 space-y-2 text-muted-foreground">{children}</div>;
  return (
    <section className="mb-4 border border-border bg-card px-4 py-3 text-sm" data-testid="ranking-gaps">
      {folded ? <details><summary className="cursor-pointer font-medium">{title}</summary>{body}</details> : <><h2 className="font-medium">{title}</h2>{body}</>}
    </section>
  );
}
