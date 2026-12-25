"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, Clock, RefreshCw } from "lucide-react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { DealReview as Review, ReviewRow } from "../../../convex/dealReview";
import { stageUndo, type ReviewReason } from "../../../convex/lib/dealReview";
import { stageOf, stageOutcome } from "../../../convex/lib/pipelines";
import { LoadingRows } from "@/components/dashboard";
import { useObjectLabels } from "@/components/records/object-labels";
import { announceDealStage, announceRecordsSaved, isCurrentSave, RecordLink } from "@/components/records/record-context";
import { useProjectedRead } from "@/components/records/use-projected-read";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { TASKS_CHANGED } from "@/components/tasks/due-count";
import { useLocalDay } from "@/components/tasks/use-local-day";
import { SelectField } from "@/components/ui/select";
import { ago, dayOf, daysFrom } from "@/lib/day-words";
import { formatWholeDealAmount } from "@/lib/deal-money";
import { localDay } from "@/lib/my-tasks";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { LOG } from "./buyer-replies";
import { MissingHistory, useMissingHistory } from "./crm-history";
import { useDealStages } from "./deal-stages";
import { LogActivity, type Logged, type Save } from "./log-activity";
import { tomorrow } from "./signals-ui";
import { useHeld } from "./waiting-rows";

/** How long to leave a list that is slow to show a save before asking again. */
const READ_AGAIN_MS = 15_000;

/** The open deals that need a decision (convex/dealReview.ts), read again after every save on the page. */
function useDealReview(owner?: string) {
  const today = useLocalDay();
  const review = useProjectedRead<Review>(useCallback((client) => client.action(api.dealReview.list, { today, ...(owner ? { owner } : {}) }), [today, owner]));
  const { load } = review;
  const { session } = useViewerTask();
  // A task finished or moved elsewhere on the page.
  useEffect(() => {
    const onTask = (event: Event) => { if (isCurrentSave(session, event)) void load([(event as CustomEvent<Save>).detail]); };
    window.addEventListener(TASKS_CHANGED, onTask);
    return () => window.removeEventListener(TASKS_CHANGED, onTask);
  }, [session, load]);
  return { ...review, today };
}

const many = (n: number, names: { label: string; pluralLabel: string }) => `${n} open ${(n === 1 ? names.label : names.pluralLabel).toLowerCase()}`;
const useDealNames = () => useObjectLabels()("deal")!;

/** Home's line about them. Nothing shows while there is nothing to settle. */
export function DealsToSettle() {
  const { mine } = useViewerSnapshot();
  return mine.objects.deal?.read ? <ToSettle key={mine.scope} /> : null;
}

function ToSettle() {
  const { value } = useDealReview();
  const names = useDealNames();
  if (!value?.rows.length) return null;
  const late = value.rows.filter((r) => r.reasons.includes("past-close-date")).length;
  const quiet = value.rows.filter((r) => r.reasons.some((x) => x !== "past-close-date")).length;
  return (
    <section aria-label={`${names.pluralLabel} to settle`} className="flex flex-wrap items-center justify-between gap-3 border border-border p-4 text-sm">
      <div className="min-w-0">
        <h2 className="font-medium">{many(value.rows.length, names)} {value.rows.length === 1 ? "needs" : "need"} a decision</h2>
        <p className="mt-1 text-muted-foreground">
          {[late && `${late} past the close date`, quiet && `${quiet} with nothing planned`].filter(Boolean).join(", ")}.{value.whose === "everyone" && " These are everyone’s you can see."}
        </p>
      </div>
      <Link href="/dashboard/deals/review" className="view-action">Go through {value.rows.length === 1 ? "it" : "them"} <ArrowRight className="size-3.5" /></Link>
    </section>
  );
}

/** Settled here, until the page is left. */
type Settled = { id: string; name: string; said: string; undo?: () => void };
type Edit = Partial<Record<"closeDate" | "stage" | "forecastCategory" | "probability", string | number | null>>;

