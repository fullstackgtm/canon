"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Pencil, RefreshCw, Target } from "lucide-react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { DealQuarter } from "../../../convex/dealQuarter";
import type { LeftOut } from "../../../convex/lib/dealQuarter";
import { newPlan, parseAmount, splitByHand, withQuarter } from "../../../modules/kernel/targets";
import { LoadingRows } from "@/components/dashboard";
import { RecordLink, RecordQuickView } from "@/components/records/record-context";
import { useProjectedRead, useReadAgain } from "@/components/records/use-projected-read";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useLocalDay } from "@/components/tasks/use-local-day";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import { dayOf, daysFrom } from "@/lib/day-words";
import { formatWholeDealAmount } from "@/lib/deal-money";
import { cn, getErrorMessage } from "@/lib/utils";
import { useDealStages } from "./deal-stages";
import { useDealNames, why } from "./deal-review";
import { DealTwinsNotice } from "./deal-twins";

/** Deals shown before "Show all". */
const FIRST = 10;
/** Deals left out that a reason names before "more". */
const FIRST_NAMED = 5;

/** Whether the quarter will make it, from the viewer's own deals (convex/dealQuarter.ts), read again after every save on the page. */
export function DealQuarterAnswer({ onChange }: { /** The amounts changed: something beside the answer may want to read them again. */ onChange?: () => void }) {
  const { mine } = useViewerSnapshot();
  const names = useDealNames();
  return mine.objects.deal?.read ? <><DealTwinsNotice className="mb-5 max-w-4xl" /><Answer onChange={onChange} /></> : <p className="text-sm text-muted-foreground">Your role does not see {names.pluralLabel.toLowerCase()}.</p>;
}

function Answer({ onChange }: { onChange?: () => void }) {
  const today = useLocalDay();
  const [owner, setOwner] = useState<string>();
  const answer = useProjectedRead<DealQuarter>(useCallback((client) => client.action(api.dealQuarter.outlook, { today, ...(owner ? { owner } : {}) }), [today, owner]));
  const { value, failed, behind, load } = answer;
  useReadAgain(answer);
  const { me, mine } = useViewerSnapshot();
  const team = useQuery(api.users.list, {});
  const names = useDealNames();
  const saved = useQuery(api.targets.get, value ? { year: value.year } : "skip");
  // A target saved here, or elsewhere, changes the answer.
  const version = saved === undefined ? undefined : saved.plan?.updatedAt ?? 0;
  const [answered, setAnswered] = useState<number>();
  if (version !== undefined && answered === undefined) setAnswered(version);
  useEffect(() => {
    if (version === undefined || answered === undefined || version === answered) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAnswered(version);
    void load();
  }, [version, answered, load]);

  const told = useRef<string>(undefined);
  useEffect(() => {
    if (!value || behind) return;
    const sums = [value.won, value.open].map((s) => `${s.count}:${s.amount}`).join();
    if (told.current !== undefined && told.current !== sums) onChange?.();
    told.current = sums;
  }, [value, behind, onChange]);

  const plural = names.pluralLabel.toLowerCase();
  const failure = failed && <div className="flex flex-wrap items-center gap-2 border border-border p-4 text-sm" role="alert">
    Couldn’t add up the quarter. <button type="button" className="view-action" onClick={() => void load()}><RefreshCw className="size-3" /> Retry</button>
  </div>;
  if (value === null) return <p className="text-sm text-muted-foreground">Your role does not see which {plural} are won or when they close, so there is no answer for the quarter.</p>;
  if (value === undefined) return failure || <LoadingRows count={4} />;

  const others = (team ?? []).filter((m) => m._id !== me._id);
  const settle = value.rows.filter((r) => r.reasons.length).length;
  return (
    <section aria-label={value.label} className={cn("max-w-4xl space-y-5 transition-opacity", (behind || (owner && owner !== value.whose)) && "opacity-70")}>
      {failure}
      {value.choose && others.length > 0 && <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">Whose</span>
        <SelectField aria-label={`Whose ${plural}`} value={owner ?? value.whose} onValueChange={(o) => { if (o) setOwner(o); }}
          options={[{ value: "everyone", label: "Everyone’s" }, { value: "mine", label: "Mine" }, ...others.map((m) => ({ value: m._id as string, label: m.name }))]} />
      </div>}
      <div className="space-y-2" aria-live="polite">
        <Sentence value={value} />
        <p className="text-sm text-muted-foreground">
          {daysLeft(today, value.end)}.{" "}
          {!value.won.count && !value.rows.length ? null : value.currency ? `These are the amounts on the ${plural}, added up. Nothing here guesses which will close.` : `Your role does not show amounts, so ${plural} are only counted.`}
          {value.omitHidden && value.rows.length > 0 && ` Your role does not show the forecast, so any set to omit are counted too.`}
          {value.partial && ` There are more ${plural} than one answer adds up, so these totals leave some out.`}
          {behind && " Your last change is still being added."}
        </p>
      </div>
      <TargetLine value={value} saved={saved} />

      {value.rows.length > 0 && <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base">What it depends on</h2>
          {settle > 0 && <Link href="/dashboard/deals/review" className="view-action">Settle what needs a decision <ArrowRight className="size-3.5" /></Link>}
        </div>
        <Rows value={value} today={today} ownerOf={value.whose === "everyone" && others.length > 0 && mine.objects.deal?.fields.ownerId !== "hidden" ? (id) => team?.find((m) => m._id === id)?.name ?? "Unassigned" : null} />
      </div>}
      <NotCounted value={value} />
      <p className="text-xs text-muted-foreground">
        {value.activity === "none" ? "Your role hides some of what contact and plans rest on, so only close dates are checked."
          : value.activity === "some" ? "Contact and plans are only those on records you can see." : null}
      </p>
    </section>
  );
}

