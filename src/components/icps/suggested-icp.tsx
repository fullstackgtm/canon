"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAction, useMutation, useQuery } from "convex/react";
import { ConnectPlan, ConnectPlanLink, usePlanNames } from "@/components/connect-plan";
import { useClickPlan } from "@/lib/use-click-plan";
import { Loader2, Target } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { SearchSentence } from "@/components/crm/add-records/sentence";
import { oneOf, sizesPhrase, countryNames } from "@/components/crm/add-records/phrases";
import { buyerSearchHref, useBuyerSearch } from "@/components/icps/find-buyers";
import { WHO_CAN_SEARCH } from "@/lib/fill-prefill";
import { marketIsNarrow } from "../../../convex/lib/addRecords";
import { emptySpec } from "../../../convex/lib/icps";
import { INDUSTRIES } from "../../../modules/kernel/industries";
import { bandsLabel } from "../../../modules/kernel/icpSentence";
import type { IcpSpec } from "../../../modules/kernel/icpSpec";
import { toast } from "@/lib/toast";
import { FINDINGS_MAX, readFindings } from "../../../convex/lib/researchFindings";
import { CONVEX_AUTH, LOCAL_AUTH } from "@/lib/authMode";
import { researchIsOff } from "../../../convex/lib/workspaceDomain";
import { STALE_RUNNING_MS } from "../../../convex/lib/icpSuggestionLimits";
import { cn, getErrorMessage } from "@/lib/utils";

const btn = "inline-flex items-center gap-1 border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const primary = cn(btn, "border-primary bg-primary text-primary-foreground hover:bg-primary/85");
/** On canoncrm.com the invitation brings the research over by itself. */
const OWN_INSTALL = process.env.NEXT_PUBLIC_CANON_SELFHOST === "true" || LOCAL_AUTH || CONVEX_AUTH;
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

/** A described market's name, from what it says: "Retail, 51–200 employees". */
function nameOf({ market }: IcpSpec): string {
  const what = oneOf(market.industries.map(industryLabel), "") || "Companies";
  const size = market.employeeBands.length ? `${sizesPhrase(market.employeeBands)} employees` : "";
  return [what, size, oneOf(countryNames(market.countries), "")].filter(Boolean).join(", ").slice(0, 80);
}

/** Say who you sell to by picking the parts of a sentence: no website, model or research needed. */
function DescribeIcp({ start, submit, onSaved, onCancel }: { start?: IcpSpec; submit: string; onSaved: (icpId: Id<"icps">) => void; onCancel?: () => void }) {
  const create = useMutation(api.icps.create);
  const [spec, setSpec] = useState<IcpSpec>(() => start ?? emptySpec());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = marketIsNarrow(spec.market);
  async function save() {
    setBusy(true);
    setError("");
    try { onSaved(await create({ name: nameOf(spec), spec, active: true })); } catch (cause) { setError(getErrorMessage(cause)); setBusy(false); }
  }
  return (
    <div className="mt-3" data-testid="describe-icp">
      <p className="mb-2 text-sm text-muted-foreground">Tap a part of the sentence to change it.</p>
      <SearchSentence spec={spec} onChange={setSpec} lead="companies" />
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" className={primary} disabled={busy || !ready} onClick={() => void save()}>{busy && <Loader2 className="size-3 animate-spin" />}{submit}</button>
        {onCancel && <button type="button" className={btn} disabled={busy} onClick={onCancel}>Back</button>}
        {!ready && <span className="text-xs text-muted-foreground">Pick an industry, company size or location first.</span>}
      </div>
    </div>
  );
}