/** The weekly review itself: each deal with why it is here and what settles it, until none is left. */
export function DealReviewList() {
  const [owner, setOwner] = useState<string>();
  const { value: read, failed, behind, load, today } = useDealReview(owner);
  // The last member's deals, until the chosen one's are read.
  const [replaced, setReplaced] = useState<Review | null>();
  const value = read === replaced ? undefined : read;
  // The last answer known to include every save made here. One that is behind leaves what was settled settled, and is asked for again.
  const [basis, setBasis] = useState(value);
  if (!behind && basis !== value) setBasis(value);
  useEffect(() => {
    if (!behind) return;
    const again = setTimeout(() => void load(), READ_AGAIN_MS);
    return () => clearTimeout(again);
  }, [behind, value, load]);
  const { mine, me } = useViewerSnapshot();
  const { busy, run, session } = useViewerTask();
  const names = useDealNames();
  const team = useQuery(api.users.list, {});
  const missing = useMissingHistory();
  const { may } = useDealStages(null);
  const held = useHeld<ReviewRow>();
  // What a save here left of a deal's reasons, until the list is read again: the next read is what counts.
  const [left, setLeft] = useState<{ of: Review | null | undefined; reasons: ReadonlyMap<string, readonly ReviewReason[]> }>({ of: undefined, reasons: new Map() });
  const [versions, setVersions] = useState<ReadonlyMap<string, number>>(new Map());
  const [settled, setSettled] = useState<readonly Settled[]>([]);
  const [said, setSaid] = useState("");
  const places = useRef(new Map<string, HTMLElement>());
  const end = useRef<HTMLDivElement>(null);
  // Where the keyboard goes once the list has changed: a deal, or "" for the end.
  const focus = useRef<string | null>(null);
  useEffect(() => {
    if (focus.current === null) return;
    const to = places.current.get(focus.current) ?? (focus.current ? null : end.current);
    // A deal taken back is listed again a moment later. Whoever moved on by then keeps their place.
    if (!to) return;
    if (to === end.current || document.activeElement === document.body || !document.activeElement?.closest("li")) to.focus();
    focus.current = null;
  });
  // A deal half settled keeps its place in the list instead of moving to where its other reason ranks.
  const [order, setOrder] = useState<readonly string[]>([]);
  const added = (value?.rows ?? []).filter((r) => !order.includes(r.id));
  if (added.length) setOrder([...order, ...added.map((r) => r.id)]);

  if (value === null) return <p className="text-sm text-muted-foreground">Your role does not see which {names.pluralLabel.toLowerCase()} are open and whose they are.</p>;
  const reasonsOf = (row: ReviewRow) => (left.of === basis && left.reasons.get(row.id)) || row.reasons;
  const rows = (value?.rows ?? []).filter((r) => reasonsOf(r).length).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const shown = held.keep(rows);
  // After a save here, how many are open and their total wait for the list to be read again.
  const counted = !behind && (left.of !== basis || !left.reasons.size);
  const done = settled.filter((s) => !shown.some((r) => r.id === s.id));

  /** Move on to the deal after this one, once it leaves the list. */
  function next(row: ReviewRow) {
    const at = shown.findIndex((r) => r.id === row.id);
    focus.current = (shown[at + 1] ?? shown[at - 1])?.id ?? "";
  }
  /** These reasons no longer hold for the deal. */
  function settle(row: ReviewRow, reasons: readonly ReviewReason[], what: string, options: { undo?: () => void; stays?: boolean } = {}) {
    const rest = reasonsOf(row).filter((r) => !reasons.includes(r));
    setLeft((was) => ({ of: basis, reasons: new Map(was.of === basis ? was.reasons : []).set(row.id, rest) }));
    if (rest.length) return void setSaid(`${row.name}: ${what}. It still needs a decision.`);
    const others = rows.length - 1;
    setSettled((was) => [{ id: row.id, name: row.name, said: what, undo: options.undo }, ...was.filter((s) => s.id !== row.id)]);
    setSaid(`${row.name}: ${what}. ${others ? `${others} left` : "That was the last one"}.`);
    if (options.stays) focus.current = row.id;
    else next(row);
  }

  const problem = (words: string) => void viewerToast(session).error(words);
  /** Save a date or a stage on the deal, as its page would. */
  function edit(row: Pick<ReviewRow, "id" | "name">, version: number, values: Edit, then: (version: number) => void) {
    void run((client) => client.action(api.objects.writeScoped, { object: "deal", streamId: row.id as Id<"canonEntities">, expectedVersion: version, values }), (r) => {
      if (r.status === "invalid") problem(r.errors.map((e) => e.message).join("; "));
      else if (r.status === "proposed") void viewerToast(session).success(`Change to ${row.name} proposed for review`);
      else if (r.status === "applied") {
        setVersions((was) => new Map(was).set(row.id, r.version));
        then(r.version);
        announceRecordsSaved(session, [{ shard: r.shard, seq: r.seq }]);
        if ("stage" in values) announceDealStage(session, row.id, r.version);
      } else {
        problem(`${row.name} changed elsewhere. Reloaded.`);
        void load();
      }
    }, (cause) => { problem(getErrorMessage(cause)); });
  }
  const versionOf = (row: ReviewRow) => Math.max(row.version, versions.get(row.id) ?? 0);
  const change = (row: ReviewRow, values: Edit, before: Edit | null, settles: readonly ReviewReason[], what: string, closed = false) => edit(row, versionOf(row), values, (version) =>
    settle(row, settles, what, before ? { undo: () => (closed ? reopen(row, version, before) : edit(row, version, before, () => forget(row.id))) } : {}));
  /** A deal closed here was asked about (deal-closed.tsx), which may have saved it again: only another close or a reopening stands in the way. */
  const reopen = (row: ReviewRow, version: number, before: Edit) => void run((client) => client.query(api.dealClosing.asked, { streamId: row.id }), (now) => {
    edit(row, now?.closing === version ? now.version : version, before, () => forget(row.id));
  });
  const forget = (id: string) => { setSettled((was) => was.filter((s) => s.id !== id)); setSaid("Undone."); focus.current = id; };
  const stillFine = (row: ReviewRow) => void run((client) => client.mutation(api.dealReview.putOff, { id: row.id, today }), ({ until }) => {
    settle(row, reasonsOf(row), `Still fine until ${dayOf(until)}`, {
      undo: () => void run((client) => client.mutation(api.dealReview.askAgain, { id: row.id }), () => { forget(row.id); void load(); }),
    });
    void load();
  });
  function logged(row: ReviewRow, { kind, values }: Logged) {
    const day = typeof values.dueDate === "string" ? values.dueDate : null;
    const at = typeof values.startAt === "number" ? values.startAt : null;
    const plan = kind === "task" ? day !== null && day >= today : kind === "meeting" && at !== null && values.outcome === "scheduled";
    // Anything else is read again, which says what it changed.
    if (!plan) focus.current = row.id;
    else settle(row, ["closing-soon-inactive", "stale-deal", "nothing-planned"], day ? `Follow-up on ${dayOf(day)}` : `Meeting on ${dayOf(localDay(new Date(at!)))}`, { stays: kind === "meeting" });
  }

  const total = value?.pipeline?.map(({ amount, currency }) => formatWholeDealAmount({ cents: amount, currency })).join(" + ");
  // Only what was checked.
  const fine = [value?.dates && "none is past its close date", value && value.activity !== "none" && "each is new, was in touch this week or has something planned"].filter(Boolean).join(", and ").replace(/^./, (c) => c.toUpperCase());
  const people = (team ?? []).filter((m) => m._id !== me._id);
  const whose = value && value.whose !== "mine" && value.whose !== "everyone" ? people.find((m) => m._id === value.whose)?.name ?? null : null;
  return (
    <div className="max-w-4xl space-y-4">
      <p role="status" className="sr-only">{said}</p>
      {read?.choose && people.length > 0 && <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">Whose</span>
        <SelectField aria-label={`Whose ${names.pluralLabel.toLowerCase()}`} value={owner ?? read.whose} onValueChange={(o) => { if (o === (owner ?? read.whose)) return; setReplaced(read); setOwner(o); setSettled([]); setOrder([]); }}
          options={[{ value: "mine", label: "Mine and unassigned" }, { value: "everyone", label: "Everyone’s" }, ...people.map((m) => ({ value: m._id as string, label: m.name }))]} />
      </div>}
      {failed && <div className="flex flex-wrap items-center gap-2 border border-border p-4 text-sm" role="alert">
        Couldn’t load the review. <button type="button" className="view-action" onClick={() => void load()}><RefreshCw className="size-3" /> Retry</button>
      </div>}
      {value === undefined ? !failed && <LoadingRows count={4} /> : <>
        {missing && value.activity !== "none" && <MissingHistory missing={missing} />}
        {rows.length > 0 && <p className="text-sm">
          <span className="font-medium">{counted && `${rows.length} of `}{many(counted ? value.open : rows.length, names)} {rows.length === 1 ? "needs" : "need"} a decision.</span>{" "}
          <span className="text-muted-foreground">{may("closeDate") || may("stage") ? "Give each a next step or a new date, or close it."
            : "Plan a next step for each, or say it is still fine. An admin or manager changes dates and stages."}</span>
        </p>}
        {shown.length > 0 && <ol className="divide-y divide-border border border-border">
          {shown.map((row, i) => <Row key={row.id} row={row} reasons={rows.includes(row) ? reasonsOf(row) : []} today={today} busy={busy} mayAnswer={!mine.preview}
            contactKnown={value.activity === "all" ? "" : " you can see"}
            owner={value.whose === "everyone" ? team?.find((m) => m._id === row.ownerId)?.name ?? "Unassigned" : null}
            place={(el) => { if (el) places.current.set(row.id, el); else places.current.delete(row.id); }}
            onDate={(closeDate) => change(row, { closeDate }, { closeDate: row.closeDate }, ["past-close-date"], `Closes ${dayOf(closeDate)}`)}
            onStage={(stage, label, closed, undo) => change(row, { stage }, undo, closed ? reasonsOf(row) : [], closed ? label : `Moved to ${label}`, closed)}
            onFine={() => stillFine(row)} onLogged={(saved) => logged(row, saved)}
            onCalendar={(open) => { held.hold(row, i)(open); if (!open) next(row); }} />)}
        </ol>}
        {!rows.length && <div ref={end} tabIndex={-1} className="border border-border p-5 text-sm outline-none">
          <h2 className="font-medium">{done.length ? "That’s all of them" : value.open ? "Nothing to settle" : `No open ${names.pluralLabel.toLowerCase()}${whose ? ` for ${whose}` : value.whose === "mine" ? " of yours" : ""}`}</h2>
          {value.open > 0 && (counted ? <p className="mt-1 text-muted-foreground">
            {many(value.open, names)}{total && `, ${total} in all`}. {fine && `${fine}${value.putOff > 0 ? `, apart from ${value.putOff} you said ${value.putOff === 1 ? "is" : "are"} still fine` : ""}.`}
          </p> : !failed && <p className="mt-1 text-muted-foreground">Adding up what is open…</p>)}
          <Link href="/dashboard/deals" className="mt-3 inline-flex items-center gap-1 underline">Back to {names.pluralLabel.toLowerCase()}</Link>
        </div>}
        {done.length > 0 && <section aria-label="Settled just now">
          <h2 className="mb-2 text-sm font-medium">Settled just now · {done.length}</h2>
          <ul className="divide-y divide-border border border-border text-sm">
            {done.map((s) => <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <span className="min-w-0 break-words"><Check aria-hidden className="mr-1.5 inline size-3.5" /><RecordLink object="deal" id={s.id} className="hover:underline">{s.name}</RecordLink><span className="text-muted-foreground"> · {s.said}</span></span>
              {s.undo && <button type="button" className="view-action" disabled={busy} aria-label={`Undo: ${s.name}`} onClick={s.undo}>Undo</button>}
            </li>)}
          </ul>
        </section>}
        <div className="space-y-1 text-xs text-muted-foreground">
          {value.activity === "none" && <p>Your role hides some of what contact and plans rest on, so {value.dates ? "only close dates are" : "neither those nor close dates are"} checked.</p>}
          {value.activity !== "none" && !value.dates && <p>Close dates are not checked.</p>}
          {value.activity === "some" && <p>Contact and plans are only those on records you can see.</p>}
          {value.partial && <p>These are from the {value.open} that close first. There are more.</p>}
        </div>
      </>}
    </div>
  );
}