function daysLeft(today: string, end: string) {
  const days = daysFrom(today, end);
  return days === 0 ? "Last day of the quarter" : `${days} ${days === 1 ? "day" : "days"} left`;
}

/** The answer itself: won, open and due, and what the target takes. */
function Sentence({ value }: { value: DealQuarter }) {
  const names = useDealNames();
  const { won, open, needs, target, currency, later } = value;
  const deals = (n: number, more = "") => `${n} ${more}${(n === 1 ? names.label : names.pluralLabel).toLowerCase()}`;
  const money = (cents: number) => formatWholeDealAmount({ cents, currency: currency! });
  const by = `due by ${dayOf(value.end)}`;
  const uncounted = value.leftOut.some((l) => !l.won && (l.why === "no-amount" || l.why === "currency"));

  const isWon = currency === null ? (won.count ? `${deals(won.count)} won` : "nothing won yet")
    : target ? `${money(won.amount!)} won of ${money(target.quarter)}` : won.count ? `${money(won.amount!)} won` : "nothing won yet";
  const isDue = !open.count ? `No open ${names.label.toLowerCase()}${uncounted ? " that can be counted" : ""} is ${by}.`
    : currency === null ? `${deals(open.count, won.count ? "more " : "")} ${open.count === 1 ? "is" : "are"} open and ${by}.`
      : `${money(open.amount!)} ${won.count ? "more " : ""}is open and ${by}, in ${deals(open.count)}.`;
  const takes = !needs ? null
    : needs.gap <= 0 ? <>The target is <span className="text-primary">reached</span>{needs.gap < 0 && `, with ${money(-needs.gap)} to spare`}.</>
      : needs.short > 0 ? <>{open.amount ? "Even if all of it closes, that is " : "That leaves "}<span className="text-warning">{money(needs.short)} short</span>.</>
        : <>The target takes {money(needs.gap)} of it: {needs.largest === 1 ? (open.count === 1 ? "that one has to close" : "the largest alone would cover it") : needs.largest === open.count ? open.count === 2 ? "both have to close" : `all ${open.count} have to close` : `the ${needs.largest} largest would cover it`}.</>;
  return <>
    <p className="font-display text-2xl leading-snug text-foreground/90">{value.whose === "mine" ? `Your ${value.label}` : value.label}: {isWon}. {isDue} {takes}</p>
    {!open.count && later.next && <p className="text-sm">
      {deals(later.count)} {later.count === 1 ? "is" : "are"} due after that, first <RecordLink object="deal" id={later.next.id} className="underline">{later.next.name}</RecordLink> on {dayOf(later.next.closeDate)}.
    </p>}
    {!open.count && !won.count && !later.count && !value.leftOut.length && <p className="text-sm">
      <Link href="/dashboard/deals" className="underline">Add {names.pluralLabel.toLowerCase()}</Link> with an amount and a close date, and the answer is here.
    </p>}
  </>;
}

