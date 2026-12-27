"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { CalendarPlus, Check, ClipboardList, Video } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { joinLink } from "../../../../convex/lib/calendar/ownCopy";
import { meetingsOn } from "../../../../convex/lib/homeOrder";
import type { HomeMeeting, HomeMeetings } from "../../../../convex/meetings";
import { BringCall } from "@/components/crm/bring-call";
import { MeetingBriefPart } from "@/components/crm/meeting-brief-part";
import { DealNext } from "@/components/crm/what-next";
import { LogActivity, NEXT_STEPS } from "@/components/crm/log-activity";
import { WriteTo } from "@/components/crm/write-to";
import { MeetingInvitation } from "@/components/crm/meeting-invitation";
import { InOwnCalendar, OutOfOwnCalendar } from "@/components/crm/own-calendar";
import { CalendarPanel, localInput, meetingTime, TimeZoneNote, WENT } from "@/components/crm/meeting-plan";
import { announceRecordsSaved, RecordLink } from "@/components/records/record-context";
import { useProjectedRead } from "@/components/records/use-projected-read";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useLocalDay } from "@/components/tasks/use-local-day";
import { useTaskWrite } from "@/components/tasks/use-task-write";
import { formatRelativeTime } from "@/lib/background-activity";
import { localDay, tomorrow } from "@/lib/my-tasks";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { cn, getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import type { ViewerClient } from "@/lib/viewer-session";

/** Later meetings shown before "Show more". */
const FIRST = 3;

const read = (client: ViewerClient): Promise<HomeMeetings | null> => client.action(api.meetings.forHome, {});

type Went = (typeof WENT)[number]["value"];
/** What the person said here, until they are done with what comes next. `meeting` is as it was before. */
type Answer = { meeting: HomeMeeting; went: Went; version: number; movedTo: { startAt: number; endAt: number } | null; open: boolean };

/**
 * The viewer's meetings (convex/meetings.ts), split as Home lists them: today's and those over that nobody has said
 * anything about, which Today numbers among the rest, and the later ones. One answered here stays in place until the
 * person is done with what comes next.
 */
export function useMeetings() {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const { value, failed, load } = useProjectedRead(read);
  const write = useTaskWrite();
  const today = useLocalDay();
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answer>>(new Map());
  const [saving, setSaving] = useState(false);
  // A meeting starts, and ends, while the page is open.
  useEffect(() => {
    const timer = window.setInterval(() => void load(), 5 * 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const { preview, objects: { meeting: rules } } = mine;
  const mayAnswer = !preview && Boolean(rules?.edit) && !rules?.fields.outcome;
  const set = (id: string, answer: Answer | null) => setAnswers((held) => { const next = new Map(held); if (answer) next.set(id, answer); else next.delete(id); return next; });

  /** Save an answer on the meeting itself, or take one back. */
  async function save(meeting: HomeMeeting, version: number, values: Record<string, string | number>, then: (version: number) => void) {
    if (saving) return;
    setSaving(true);
    await write({ object: "meeting", streamId: meeting.id as Id<"canonEntities">, expectedVersion: version, values }, (r) => {
      setSaving(false);
      if (r.status === "invalid") return void viewerToast(session).error(r.errors.map((e) => e.message).join("; "));
      if (r.status === "applied") {
        then(r.version);
        announceRecordsSaved(session, [{ shard: r.shard, seq: r.seq }]);
      } else if (r.status === "unchanged") then(r.version);
      else if (r.status === "proposed") void viewerToast(session).success("Meeting change proposed for review");
      else {
        void viewerToast(session).error("That meeting changed elsewhere. Reloaded.");
        void load();
      }
    }, (cause) => { setSaving(false); void viewerToast(session).error(getErrorMessage(cause)); });
  }

  const answer = (meeting: HomeMeeting, went: Went, movedTo: Answer["movedTo"] = null) => void save(meeting, meeting.version,
    movedTo ? { ...movedTo, outcome: "scheduled" } : { outcome: went }, (version) => set(meeting.id, { meeting, went, version, movedTo, open: true }));
  const undo = ({ meeting, version, movedTo }: Answer) => void save(meeting, version,
    { outcome: "scheduled", ...(movedTo ? { startAt: meeting.startAt, endAt: meeting.endAt } : {}) }, (next) => set(meeting.id, { ...answers.get(meeting.id)!, version: next, open: false }));

  // An answered meeting comes back only as the answer left it.
  const current = (m: HomeMeeting) => { const a = answers.get(m.id); return !a || (!a.open && m.version >= a.version); };
  const answered = [...answers.values()].flatMap((a) => (a.open ? [a.meeting] : []));
  const lists = meetingsOn({
    ask: [...value?.ask.filter(current) ?? [], ...answered.filter((m) => m.state === "ask")].sort((a, b) => b.startAt - a.startAt),
    ahead: [...value?.ahead.filter(current) ?? [], ...answered.filter((m) => m.state !== "ask")].sort((a, b) => a.startAt - b.startAt),
  }, today, (at) => localDay(new Date(at)));
  return {
    // One just called off here shows what to tell them in its own row.
    lists, untold: value?.untold.filter((m) => !answers.get(m.id)?.open) ?? [], failed, reload: () => load(), ready: value !== undefined || failed,
    say: {
      busy: saving, mayAnswer, answerTo: (m: HomeMeeting) => { const a = answers.get(m.id); return a?.open ? a : undefined; },
      onAnswer: answer, onUndo: undo, onDone: (a: Answer) => set(a.meeting.id, { ...a, open: false }),
    },
  };
}
/** What saying how a meeting went takes, for every place one is listed. */
export type SayHow = ReturnType<typeof useMeetings>["say"];

/** The meetings after today, and the ones in their calendar that name nobody. Nothing shows while there are none. */
export function NextMeetings({ meetings, untold, say }: { meetings: readonly HomeMeeting[]; untold: readonly HomeMeeting[]; say: SayHow }) {
  const { mine: { preview } } = useViewerSnapshot();
  const [all, setAll] = useState(false);
  const found = useOptionalQuery(api.calendarFeeds.mine, {})?.calendar?.unnamed ?? 0;
  const unnamed = preview ? 0 : found;
  if (!meetings.length && !unnamed && !untold.length) return null;
  const shown = all ? meetings : meetings.slice(0, FIRST);
  return (
    <section aria-label="Next meetings" className="min-w-0">
      <h2 className="mb-2 text-sm font-medium">Next meetings</h2>
      {untold.length > 0 && <Untold meetings={untold} />}
      {shown.length > 0 && <ul className="divide-y divide-border border border-border">{shown.map((m) => <li key={m.id} className="px-3 py-3 text-sm"><MeetingBody meeting={m} say={say} /></li>)}</ul>}
      {meetings.length > shown.length && <button type="button" className="view-action mt-2" onClick={() => setAll(true)}>Show {meetings.length - shown.length} more</button>}
      {unnamed > 0 && <p className={cn("text-sm text-muted-foreground", shown.length > 0 && "mt-2")}>
        Your calendar has {unnamed} {unnamed === 1 ? "meeting that doesn’t" : "meetings that don’t"} say who {unnamed === 1 ? "it is" : "they are"} with. <Link href="/dashboard/integrations/calendar" className="underline hover:text-foreground">Say who</Link>
      </p>}
    </section>
  );
}

/** Telling whoever still has a meeting that was called off. Without an invitation from Canon there is nobody Canon can tell. */
const CalledOff = ({ id, version, name }: { id: string; version: number; name: string }) => (
  <MeetingInvitation key={version} meetingId={id} name={name} otherwise={<><p className="text-muted-foreground">Canon has not told {name}.</p><OutOfOwnCalendar meetingId={id} /></>}>
    <OutOfOwnCalendar meetingId={id} />
  </MeetingInvitation>
);

/** Meetings called off here that the other person still has: they come up until the cancellation went. */
function Untold({ meetings }: { meetings: readonly HomeMeeting[] }) {
  const [open, setOpen] = useState<string | null>(null);
  return <ul aria-label="Called off, and not told yet" className="mb-2 divide-y divide-border border border-border">{meetings.map((m) => <li key={m.id} className="grid gap-2 px-3 py-3 text-sm">
    <p className="break-words">{m.told.unsure ? <>Your mailbox didn’t confirm the last email about {meetingTime(m.startAt)}.</> : <>You called off {meetingTime(m.startAt)}, and {m.person?.name ?? "the other person"} still has it in their calendar.</>}<span className="text-muted-foreground"> · </span><RecordLink object="meeting" id={m.id} className="hover:underline">{m.title}</RecordLink></p>
    <div><button type="button" className="view-action" aria-expanded={open === m.id} onClick={() => setOpen(open === m.id ? null : m.id)}>{m.told.unsure ? "Say if it went" : `Tell ${m.person?.name ?? "them"}`}</button></div>
    {open === m.id && <CalledOff id={m.id} version={m.version} name={m.person?.name ?? "anyone"} />}
  </li>)}</ul>;
}

/** Who it is with and what it is about, each a link to its record. */
function Who({ meeting: { person, company, deal } }: { meeting: HomeMeeting }) {
  const parts = [
    person && <RecordLink key="person" object="contact" id={person.id} className="font-medium hover:underline">{person.name}</RecordLink>,
    person?.title && <span key="title" className="text-muted-foreground">{person.title}</span>,
    company && <RecordLink key="company" object="account" id={company.id} className="hover:underline">{company.name}</RecordLink>,
    deal && <RecordLink key="deal" object="deal" id={deal.id} className="underline hover:text-foreground">{deal.name}</RecordLink>,
  ].filter(Boolean);
  return parts.length > 0 && <p className="break-words">{parts.map((part, i) => <span key={i}>{i > 0 && <span className="text-muted-foreground"> · </span>}{part}</span>)}</p>;
}

/** One meeting: when, who with, what to know, and what to say of it. `inRow`: it stands in a buyer's row that says who they are. */
export function MeetingBody({ meeting, say, inRow = false, onBusy }: { meeting: HomeMeeting; say: SayHow; inRow?: boolean; onBusy?: (open: boolean) => void }) {
  const answer = say.answerTo(meeting);
  return answer ? <Answered answer={answer} busy={say.busy} inRow={inRow} onBusy={onBusy} onUndo={() => say.onUndo(answer)} onDone={() => say.onDone(answer)} />
    : <Asked meeting={meeting} busy={say.busy} mayAnswer={say.mayAnswer} inRow={inRow} onBusy={onBusy} onAnswer={(went, movedTo) => say.onAnswer(meeting, went, movedTo)} />;
}

function Asked({ meeting, busy, mayAnswer, inRow, onBusy, onAnswer }: { meeting: HomeMeeting; busy: boolean; mayAnswer: boolean; inRow: boolean; onBusy?: (open: boolean) => void; onAnswer: (went: Went, movedTo?: Answer["movedTo"]) => void }) {
  const { state, startAt, endAt, person, company, deal, lastSaid, notes, location, told, calendar: fromCalendar } = meeting;
  const [calendar, setCalendar] = useState(false);
  const [moving, setMoving] = useState(false);
  const [preparing, setPreparing] = useState(false);
  /** Opened once, it is only hidden after: what someone typed is still there. */
  const [opened, setOpened] = useState(false);
  // Someone may be writing in it: the list keeps this row where it is.
  const tell = useRef(onBusy);
  useEffect(() => { tell.current = onBusy; });
  useEffect(() => {
    if (!preparing) return;
    tell.current?.(true);
    return () => { tell.current?.(false); };
  }, [preparing]);
  const tells = told.mayTell && told.due !== null && (told.due === "cancel" || Boolean(person));
  const url = joinLink(location);
  // The way in is wanted on the day itself.
  const join = url && (state === "now" || (state === "ahead" && localDay(new Date(startAt)) === localDay(new Date()))) ? url : null;
  const history = person ? { object: "contact", id: person.id } : deal ? { object: "deal", id: deal.id } : company ? { object: "account", id: company.id } : null;
  // Before it starts, all there is to say is that it won't be then.
  const choices = WENT.filter((o) => state !== "ahead" || (!fromCalendar && (o.value === "rescheduled" || o.value === "canceled")));
  const named = `${meeting.title}, ${meetingTime(startAt)}`;
  return (
    <div className="grid min-w-0 gap-2">
      <div className="min-w-0 space-y-1">
        {!inRow && <Who meeting={meeting} />}
        <p className="break-words">
          {state === "ask" ? "How did it go? " : ""}<span className="font-medium">{state === "ask" ? "" : "Meeting "}{meetingTime(startAt, endAt)}</span>
          {state === "now" && <span className="ml-2 whitespace-nowrap border border-border px-1.5 py-0.5 text-xs">Under way</span>}
          <span className="text-muted-foreground"> · </span><RecordLink object="meeting" id={meeting.id} className="hover:underline">{meeting.title}</RecordLink>
        </p>
        {!preparing && <ToKnow notes={notes} />}
        {state !== "ask" && location && <p className="break-words text-muted-foreground">{url === location ? <a href={url} target="_blank" rel="noreferrer" className="underline hover:text-foreground">{location}</a> : location}</p>}
        {state === "ahead" && person && (told.held || told.unsure) && <p className="break-words">{told.unsure ? `Your mailbox didn’t confirm the last email about this to ${person.name}.`
          : told.due === "update" ? `${person.name} still has it as it was before it changed.` : told.accepted ? `${person.name} accepted the invitation.` : `${person.name} has the invitation.`}</p>}
        {state === "ahead" && meeting.booked && !told.held && !told.unsure && <p className="break-words" data-testid="booked">{person ? `${person.name} booked this from your link and got a calendar file.`
          : "Booked from your link. Canon didn’t put a person on it: the note says who booked. Say who under Get ready, and you can invite them. If they aren’t in Canon yet, add them first."}</p>}
        {state === "ahead" && !fromCalendar && !calendar && <InOwnCalendar meetingId={meeting.id} />}
        {state !== "ask" && history && <p className="break-words text-xs text-muted-foreground">
          {lastSaid && `Last message: ${lastSaid.summary}, ${formatRelativeTime(lastSaid.at)}. `}<RecordLink {...history} className="underline hover:text-foreground">See what was said</RecordLink>
        </p>}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {join && <a className="view-action view-action-primary" href={join} target="_blank" rel="noreferrer" aria-label={`Join: ${named}`}><Video className="size-3.5" /> Join</a>}
        {(state !== "ask" || opened) && <button type="button" className="view-action" aria-expanded={preparing} aria-label={`${preparing ? "Close" : "Get ready"}: ${named}`} onClick={() => { setPreparing(!preparing); setOpened(true); }}><ClipboardList className="size-3.5" /> {preparing ? "Close" : "Get ready"}</button>}
        {state === "ahead" && (!fromCalendar || told.due !== null || told.unsure) && <button type="button" className={cn("view-action", tells && "view-action-primary")} aria-expanded={calendar} onClick={() => { setCalendar(!calendar); setMoving(false); }}><CalendarPlus className="size-3.5" /> {told.unsure ? "Say if it went" : !tells ? (told.held ? "Invitation" : person ? `Invite ${person.name}` : "Calendar") : told.due === "cancel" ? "Tell who had it before" : told.due === "update" ? `Tell ${person!.name} of the change` : `Invite ${person!.name}`}</button>}
        {mayAnswer && choices.map(({ value, label }) => value === "rescheduled"
          ? <button key={value} type="button" className="view-action" disabled={busy} aria-expanded={moving} aria-label={`${state === "ahead" ? "Move" : label}: ${named}`} onClick={() => { setMoving(!moving); setCalendar(false); }}>{state === "ahead" ? "Move" : label}</button>
          : <button key={value} type="button" className="view-action" disabled={busy} aria-label={`${state === "ahead" ? "Cancel" : label}: ${named}`} onClick={() => onAnswer(value)}>{state === "ahead" ? "Cancel meeting" : label}</button>)}
        {state !== "ahead" && <BringCall about={{ object: "meeting", id: meeting.id }} named={named} />}
      </div>
      {state === "ahead" && fromCalendar && <p className="text-xs text-muted-foreground">From your calendar. Move or cancel it there.</p>}
      {calendar && <CalendarPanel meeting={meeting} onClose={() => setCalendar(false)} />}
      {moving && <MoveForm meeting={meeting} busy={busy} onMove={onAnswer} />}
      {/* It stays open when the meeting ends: someone may be writing in it. */}
      {opened && <div hidden={!preparing}><MeetingBriefPart id={meeting.id} /></div>}
    </div>
  );
}

/** What someone wrote down for the meeting: there before it, during it, and when Canon asks how it went. */
const ToKnow = ({ notes }: { notes: string | null }) => notes && <p className="line-clamp-6 whitespace-pre-line break-words">To know: {notes}</p>;

function MoveForm({ meeting, busy, onMove }: { meeting: HomeMeeting; busy: boolean; onMove: (went: Went, movedTo?: Answer["movedTo"]) => void }) {
  const [start, setStart] = useState("");
  const [min] = useState(() => localInput(Date.now()));
  return (
    <form className="flex flex-wrap items-end gap-2 border border-border p-3" onSubmit={(event) => {
      event.preventDefault();
      const startAt = new Date(start).getTime();
      onMove("rescheduled", { startAt, endAt: startAt + meeting.endAt - meeting.startAt });
    }}>
      <label className="grid gap-1 text-xs text-muted-foreground">New time
        <input type="datetime-local" required min={min} value={start} onChange={(e) => setStart(e.target.value)} className="border border-border bg-background px-2 py-1 text-sm text-foreground" />
      </label>
      <button type="submit" className="view-action" disabled={busy}>Save new time</button>
      <button type="button" className="view-action" disabled={busy} onClick={() => onMove("rescheduled")}>No new time yet</button>
      <TimeZoneNote />
    </form>
  );
}

const SAID: Record<Went, string> = { completed: "Happened", no_show: "They didn’t come", rescheduled: "Moved, with no new time yet", canceled: "Canceled" };

/** After an answer: the deal it leads to, and the next follow-up. */
function Answered({ answer: { meeting, went, version, movedTo }, busy, inRow, onBusy, onUndo, onDone }: { answer: Answer; busy: boolean; inRow: boolean; onBusy?: (open: boolean) => void; onUndo: () => void; onDone: () => void }) {
  const { person, company, deal } = meeting;
  const link = (object: string, record: { id: string } | null) => (record ? [{ object, id: record.id }] : []);
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <p className="break-words"><span className="font-medium">{movedTo ? "Moved" : SAID[went]}</span><span className="text-muted-foreground"> · {meeting.title}, {meetingTime(meeting.startAt)}</span></p>
          {!inRow && <Who meeting={meeting} />}
          {went === "completed" && <ToKnow notes={meeting.notes} />}
        </div>
        <div className="flex gap-2">
          <button type="button" className="view-action" disabled={busy} onClick={onUndo}>Undo</button>
          <button type="button" className="view-action" disabled={busy} onClick={onDone}><Check className="size-3" /> Done</button>
        </div>
      </div>
      {movedTo ? <CalendarPanel moved meeting={{ ...meeting, ...movedTo, version }} /> : <>
        {(went === "canceled" || (went === "rescheduled" && meeting.state !== "ask")) && <CalledOff id={meeting.id} version={version} name={person?.name ?? "anyone"} />}
        {went === "completed" && <DealNext {...{ person, company, deal }} />}
        {went === "completed" && <div className="flex flex-wrap gap-2">{person && <WriteTo person={person} dealId={deal?.id} about={meeting.id} />}<BringCall about={{ object: "meeting", id: meeting.id }} named={meeting.title} /></div>}
        <LogActivity onBusy={onBusy} targets={[...link("contact", person), ...link("account", company), ...link("deal", deal)]}
          composer={{ draftKey: `meeting:${meeting.id}`, controls: NEXT_STEPS, due: tomorrow }} />
      </>}
    </div>
  );
}