/** Why it is here, in the facts themselves. */
function why(row: ReviewRow, reasons: readonly ReviewReason[], today: string, contactKnown: string): Array<{ text: string; late?: boolean }> {
  const quiet = reasons.some((r) => r !== "past-close-date");
  const soon = reasons.includes("closing-soon-inactive") && row.closeDate ? daysFrom(today, row.closeDate) : null;
  return [
    ...(reasons.includes("past-close-date") && row.closeDate ? [{ text: `Close date passed ${dayOf(row.closeDate)}, ${daysFrom(row.closeDate, today) === 1 ? "yesterday" : `${daysFrom(row.closeDate, today)} days ago`}`, late: true }] : []),
    ...(soon !== null ? [{ text: `Closes ${soon === 0 ? "today" : soon === 1 ? "tomorrow" : `in ${soon} days`}, ${dayOf(row.closeDate!)}` }] : []),
    ...(quiet ? [{ text: "Nothing planned" }, { text: row.lastContactAt
      ? `No contact${contactKnown} since ${dayOf(localDay(new Date(row.lastContactAt)))}, ${ago(row.lastContactAt, today)}`
      : `No contact${contactKnown} on record. Added ${dayOf(localDay(new Date(row.addedAt)))}` }] : []),
    ...(quiet && row.task ? [{ text: row.task.dueDate ? `Follow-up was due ${dayOf(row.task.dueDate)}: ${row.task.subject}` : `Follow-up with no date: ${row.task.subject}` }] : []),
  ];
}

