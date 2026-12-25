"use client";

import { useCallback, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, Mail, RefreshCw } from "lucide-react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Outreach, Reached } from "../../../convex/outreach";
import type { Answer, Grouped, Status } from "../../../convex/lib/outreach";
import { LoadingRows } from "@/components/dashboard";
import { useObjectLabels } from "@/components/records/object-labels";
import { RecordLink } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useProjectedRead, useReadAgain } from "@/components/records/use-projected-read";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { SelectField } from "@/components/ui/select";
import { dayOf } from "@/lib/day-words";
import { cn } from "@/lib/utils";
import { ANSWER_HASH } from "./buyer-replies";

/** People shown before "Show all". */
const FIRST = 20;
const PERIODS = [{ value: "7", label: "Last 7 days" }, { value: "30", label: "Last 30 days" }, { value: "90", label: "Last 90 days" }, { value: "365", label: "Last 12 months" }];

/** The list open under the answer: a status, one kind of answer, or what the sentence names. */
type Shown = "people" | Status | Answer | "meetings" | "deals";

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", ...(new Date(at).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });

const STATUS: Record<Status, { label: string; why: string }> = {
  answered: { label: "Answered", why: "They wrote back, picked up the phone or met you. An out-of-office is not an answer." },
  silent: { label: "No answer", why: "At least three days since the last email or call, and nothing back." },
  recent: { label: "Too soon to say", why: "Written to or called in the last three days, away for now, or a meeting is planned." },
  unseen: { label: "Canon can’t tell", why: "An answer may be somewhere Canon doesn’t see." },
  failed: { label: "Never reached", why: "The email came back or the number was wrong." },
};
const ORDER: Status[] = ["answered", "silent", "recent", "unseen", "failed"];
const ANSWER: Record<Answer, string> = { yes: "interested or met you", not_now: "not now", no: "said no", other: "answered, not sorted" };
const ANSWER_ORDER: Answer[] = ["yes", "not_now", "no", "other"];
const UNSEEN = { own: "sent outside Canon, which doesn’t see the answers", gap: "their mailbox’s mail was not read", call: "a call or meeting without an outcome" };

/** Whether the viewer's emails, calls and meetings are getting answers (convex/outreach.ts), read again after every save on the page. */
export function OutreachAnswer() {
  const { mine } = useViewerSnapshot();
  return mine.objects.contact?.read ? <Read /> : <p className="text-sm text-muted-foreground">Your role does not see people.</p>;
}

function Read() {
  const [days, setDays] = useState("30");
  const [whose, setWhose] = useState<string>();
  const answer = useProjectedRead<Outreach>(useCallback((client) => client.action(api.outreach.answers, { days: Number(days), ...(whose ? { whose } : {}) }), [days, whose]));
  const { value, failed, behind, load } = answer;
  useReadAgain(answer);
  const { me } = useViewerSnapshot();
  const team = useQuery(api.users.list, {});
  const failure = failed && <div className="flex flex-wrap items-center gap-2 border border-border p-4 text-sm" role="alert">
    Couldn’t read who answered. <button type="button" className="view-action" onClick={() => void load()}><RefreshCw className="size-3" /> Retry</button>
  </div>;
  if (value === null) return <p className="text-sm text-muted-foreground">Your role does not see people.</p>;
  if (value === undefined) return failure || <LoadingRows count={4} />;
  const others = value.members ? (team ?? []).filter((m) => m._id !== me._id) : [];
  const choices = [
    ...(value.choices.includes("everyone") ? [{ value: "everyone", label: "Everyone’s" }] : []), ...(value.choices.includes("team") ? [{ value: "team", label: "My team’s" }] : []),
    { value: "mine", label: "Mine" }, ...others.map((m) => ({ value: m._id as string, label: m.name })),
  ];
  const stale = behind || days !== String(value.days) || (whose !== undefined && whose !== value.whose);
  return (
    <section aria-label="Answers" className="max-w-4xl space-y-6">
      {failure}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <SelectField aria-label="Period" value={days} onValueChange={(d) => { if (d) setDays(d); }} options={PERIODS} />
        {choices.length > 1 && (value.choices.length > 1 || others.length > 0) && <SelectField aria-label="Whose emails, calls and meetings" value={whose ?? value.whose} onValueChange={(w) => { if (w) setWhose(w); }} options={choices} />}
      </div>
      <div aria-busy={stale} className={cn("space-y-6 transition-opacity", stale && "opacity-70")}>
        {value.people || value.meetings?.held ? <Answered key={`${value.days}:${value.whose}`} value={value} who={value.whose === "mine" ? "you" : value.whose === "team" ? "your team" : value.whose === "everyone" ? "your workspace" : others.find((m) => m._id === value.whose)?.name ?? "they"} /> : <Nothing value={value} />}
      </div>
    </section>
  );
}

