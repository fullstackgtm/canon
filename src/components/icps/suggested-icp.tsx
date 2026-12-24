"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery } from "convex/react";
import { ChatgptConnect } from "@/app/dashboard/integrations/chatgpt-card";
import { Loader2, Sparkles } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { INDUSTRIES } from "../../../modules/kernel/industries";
import { bandsLabel } from "../../../modules/kernel/icpSentence";
import type { IcpSpec } from "../../../modules/kernel/icpSpec";
import { toast } from "@/lib/toast";
import { STALE_RUNNING_MS } from "../../../convex/lib/icpSuggestionLimits";
import { cn, getErrorMessage } from "@/lib/utils";

const btn = "inline-flex items-center gap-1 border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const primary = cn(btn, "border-primary bg-primary text-primary-foreground hover:bg-primary/85");
const industryLabel = (key: string) => INDUSTRIES.find((i) => i.key === key)?.label ?? key;

/** The parts of a spec worth reading at a glance: who the companies are, and who buys there. */
export function specLines(spec: IcpSpec): Array<[string, string]> {
  const join = (values: string[]) => values.join(", ");
  const lines: Array<[string, string]> = [];
  if (spec.market.industries.length) lines.push(["Industries", join(spec.market.industries.map(industryLabel))]);
  if (spec.market.employeeBands.length) lines.push(["Company size", `${bandsLabel(spec.market.employeeBands)} employees`]);
  if (spec.market.countries.length) lines.push(["Where", join(spec.market.countries)]);
  const buyers = [...spec.persona.levels, ...spec.persona.departments];
  if (buyers.length) lines.push(["Buyers", join(buyers)]);
  if (spec.persona.titles.length) lines.push(["Titles", join(spec.persona.titles)]);
  return lines;
}

/**
 * "We think your ICP is…": shown where a workspace with no ICP would otherwise see an empty page. It starts a
 * suggestion from the workspace's domain on its own (once per domain), and saves it only when accepted.
 */