/** Research someone copied from canoncrm.com while waiting for an invitation, read back before it is saved. */
function PasteFindings({ submit, onSaved, onCancel }: { submit: string; onSaved: (icpId: Id<"icps">) => void; onCancel: () => void }) {
  const create = useMutation(api.icps.createFromFindings);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const found = text.trim() ? readFindings(text) : null;
  const problem = found && "problem" in found ? found.problem : error;
  const ready = found && !("problem" in found) ? found : null;
  async function save() {
    setBusy(true);
    setError("");
    try { onSaved(await create({ text })); } catch (cause) { setError(getErrorMessage(cause)); setBusy(false); }
  }
  return (
    <div className="mt-3" data-testid="paste-findings">
      <label className="grid gap-1 text-sm">Paste the research you copied from canoncrm.com
        <textarea value={text} onChange={(event) => { setText(event.target.value); setError(""); }} rows={ready ? 3 : 6} maxLength={FINDINGS_MAX} spellCheck={false} className="w-full border border-input bg-background px-2 py-1.5 text-base sm:text-sm" />
      </label>
      {problem && <p role="alert" className="mt-2 text-sm text-destructive">{problem}</p>}
      {ready && <>
        <p className="mt-3 text-base font-medium">{ready.name}</p>
        {ready.summary && <p className="mt-1 text-sm text-muted-foreground">{ready.summary}</p>}
        <SpecFacts spec={ready.spec} />
      </>}
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" className={primary} disabled={busy || !ready} onClick={() => void save()}>{busy && <Loader2 className="size-3 animate-spin" />}{submit}</button>
        <button type="button" className={btn} disabled={busy} onClick={onCancel}>Back</button>
      </div>
    </div>
  );
}

function SpecFacts({ spec }: { spec: IcpSpec }) {
  return (
    <dl className="mt-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
      {specLines(spec).map(([term, value]) => <div key={term} className="contents"><dt className="text-muted-foreground">{term}</dt><dd>{value}</dd></div>)}
    </dl>
  );
}

/** The company's website, asked for where none is known and in place of one that is not theirs. `submit` starts a suggestion from it. */
function WebsiteForm({ runsOn, loading, submit, onCancel }: { runsOn: string | null; loading: boolean; submit: (domain: string) => Promise<unknown>; onCancel?: () => void }) {
  const [website, setWebsite] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <form className="mt-3" data-testid="company-website" onSubmit={(event) => {
      event.preventDefault();
      setBusy(true);
      setError("");
      submit(website).catch((cause) => setError(getErrorMessage(cause))).finally(() => setBusy(false));
    }}>
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid min-w-0 flex-1 basis-56 gap-1 text-sm">Your company&apos;s website
          <input value={website} onChange={(event) => setWebsite(event.target.value)} placeholder="acme.com" autoCapitalize="none" autoCorrect="off" spellCheck={false} className="w-full border border-input bg-background px-2 py-1.5 text-base sm:text-sm" />
        </label>
        <button type="submit" className={cn(primary, "py-2")} disabled={busy || loading || !website.trim()}>{busy && <Loader2 className="size-3 animate-spin" />}Suggest who I sell to</button>
        {onCancel && <button type="button" className={cn(btn, "py-2")} disabled={busy} onClick={onCancel}>Back</button>}
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      <p className="mt-2 text-xs text-muted-foreground">Canon reads the website{runsOn && ` with ${runsOn}`} and suggests your ideal customer. Nothing is saved until you accept it.</p>
    </form>
  );
}

/**
 * "Who do you sell to?": shown where a workspace with no ICP would otherwise see an empty page. It starts a suggestion
 * from the workspace's domain on its own (once per domain), or when pressed if it would run on a Claude plan or their own AI key, and saves
 * it only when accepted. Someone whose website Canon doesn't know, or has wrong, gives it here in any state, or
 * describes their market. Either way the saved ICP opens the search for who fits it.
 */