function Row({ row, reasons, today, busy, mayAnswer, contactKnown, owner, place, onDate, onStage, onFine, onLogged, onCalendar }: {
  row: ReviewRow; reasons: readonly ReviewReason[]; today: string; busy: boolean; mayAnswer: boolean; contactKnown: string; owner: string | null; place: (el: HTMLElement | null) => void;
  onDate: (day: string) => void; onStage: (stage: string, label: string, closed: boolean, undo: Edit | null) => void; onFine: () => void; onLogged: (saved: Logged) => void; onCalendar: (open: boolean) => void;
}) {
  const [date, setDate] = useState("");
  const { options, labelOf, may } = useDealStages(row.stage);
  const pipelines = useQuery(api.pipelines.list, {});
  const closes = (stage: string) => { const found = stageOf(pipelines ?? [], stage); return Boolean(found && stageOutcome(found.stage).isClosed); };
  const amount = row.amount !== null && row.currency ? formatWholeDealAmount({ cents: row.amount, currency: row.currency }) : null;
  const facts = [row.company?.name, amount, row.stage && labelOf(row.stage), owner].filter(Boolean).join(" · ");
  const settled = !reasons.length;
  return (
    <li ref={place} tabIndex={-1} aria-label={row.name} className="grid gap-3 px-3 py-4 text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
      <div className="min-w-0 space-y-1">
        <p className="break-words"><RecordLink object="deal" id={row.id} className="font-medium hover:underline">{row.name}</RecordLink>{facts && <span className="text-muted-foreground"> · {facts}</span>}</p>
        {settled ? <p className="text-muted-foreground"><Check aria-hidden className="mr-1.5 inline size-3.5" />Settled</p>
          : <ul className="space-y-0.5">{why(row, reasons, today, contactKnown).map((w) => <li key={w.text} className={w.late ? "text-destructive" : undefined}>{w.text}</li>)}</ul>}
        {row.nextStep && <p className="line-clamp-2 break-words text-muted-foreground">Next step on the record: “{row.nextStep}”</p>}
      </div>
      {!settled && <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        {may("closeDate") && <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); onDate(date); }}>
          <label className="grid gap-1 text-xs text-muted-foreground">New close date
            <input type="date" required min={today} value={date} onChange={(e) => setDate(e.target.value)} className="h-8 border border-border bg-background px-2 text-sm text-foreground" />
          </label>
          <button type="submit" className="view-action" disabled={busy || !date || date === row.closeDate} aria-label={`Save close date of ${row.name}`}>Save date</button>
        </form>}
        {may("stage") && options.length > 0 && <div className="grid gap-1 text-xs text-muted-foreground">Move or close
          <SelectField size="default" aria-label={`Stage of ${row.name}`} value={row.stage ?? ""} disabled={busy} placeholder="No stage" onValueChange={(stage) => { if (stage && stage !== row.stage) onStage(stage, labelOf(stage), closes(stage), stageUndo(row, pipelines ?? [], may)); }} options={options} />
        </div>}
        {mayAnswer && <button type="button" className="view-action" disabled={busy} aria-label={`${row.name} is still fine, ask me next week`} onClick={onFine}><Clock className="size-3.5" /> Still fine, ask me next week</button>}
      </div>}
      <LogActivity targets={[{ object: "deal", id: row.id }, ...(row.company ? [{ object: "account", id: row.company.id }] : [])]} onLogged={onLogged} onCalendar={onCalendar}
        composer={{ draftKey: `deal-review:${row.id}`, controls: LOG, due: tomorrow }} />
    </li>
  );
}