type Saved = ReturnType<typeof useQuery<typeof api.targets.get>>;

/** The target the answer is measured against, and one number to set it by. */
function TargetLine({ value, saved }: { value: DealQuarter; saved: Saved }) {
  const { mine } = useViewerSnapshot();
  const [open, setOpen] = useState(false);
  const { target, currency } = value;
  if (!currency || !saved) return null;
  const money = (cents: number) => formatWholeDealAmount({ cents, currency });
  // One number is for the whole workspace: a member's own share of it is set in the plan.
  const canSet = saved.canEdit && !mine.preview && value.company;
  const byHand = Boolean(saved.plan && splitByHand(saved.plan));
  const change = target ? "Change target" : "Set a target";
  return <div className="space-y-2 text-sm">
    <p className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <span className="text-muted-foreground">{target
        ? `Target for ${value.label}${value.whose === "everyone" && !value.company ? ", for those you see" : ""}: ${money(target.quarter)}${target.year !== target.quarter ? `, of ${money(target.year)} for ${value.yearLabel}` : ""}.`
        : `No target${value.whose === "mine" ? " of yours" : value.whose === "everyone" ? "" : " for them"} for ${value.label}.${canSet ? "" : value.whose === "everyone" && !saved.canEdit ? " An admin or manager sets it." : " The year’s plan splits one between people."}`}</span>
      {canSet && !open && (byHand
        ? <Link href="/dashboard/settings/targets" className="view-action"><Pencil className="size-3.5" /> {change}</Link>
        : <button type="button" className="view-action" onClick={() => setOpen(true)}>{target ? <Pencil className="size-3.5" /> : <Target className="size-3.5" />} {change}</button>)}
    </p>
    {canSet && open && !byHand && <TargetForm value={value} saved={saved.plan} currency={currency} onDone={() => setOpen(false)} />}
  </div>;
}

function TargetForm({ value, saved, currency, onDone }: { value: DealQuarter; saved: NonNullable<Saved>["plan"]; currency: string; onDone: () => void }) {
  const [text, setText] = useState("");
  const [span, setSpan] = useState("quarter");
  const [problem, setProblem] = useState("");
  // The plan the form opened on: one saved meanwhile refuses this save instead of being replaced by it.
  const [plan] = useState(saved);
  const { busy, run } = useViewerTask();
  const save = () => {
    const amount = parseAmount(text, currency);
    if (!amount) return setProblem("Type an amount, such as 50,000 or 50k.");
    setProblem("");
    const choices = span === "year" ? newPlan(value.year, amount * 100) : withQuarter(plan, value.year, value.quarter, amount * 100);
    // The answer reads itself again when the saved plan changes.
    void run((client) => client.action(api.targets.set, { ...choices, expect: plan?.updatedAt ?? null }), () => { onDone(); }, (cause) => { setProblem(getErrorMessage(cause)); });
  };
  return <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); save(); }}>
    <label className="grid gap-1 text-xs text-muted-foreground">{plan ? `Target for ${value.label}` : "Target"} ({currency})
      <Input autoFocus inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} placeholder="50,000" aria-invalid={Boolean(problem)} aria-describedby="quarter-target-problem" className="h-8 w-36 text-foreground" />
    </label>
    {!plan && <SelectField aria-label="The target is for" value={span} onValueChange={(s) => { if (s) setSpan(s); }} options={[{ value: "quarter", label: `for ${value.label}` }, { value: "year", label: `for all of ${value.yearLabel}` }]} />}
    <button type="submit" className="view-action view-action-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
    <button type="button" className="view-action" disabled={busy} onClick={onDone}>Cancel</button>
    <p id="quarter-target-problem" role="alert" className="basis-full text-xs text-destructive empty:hidden">{problem}</p>
    {!plan && span === "year" && <p className="basis-full text-xs text-muted-foreground">Spread over the year as last year’s bookings were, or evenly without any. Settings, Targets splits it further.</p>}
  </form>;
}