export function SuggestedIcp({ onAccepted, className }: { onAccepted?: (icpId: Id<"icps">) => void; className?: string }) {
  const state = useQuery(api.icpSuggestions.current);
  const list = useQuery(api.icps.list);
  const request = useMutation(api.icpSuggestions.request);
  const accept = useMutation(api.icpSuggestions.accept);
  const dismiss = useMutation(api.icpSuggestions.dismiss);
  const importResearch = useMutation(api.icps.importFromResearch);
  const [busy, setBusy] = useState(false);
  const [requestError, setRequestError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const asked = useRef("");
  // ChatGPT had to be connected first, so a failure from before then is asked again.
  const [waited, setWaited] = useState(false);
  // A lost derivation never updates its row, so re-check its age on a timer rather than wait for the query.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const research = list?.research && !list.research.heuristic ? list.research : null;
  const suggestion = state?.suggestion ?? null;
  const domain = state?.domain?.domain ?? null;
  const stale = suggestion?.status === "running" && now - suggestion.updatedAt > STALE_RUNNING_MS;
  const unasked = !suggestion || suggestion.domain !== domain || suggestion.status === "accepted";
  // A suggestion asked for without a model fails and spends one of the day's, so ChatGPT is connected first.
  const connectFirst = Boolean(state?.needsChatgpt && domain && !research && (unasked || suggestion?.status === "failed"));
  const shouldAsk = Boolean(state && state.canEdit && !state.hasIcps && !research && domain && !connectFirst && (unasked || (waited && suggestion?.status === "failed")));

  if (connectFirst && !waited) setWaited(true);
  useEffect(() => {
    if (!shouldAsk || !domain || asked.current === domain) return;
    asked.current = domain;
    setRequestError("");
    // Past a failure only when it failed for want of the model just connected.
    request(waited ? { retry: true } : {}).catch((cause) => setRequestError(getErrorMessage(cause)));
  }, [shouldAsk, domain, request, waited]);

  if (!state || state.hasIcps || !state.canEdit) return null;

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    try { await work(); } catch (cause) { void toast.error(getErrorMessage(cause)); } finally { setBusy(false); }
  }

  const frame = (children: React.ReactNode) => (
    <section className={cn("border border-border bg-card p-5", className)} data-testid="suggested-icp">
      <h2 className="flex items-center gap-2 text-sm font-semibold"><Sparkles className="size-4 text-primary" /> Suggested ICP</h2>
      {children}
    </section>
  );

  if (research) {
    return frame(<>
      <p className="mt-2 text-sm">Your signup research found an ICP for {research.domain}. Save it to start scoring accounts and building audiences.</p>
      <div className="mt-3 flex gap-2">
        <button type="button" className={primary} disabled={busy} onClick={() => void run(async () => { const id = await importResearch({}); onAccepted?.(id); void toast.success("ICP saved"); })}>Save this ICP</button>
      </div>
    </>);
  }

  if (!domain) {
    return frame(<p className="mt-2 text-sm text-muted-foreground">
      Tell Canon your company&apos;s domain and it will suggest an ICP. <Link className="underline underline-offset-2" href="/dashboard/settings">Add it in Settings</Link>.
    </p>);
  }

  if (connectFirst) {
    return frame(<>
      <p className="mt-2 text-sm">Canon reads {domain} with your ChatGPT plan to suggest who you sell to. Connect it here and the suggestion starts by itself.</p>
      <div className="mt-3"><ChatgptConnect /></div>
    </>);
  }

  const retry = () => {
    setBusy(true);
    setRequestError("");
    request({ retry: true }).catch((cause) => setRequestError(getErrorMessage(cause))).finally(() => setBusy(false));
  };

  if (requestError || stale) {
    return frame(<>
      <p className="mt-2 text-sm text-destructive" role="alert">{requestError || `Reading ${domain} is taking far longer than it should.`}</p>
      <div className="mt-3 flex gap-2">
        <button type="button" className={btn} disabled={busy} onClick={retry}>Try again</button>
        <Link className={btn} href="/dashboard/settings">Change domain</Link>
      </div>
    </>);
  }

  if (!suggestion || suggestion.domain !== domain || suggestion.status === "running" || suggestion.status === "accepted") {
    return frame(<p className="mt-2 flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <Loader2 className="size-4 animate-spin" /> Reading {domain} to work out who you sell to. This takes about a minute.
    </p>);
  }

  if (suggestion.status === "failed") {
    return frame(<>
      <p className="mt-2 text-sm text-destructive" role="alert">{suggestion.error}</p>
      <div className="mt-3 flex gap-2">
        <button type="button" className={btn} disabled={busy} onClick={retry}>Try again</button>
        <Link className={btn} href="/dashboard/settings">Change domain</Link>
      </div>
    </>);
  }

  if (suggestion.status === "dismissed") {
    return frame(<div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      You dismissed the ICP suggested from {suggestion.domain}.
      <button type="button" className={btn} disabled={busy} onClick={retry}>Suggest again</button>
    </div>);
  }

  if (suggestion.status !== "ready" || !suggestion.spec) return null;
  return frame(<>
    <p className="mt-2 text-sm">From {suggestion.domain}, we think you sell to:</p>
    <p className="mt-1 text-base font-medium">{suggestion.name}</p>
    {suggestion.summary && <p className="mt-1 text-sm text-muted-foreground">{suggestion.summary}</p>}
    <dl className="mt-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
      {specLines(suggestion.spec).map(([term, value]) => <div key={term} className="contents"><dt className="text-muted-foreground">{term}</dt><dd>{value}</dd></div>)}
    </dl>
    <div className="mt-4 flex flex-wrap gap-2">
      <button type="button" className={primary} disabled={busy} onClick={() => void run(async () => { const id = await accept({ suggestionId: suggestion._id }); onAccepted?.(id); void toast.success("ICP saved. You can edit it any time."); })}>Use this ICP</button>
      <button type="button" className={btn} disabled={busy} onClick={() => void run(() => dismiss({ suggestionId: suggestion._id }))}>Dismiss</button>
    </div>
  </>);
}