export function SuggestedIcp({ onAccepted, className }: { onAccepted?: (icpId: Id<"icps">) => void; className?: string }) {
  const state = useQuery(api.icpSuggestions.current);
  const list = useQuery(api.icps.list);
  const request = useMutation(api.icpSuggestions.request);
  const suggestWithClaude = useAction(api.icpActions.suggestWithClaude);
  const plan = useClickPlan();
  const planNames = usePlanNames();
  const accept = useMutation(api.icpSuggestions.accept);
  const dismiss = useMutation(api.icpSuggestions.dismiss);
  const importResearch = useMutation(api.icps.importFromResearch);
  const router = useRouter();
  const search = useBuyerSearch();
  const [busy, setBusy] = useState(false);
  const [describing, setDescribing] = useState(false);
  const [pasting, setPasting] = useState(false);
  /** The website the person said is not theirs: once Canon has another one, that is what the card is about again. */
  const [notOurs, setNotOurs] = useState<string | null>(null);
  const [requestError, setRequestError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const asked = useRef("");
  // A plan had to be connected first, so a failure from before then is asked again.
  const [waited, setWaited] = useState(false);
  // A lost derivation never updates its row, so re-check its age on a timer rather than wait for the query.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const research = list?.research && !list.research.heuristic && !researchIsOff(state?.domain ?? null, list.research.domain) ? list.research : null;
  const suggestion = state?.suggestion ?? null;
  const domain = state?.domain?.domain ?? null;
  const stale = suggestion?.status === "running" && now - suggestion.updatedAt > STALE_RUNNING_MS;
  const unasked = !suggestion || suggestion.domain !== domain || suggestion.status === "accepted";
  // A suggestion asked for without a model fails and spends one of the day's, so a plan or key is connected first. Claude and an own key do it only when pressed.
  const onPress = plan.pressOnly;
  const needsPress = Boolean(state?.needsChatgpt && domain && !research && (unasked || suggestion?.status === "failed"));
  const shouldAsk = Boolean(state && state.canEdit && !state.hasIcps && !research && domain && !needsPress && (unasked || (waited && suggestion?.status === "failed")));

  if (needsPress && !waited) setWaited(true);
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

  /** The ICP is saved: go straight to who fits it, where that search can run. */
  function saved(icpId: Id<"icps">) {
    onAccepted?.(icpId);
    if (search.mayRun) router.push(buyerSearchHref(icpId));
    else void toast.success("ICP saved. You can edit it any time.");
  }
  const next = search.mayRun ? "Use this and find buyers" : "Use this ICP";
  const startFrom = async (website: string) => {
    setRequestError("");
    await (onPress ? suggestWithClaude({ domain: website, ...plan.click }) : request({ domain: website }));
    setNotOurs(null);
  };
  const websiteForm = (onCancel?: () => void) => <WebsiteForm runsOn={onPress ? plan.runsOn : null} loading={plan.loading} submit={startFrom} onCancel={onCancel} />;
  /** The website this card is about: the one the signup research read, or the workspace's. */
  const site = research?.domain ?? domain;

  const frame = (children: React.ReactNode, describe = true) => (
    <section className={cn("border border-border bg-card p-5", className)} data-testid="suggested-icp">
      <h2 className="flex items-center gap-2 text-sm font-semibold"><Target className="size-4 text-primary" /> Who do you sell to?</h2>
      {search.mayRun && <p className="mt-1 text-sm text-muted-foreground">Say it once and Canon finds companies and buyers that fit. You choose who to keep.</p>}
      {search.on && !search.mayRun && <p className="mt-1 text-sm text-muted-foreground">{WHO_CAN_SEARCH}</p>}
      {describing ? <DescribeIcp start={suggestion?.status === "ready" ? suggestion.spec ?? undefined : undefined} submit={search.mayRun ? "Save and find buyers" : "Save this ICP"} onSaved={saved} onCancel={() => setDescribing(false)} /> : pasting ? <PasteFindings submit={next} onSaved={saved} onCancel={() => setPasting(false)} /> : site && notOurs === site ? websiteForm(() => setNotOurs(null)) : <>
        {children}
        {site && state.canSetWebsite && <p className="mt-4 text-sm"><button type="button" className="text-left underline underline-offset-2 hover:text-foreground" onClick={() => setNotOurs(site)}>{site} is not my company&apos;s website</button></p>}
        {describe && <p className="mt-2 text-sm"><button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => setDescribing(true)}>{suggestion?.status === "ready" ? "Change it first" : "Describe who you sell to instead"}</button></p>}
        {OWN_INSTALL && <p className="mt-2 text-sm"><button type="button" className="text-left underline underline-offset-2 hover:text-foreground" onClick={() => setPasting(true)}>Paste your research from canoncrm.com</button></p>}
      </>}
    </section>
  );

  if (research) {
    return frame(<>
      <p className="mt-2 text-sm">Your signup research found an ICP for {research.domain}. Save it to rank your accounts by fit.</p>
      <div className="mt-3 flex gap-2">
        <button type="button" className={primary} disabled={busy} onClick={() => void run(async () => saved(await importResearch({})))}>{next}</button>
      </div>
    </>);
  }

  if (!domain) {
    if (!state.canSetWebsite) return frame(<DescribeIcp submit={search.mayRun ? "Save and find buyers" : "Save this ICP"} onSaved={saved} />, false);
    return frame(websiteForm());
  }

  const retry = () => {
    setBusy(true);
    setRequestError("");
    (onPress ? suggestWithClaude(plan.click) : request({ retry: true })).catch((cause) => setRequestError(getErrorMessage(cause))).finally(() => setBusy(false));
  };

  if (needsPress && plan.loading) return frame(null);
  if (needsPress && !onPress) {
    return frame(<>
      <p className="mt-2 text-sm">Canon reads {domain} with your {planNames} to suggest who you sell to. Connect {plan.offersClaude || plan.offersKey ? "one" : "it"} here{plan.offersClaude || plan.offersKey ? `: with ChatGPT the suggestion starts by itself, with ${[plan.offersClaude && "Claude", plan.offersKey && "a key"].filter(Boolean).join(" or ")} when you press the button.` : " and the suggestion starts by itself."}</p>
      <div className="mt-3"><ConnectPlan /></div>
    </>);
  }
  const again = onPress ? `Try again with ${plan.name}` : "Try again";

  if (requestError || stale) {
    return frame(<>
      <p className="mt-2 text-sm text-destructive" role="alert">{requestError || `Reading ${domain} is taking far longer than it should.`}</p>
      <div className="mt-3 flex gap-2">
        <button type="button" className={btn} disabled={busy} onClick={retry}>{again}</button>
      </div>
    </>);
  }

  if (needsPress && unasked) {
    return frame(<>
      <p className="mt-2 text-sm">Canon can read {domain} with {plan.runsOn} and suggest who you sell to. Nothing is saved until you accept it.</p>
      <div className="mt-3"><button type="button" className={primary} disabled={busy} onClick={retry}>{busy && <Loader2 className="size-3 animate-spin" />}Suggest with {plan.name}</button></div>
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
        <button type="button" className={btn} disabled={busy} onClick={retry}>{again}</button>
      </div>
    </>);
  }

  if (suggestion.status === "dismissed") {
    return frame(<div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      You dismissed the ICP suggested from {suggestion.domain}.
      {state.needsChatgpt && !onPress ? !plan.loading && <span><ConnectPlanLink /> to have one suggested again.</span>
        : <button type="button" className={btn} disabled={busy} onClick={retry}>Suggest again{onPress && ` with ${plan.name}`}</button>}
    </div>);
  }

  if (suggestion.status !== "ready" || !suggestion.spec) return null;
  return frame(<>
    <p className="mt-2 text-sm">From {suggestion.domain}, we think you sell to:</p>
    <p className="mt-1 text-base font-medium">{suggestion.name}</p>
    {suggestion.summary && <p className="mt-1 text-sm text-muted-foreground">{suggestion.summary}</p>}
    <SpecFacts spec={suggestion.spec} />
    <div className="mt-4 flex flex-wrap gap-2">
      <button type="button" className={primary} disabled={busy} onClick={() => void run(async () => saved(await accept({ suggestionId: suggestion._id })))}>{next}</button>
      <button type="button" className={btn} disabled={busy} onClick={() => void run(() => dismiss({ suggestionId: suggestion._id }))}>Dismiss</button>
    </div>
  </>);
}