/** Nothing went out in the period: the way to a first email or call. */
function Nothing({ value }: { value: Outreach }) {
  const { people } = useNames();
  return <div className="space-y-3">
    <p className="font-display text-2xl leading-snug text-foreground/90">{value.whose === "mine" ? "You wrote to and called nobody" : "Nobody was written to or called"} in the {period(value)}.</p>
    <p className="text-sm text-muted-foreground">Pick someone, press Email or log a call, and this page says who answered. It counts what you send from Canon or your linked mailbox, and what you or your CRM log here.</p>
    <p><Link href="/dashboard/contacts" className="view-action view-action-primary"><Mail className="size-3.5" /> Choose who to write to in {people}</Link></p>
  </div>;
}

const period = (value: Outreach) => (value.days === 365 ? "last 12 months" : `last ${value.days} days`);

function useNames() {
  const labels = useObjectLabels();
  return { people: labels("contact")?.pluralLabel ?? "People", dealsOf: (n: number) => ((n === 1 ? labels("deal")?.label : labels("deal")?.pluralLabel) ?? "deals").toLowerCase() };
}

function Answered({ value, who }: { value: Outreach; who: string }) {
  const [shown, setShown] = useState<Shown | null>(null);
  const { dealsOf } = useNames();
  const { status, answers, meetings, deals, rows } = value;
  const toggle = (next: Shown) => setShown((s) => (s === next ? null : next));
  const part = (key: Shown, n: number, words: ReactNode) => (n ? <button type="button" aria-expanded={shown === key} onClick={() => toggle(key)} className="underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground">{words}</button> : words);
  const chosen = rows.filter((r) => shown === "people" || r.status === shown || r.answer === shown);
  const total = shown === null || shown === "meetings" || shown === "deals" ? 0 : shown === "people" ? value.people : shown in status ? status[shown as Status] : answers[shown as Answer];
  const list = shown === "meetings" ? <Records object="meeting" rows={meetings!.rows} total={meetings!.held} /> : shown === "deals" ? <Records object="deal" rows={deals!.rows} total={deals!.count} /> : shown && <People key={shown} rows={chosen} total={total} />;
  // What the sentence opens is under it; what a line opens is under that line.
  const inLines = shown !== null && (ORDER as string[]).includes(shown);
  const reached = value.people > 0;
  const waiting = status.silent;
  return <>
    <div className="space-y-2">
      <p className="font-display text-2xl leading-snug text-foreground/90" aria-live="polite">
        {reached ? <>In the {period(value)} {who} wrote to or called {part("people", value.people, plural(value.people, "person", "people"))}. {status.answered ? <>{part("answered", status.answered, status.answered.toLocaleString())} answered</> : "Nobody has answered yet"}</> : <>In the {period(value)} nobody was written to or called</>}
        {meetings && <>, {meetings.held ? part("meetings", meetings.held, plural(meetings.held, "meeting")) : "no meetings"} {meetings.held === 1 ? "was" : "were"} held</>}
        {deals && reached && <>, and {deals.count ? part("deals", deals.count, `${deals.more ? "at least " : ""}${deals.count.toLocaleString()} ${dealsOf(deals.count)}`) : `no ${dealsOf(2)}`} opened with them since</>}.
      </p>
      {reached && <p className="text-sm text-muted-foreground">
        {value.judged > 0 && status.answered > 0 && `That is ${value.rate}% of the ${value.judged.toLocaleString()} ${value.judged === 1 ? "person" : "people"} who answered or had time to. `}Everyone counts once, however many emails and calls they got.
      </p>}
      {!inLines && !(shown && (ANSWER_ORDER as string[]).includes(shown)) && list}
    </div>

    {reached && <ul className="divide-y divide-border border border-border text-sm">
      {ORDER.filter((s) => status[s] > 0).map((s) => <li key={s} className="px-3 py-2.5">
        <button type="button" aria-expanded={shown === s} onClick={() => toggle(s)} className="flex w-full items-baseline gap-3 text-left">
          <span className="w-10 shrink-0 text-right text-base tabular-nums">{status[s].toLocaleString()}</span>
          <span className="min-w-0 flex-1"><span className="font-medium">{STATUS[s].label}</span> <span className="text-muted-foreground">{STATUS[s].why}</span></span>
          <ChevronDown className={cn("size-4 shrink-0 self-center text-muted-foreground transition-transform", shown === s && "rotate-180")} />
        </button>
        {s === "answered" && <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 pl-[3.25rem]">
          {ANSWER_ORDER.filter((a) => answers[a] > 0).map((a) => <span key={a}>{part(a, answers[a], `${answers[a].toLocaleString()} ${ANSWER[a]}`)}</span>)}
        </p>}
        {(shown === s || (s === "answered" && shown && (ANSWER_ORDER as string[]).includes(shown))) && <div className="pt-2 sm:pl-[3.25rem]">{list}</div>}
      </li>)}
    </ul>}

    <Unseen value={value} />
    {value.groups.length > 0 && answers.no > 0 && <p className="text-sm text-muted-foreground">Below, someone who said no does not count as an answer.</p>}
    {value.groups.map((g) => <Groups key={g.by} grouped={g} />)}
    {reached && !value.groups.length && status.answered + status.silent > 0 && <p className="text-sm text-muted-foreground">Too few people so far to say where answers come from.</p>}

    {(value.next.people.length > 0 || waiting > 0) && <div className="space-y-3">
      <h2 className="text-base">Who to write to next</h2>
      {value.next.people.length > 0 && <div className="space-y-2 text-sm">
        <p>People nobody has written to yet, with the same job title as someone who answered:</p>
        <ul className="divide-y divide-border border border-border">
          {value.next.people.map((p) => <li key={p.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
            <p className="min-w-0 break-words"><RecordLink object="contact" id={p.id} recordName={p.name} className="font-medium hover:underline">{p.name}</RecordLink><span className="text-muted-foreground"> · {[p.title, p.company].filter(Boolean).join(" · ")}</span></p>
            <Write id={p.id} name={p.name} />
          </li>)}
        </ul>
      </div>}
      {waiting > 0 && shown !== "silent" && <p className="text-sm"><button type="button" className="view-action" onClick={() => setShown("silent")}><Mail className="size-3.5" /> Write again to people who never answered</button></p>}
    </div>}
  </>;
}

/** What the answer can't include, and what to do about it. */
function Unseen({ value }: { value: Outreach }) {
  const said = [
    value.partial && `There is more here than one answer reads, so it starts on ${day(value.from)}.`,
    ...value.unread.map((u) => `Canon ${u.until === null ? `has not read ${u.address || "a mailbox"} since ${day(u.from)}` : `did not read ${u.address || "a mailbox"} from ${day(u.from)} to ${day(u.until)}`}, so replies from then are missing.${u.until === null ? " Its owner can sign in again from Home." : ""}`),
    value.callsHidden && "Your role does not show calls, so only emails and messages are counted.",
    value.meetings && value.meetings.unsaid > 0 && `${plural(value.meetings.unsaid, "past meeting")} ${value.meetings.unsaid === 1 ? "is" : "are"} not counted: nobody has said how ${value.meetings.unsaid === 1 ? "it" : "they"} went. Home asks about them.`,
  ].filter(Boolean);
  return said.length ? <ul className="space-y-1 text-sm text-muted-foreground">{said.map((s) => <li key={String(s)}>{s}</li>)}</ul> : null;
}

const AND = new Intl.ListFormat("en");
const BY: Record<Grouped["by"], { heading: string; best: (labels: string[]) => string }> = {
  title: { heading: "By job title", best: (l) => `${AND.format(l)} titles answer more often than the rest.` },
  industry: { heading: "By industry", best: (l) => `People in ${AND.format(l)} answer more often than the rest.` },
  subject: { heading: "By the first email’s subject", best: (l) => `${AND.format(l.map((s) => `“${s}”`))} ${l.length === 1 ? "gets" : "get"} more answers than the other first emails.` },
};

function Groups({ grouped }: { grouped: Grouped }) {
  const { by, groups, best, verdict } = grouped;
  return <div className="space-y-2 text-sm">
    <h2 className="text-base">{BY[by].heading}</h2>
    <p className={verdict === "best" ? undefined : "text-muted-foreground"}>{verdict === "best" ? BY[by].best(groups.slice(0, best).map((g) => g.label)) : verdict === "early" ? "Too early to tell: too few people in each to compare." : "None clearly gets more answers than the rest yet."}</p>
    <ul className="space-y-2">
      {groups.map((g) => <li key={g.label} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 sm:grid-cols-[14rem_minmax(0,1fr)_7rem]">
        <span className="break-words">{g.label}</span>
        <span className="order-last col-span-2 h-1.5 bg-muted sm:order-none sm:col-span-1" aria-hidden><span className="block h-full bg-primary" style={{ width: `${(g.answered / g.of) * 100}%` }} /></span>
        <span className="text-right tabular-nums text-muted-foreground">{g.answered.toLocaleString()} of {g.of.toLocaleString()}</span>
      </li>)}
    </ul>
  </div>;
}

function People({ rows, total }: { rows: Reached[]; total: number }) {
  const [all, setAll] = useState(false);
  return <div className="space-y-2">
    <ul className="divide-y divide-border border border-border text-sm">
      {(all ? rows : rows.slice(0, FIRST)).map((r) => <li key={r.id} className="flex items-start justify-between gap-3 px-3 py-2.5">
        <div className="min-w-0">
          <p className="break-words"><RecordLink object="contact" id={r.id} recordName={r.name} className="font-medium hover:underline">{r.name}</RecordLink><span className="text-muted-foreground">{[r.title, r.company?.name].filter(Boolean).map((x) => ` · ${x}`)}</span></p>
          <p className="break-words text-muted-foreground">{outcomeWords(r)}</p>
        </div>
        {r.leave || r.status === "failed" ? null : <Write id={r.id} name={r.name} again={r.status !== "answered"} />}
      </li>)}
    </ul>
    <More shown={all ? rows.length : Math.min(FIRST, rows.length)} rows={rows.length} total={total} onAll={() => setAll(true)} />
  </div>;
}

function outcomeWords(r: Reached): string {
  const when = day(r.first) === day(r.last) ? day(r.last) : `${day(r.first)} to ${day(r.last)}`;
  const about = r.subject ? `“${r.subject}”, ${when}` : when;
  const came = r.status === "answered" ? { yes: "Interested or met you", not_now: "Said not now", no: "Said no", other: "Answered" }[r.answer!]
    : r.status === "recent" ? (r.backOn ? `Away until ${dayOf(r.backOn)}` : "Too soon to say")
      : r.status === "unseen" ? `Can’t tell: ${UNSEEN[r.unseen!]}` : r.status === "failed" ? "Email came back or wrong number" : `No answer${r.leave ? ". Leave them: a plan writes next, a colleague heard from them, or they asked for no more" : ""}`;
  return `${came} · ${about}`;
}

const Write = ({ id, name, again = false }: { id: string; name: string; again?: boolean }) =>
  <Link className="view-action shrink-0" href={recordHref("contact", id) + ANSWER_HASH} aria-label={`${again ? "Write again to" : "Write to"} ${name}`}><Mail className="size-3" /> {again ? "Write again" : "Write"}</Link>;

function Records({ object, rows, total }: { object: "meeting" | "deal"; rows: NonNullable<Outreach["deals"]>["rows"]; total: number }) {
  const [all, setAll] = useState(false);
  return <div className="space-y-2">
    {object === "deal" && <p className="text-sm text-muted-foreground">Each opened after the first email or call to someone on it, or at its company when it names nobody. That alone doesn’t show the email or call led to it.</p>}
    <ul className="divide-y divide-border border border-border text-sm">
      {(all ? rows : rows.slice(0, FIRST)).map((r) => <li key={r.id} className="px-3 py-2.5">
        <p className="break-words"><RecordLink object={object} id={r.id} recordName={r.name} className="font-medium hover:underline">{r.name}</RecordLink><span className="text-muted-foreground"> · {day(r.at)}</span></p>
        <p className="break-words text-muted-foreground">{r.people.length ? r.people.map((p, i) => <span key={p.id}>{i > 0 && ", "}<RecordLink object="contact" id={p.id} recordName={p.name} className="hover:underline">{p.name}</RecordLink></span>) : "It names nobody you can see."}</p>
      </li>)}
    </ul>
    <More shown={all ? rows.length : Math.min(FIRST, rows.length)} rows={rows.length} total={total} onAll={() => setAll(true)} />
  </div>;
}

function More({ shown, rows, total, onAll }: { shown: number; rows: number; total: number; onAll: () => void }) {
  if (shown >= total) return null;
  return <p className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
    {shown < rows && <button type="button" className="view-action" onClick={onAll}>Show {rows < total ? "" : "all "}{rows.toLocaleString()}</button>}
    {rows < total && `The latest ${rows.toLocaleString()} of ${total.toLocaleString()} can be listed. A shorter period lists the rest.`}
  </p>;
}
