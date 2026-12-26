"use client";

/** The people to contact at accounts a person picked: what can be searched, for whom and at what cost, then the review. Downloaded when the button is pressed (buyers-at-accounts.tsx). */
import { useEffect, useState, type ReactNode } from "react";
import type { FunctionReturnType } from "convex/server";
import { Loader2 } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { MAX_CHOSEN_ACCOUNTS, MAX_PLAN_COMPANIES } from "../../../../convex/lib/addRecords";
import type { IcpSpec } from "../../../../modules/kernel/icpSpec";
import { TurnOnSearch } from "@/components/crm/turn-on-search";
import { RecordLink } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { plural } from "@/lib/plural";
import { onPlan, PLAN_LIMIT } from "@/lib/fill-prefill";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { getErrorMessage } from "@/lib/utils";
import { Row } from "./companies";
import { useReview } from "./market";
import { SearchSentence } from "./sentence";
import { choice, Foot, heading, pad, quiet } from "./shell";

type Checked = FunctionReturnType<typeof api.addRecords.chosenAccounts>;
type Account = Checked["accounts"][number];
/** Companies a line names before it counts the rest. */
const NAMED = 5;

const names = (accounts: readonly Account[], detail?: (a: Account) => string): ReactNode => (
  <>
    {accounts.slice(0, NAMED).map((a, i) => (
      <span key={a.id}>{i > 0 && ", "}<RecordLink object="account" id={a.id} recordName={a.name} className="underline underline-offset-2">{a.name}</RecordLink>{detail?.(a)}</span>
    ))}
    {accounts.length > NAMED && ` and ${accounts.length - NAMED} more`}
  </>
);

/** The search of the picked accounts, or what stands in its way. */
export function Buyers({ on, ids, spec, onDone }: { on: boolean; ids: readonly string[]; spec?: IcpSpec; onDone: () => void }) {
  if (!on) return <div className={pad}><TurnOnSearch /></div>;
  if (ids.length > MAX_CHOSEN_ACCOUNTS) return <div className={pad}><p role="alert" className="mt-2 text-sm">Pick at most {MAX_CHOSEN_ACCOUNTS} companies at a time. Start with the ones you most want to reach.</p></div>;
  return <SearchThem ids={ids} spec={spec} onDone={onDone} />;
}

function SearchThem({ ids, spec: asked, onDone }: { ids: readonly string[]; spec?: IcpSpec; onDone: () => void }) {
  const session = useViewerSession();
  const ctx = useOptionalQuery(api.addRecords.context);
  const { busy, run, open } = useReview(onDone);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [failed, setFailed] = useState("");
  const [changed, setChanged] = useState<IcpSpec | undefined>(asked);
  const [again, setAgain] = useState(true);
  // Buyers are looked for to win a company; more people at a customer are a choice of their own.
  const [atCustomers, setAtCustomers] = useState(false);
  const [error, setError] = useState("");
  const key = JSON.stringify(ids);
  useEffect(() => {
    let live = true;
    void session.run((client) => client.action(api.addRecords.chosenAccounts, { accountIds: JSON.parse(key) as string[] }),
      (result) => { if (live) setChecked(result); }, (cause) => { if (live) setFailed(getErrorMessage(cause)); });
    return () => { live = false; };
  }, [key, session]);

  if (failed) return <div className={pad}><p role="alert" className="mt-2 text-sm text-destructive">{failed}</p></div>;
  if (!checked || !ctx) return <div className={pad}><p role="status" className={`mt-2 flex items-center gap-2 ${quiet}`}><Loader2 className="size-3.5 animate-spin" />Checking {plural(ids.length, "company", "companies")}…</p></div>;

  const by = (skip: Account["skip"]) => checked.accounts.filter((a) => a.skip === skip);
  const customers = by(null).filter((a) => a.customer);
  const reachable = by(null).filter((a) => atCustomers || !a.customer);
  const staffed = reachable.filter((a) => a.people > 0);
  const chosen = again ? reachable : reachable.filter((a) => a.people === 0);
  const [noWebsite, blocked] = [by("no_website"), by("do_not_contact")];
  const spec = changed ?? ctx.start.spec;
  const icps = ctx.icps.filter((icp) => icp.active);
  const plan = onPlan(ctx), tooMany = plan && chosen.length > MAX_PLAN_COMPANIES;

  function go() {
    setError("");
    void run((client) => client.action(api.addRecords.startBuyers, { accountIds: chosen.map((a) => a.id), persona: spec.persona, exclude: spec.exclude }),
      ({ jobId, searched }) => open(jobId, `Finding the buyers at ${plural(searched, "company", "companies")}. Review them before anyone is added.`),
      (cause) => { setError(getErrorMessage(cause)); });
  }

  return (
    <>
      <div className={pad}>
        <div className="mt-2 divide-y divide-border border-b border-border">
          <Row label="Will be searched" value={chosen.length} />
          {customers.length > 0 && (
            <div>
              <Row label="Already customers" value={customers.length} note={names(customers)} />
              <label className="flex min-h-10 cursor-pointer items-center gap-2 pb-2 text-sm">
                <input type="checkbox" className="accent-primary" checked={atCustomers} onChange={(e) => setAtCustomers(e.target.checked)} />
                Look for people there too.
              </label>
            </div>
          )}
          {staffed.length > 0 && (
            <div>
              <Row label="Already have people" value={staffed.length} note={names(staffed, (a) => ` (${a.people})`)} />
              <label className="flex min-h-10 cursor-pointer items-center gap-2 pb-2 text-sm">
                <input type="checkbox" className="accent-primary" checked={again} onChange={(e) => setAgain(e.target.checked)} />
                Look for more there. Nobody you already have is added again.
              </label>
            </div>
          )}
          {noWebsite.length > 0 && <Row label="No website, so they can't be searched" value={noWebsite.length} note={<>{names(noWebsite)}. Open one to add its website.</>} />}
          {blocked.length > 0 && <Row label="On your do-not-contact list, so left out" value={blocked.length} note={names(blocked)} />}
          {checked.gone > 0 && <Row label="Archived or no longer there" value={checked.gone} />}
        </div>
        <h3 className={heading}>Who to find</h3>
        {icps.length > 1 && (
          <div className="mb-2 flex flex-wrap gap-2" role="group" aria-label="Start from the buyers of an ICP">
            {icps.map((icp) => <button key={icp.key} type="button" aria-pressed={JSON.stringify(spec) === JSON.stringify(icp.spec)} className={`${choice} aria-pressed:border-primary aria-pressed:text-primary`} onClick={() => setChanged(icp.spec)}>{icp.name}</button>)}
          </div>
        )}
        <SearchSentence spec={spec} onChange={setChanged} lead="buyers" />
      </div>
      <Foot label={chosen.length ? "Find buyers" : "Nothing to search"} busy={busy} error={error} disabled={!chosen.length || tooMany} onClick={go}
        note={tooMany ? `${PLAN_LIMIT} Pick fewer.` : plan ? "Runs on your ChatGPT plan: Canon reads their websites and searches the web. You review everyone before they're added." : "Free: no credits are used. You review everyone before they're added."} />
    </>
  );
}