function Rows({ value, today, ownerOf }: { value: DealQuarter; today: string; ownerOf: ((id: string | null) => string) | null }) {
  const [all, setAll] = useState(false);
  const { labelOf } = useDealStages(null);
  const names = useDealNames();
  const { rows, more } = value;
  return <>
    <ol className="divide-y divide-border border border-border">
      {(all ? rows : rows.slice(0, FIRST)).map((row) => {
        const amount = row.amount !== null && row.currency ? formatWholeDealAmount({ cents: row.amount, currency: row.currency }) : null;
        const facts = [row.company?.name, row.stage && labelOf(row.stage), ownerOf?.(row.ownerId)].filter(Boolean).join(" · ");
        const problems = why(row, row.reasons, today, value.activity === "all" ? "" : " you can see");
        const days = row.closeDate ? daysFrom(today, row.closeDate) : 0;
        const saysWhen = row.reasons.includes("past-close-date") || row.reasons.includes("closing-soon-inactive");
        return <li key={row.id} className="flex items-start justify-between gap-3 px-3 py-3 text-sm">
          <div className="min-w-0 space-y-0.5">
            <p className="break-words"><RecordLink object="deal" id={row.id} recordName={row.name} className="font-medium hover:underline">{row.name}</RecordLink>{facts && <span className="text-muted-foreground"> · {facts}</span>}</p>
            {!saysWhen && row.closeDate && <p className="text-muted-foreground">{days < 0 ? "Was due" : days === 0 ? "Closes today," : days === 1 ? "Closes tomorrow," : `Closes in ${days} days,`} {dayOf(row.closeDate)}</p>}
            {problems.map((p) => <p key={p.text} className={p.late ? "text-destructive" : "text-warning"}>{p.text}</p>)}
            {!row.counts && <p className="text-muted-foreground">Not in the total: {amount ? `it is in ${row.currency}` : "no amount"}</p>}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {value.currency && <span className={cn("tabular-nums", !row.counts && "text-muted-foreground")}>{amount ?? "No amount"}</span>}
            <RecordQuickView object="deal" id={row.id} label={row.name} />
          </div>
        </li>;
      })}
    </ol>
    {(rows.length > FIRST || more > 0) && <p className="flex flex-wrap items-center gap-3 text-sm">
      {rows.length > FIRST && <button type="button" className="view-action" aria-expanded={all} onClick={() => setAll((a) => !a)}>{all ? `Show the first ${FIRST}` : `Show ${more > 0 ? "" : "all "}${rows.length}`}</button>}
      {more > 0 && <Link className="underline" href={`/dashboard/deals?from=${value.start}&to=${value.end}`}>{more} more in {names.pluralLabel}</Link>}
    </p>}
  </>;
}

/** Every deal in none of the totals, named, by why. */
function NotCounted({ value }: { value: DealQuarter }) {
  const names = useDealNames();
  const [all, setAll] = useState<string[]>([]);
  const key = (l: LeftOut) => `${l.why}:${l.won}`;
  if (!value.leftOut.length) return null;
  const by = dayOf(value.end);
  const what = ({ why, won }: LeftOut) => ({
    earlier: `open, with a close date before ${dayOf(value.start)}`, "no-date": "open, with no close date",
    "no-amount": won ? "won, with no amount" : `due by ${by}, with no amount`,
    currency: `${won ? "won" : `due by ${by}`}, not in ${value.currency}`,
    omit: "open, with the forecast set to omit",
  })[why];
  return <div className="space-y-2 text-sm">
    <h2 className="text-base">Not counted</h2>
    <ul className="divide-y divide-border border border-border">
      {value.leftOut.map((l) => <li key={key(l)} className="space-y-0.5 px-3 py-2.5">
        <p>{l.count} {(l.count === 1 ? names.label : names.pluralLabel).toLowerCase()} {what(l)}{l.why === "earlier" && <>. <Link href="/dashboard/deals/review" className="underline">Give {l.count === 1 ? "it a new date" : "each a new date"} or close it</Link></>}</p>
        <p className="break-words text-muted-foreground">
          {l.deals.slice(0, all.includes(key(l)) ? undefined : FIRST_NAMED).map((d, i) => <span key={d.id}>{i > 0 && ", "}<RecordLink object="deal" id={d.id} recordName={d.name} className="hover:underline">{d.name}</RecordLink>{d.amount !== null && d.currency && ` (${formatWholeDealAmount({ cents: d.amount, currency: d.currency })})`}</span>)}
          {!all.includes(key(l)) && l.deals.length > FIRST_NAMED ? <> and <button type="button" className="underline" onClick={() => setAll((a) => [...a, key(l)])}>{l.count - FIRST_NAMED} more</button></>
            : l.count > l.deals.length && ` and ${l.count - l.deals.length} more`}
        </p>
      </li>)}
    </ul>
  </div>;
}
