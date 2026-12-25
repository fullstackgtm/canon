"use client";

import { useEffect, useState } from "react";
import { useQuery } from "convex/react";
import { CalendarPlus, Check, RefreshCw } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import type { HomeMeeting, HomeMeetings, MeetingDeal } from "../../../../convex/meetings";
import { LogActivity } from "@/components/crm/log-activity";
import { CalendarPanel, localInput, meetingTime, TimeZoneNote, WENT } from "@/components/crm/meeting-plan";
import { NewDeal } from "@/components/crm/new-deal";
import { tomorrow } from "@/components/crm/signals-ui";
import { dealStagePath } from "@/components/records/deal-stage-path";
import { announceRecordsSaved, RecordLink } from "@/components/records/record-context";
import { useProjectedRead } from "@/components/records/use-projected-read";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useLocalDay } from "@/components/tasks/use-local-day";
import { useTaskWrite } from "@/components/tasks/use-task-write";
import { SelectField } from "@/components/ui/select";
import { formatRelativeTime } from "@/lib/background-activity";
import { localDay } from "@/lib/my-tasks";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import type { ViewerClient } from "@/lib/viewer-session";

/** Meetings shown ahead before "Show more"; today's all show. */
const FIRST = 3;
const NEXT = [{ kind: "task", label: "Follow up", disabled: false }, { kind: "meeting", label: "Plan next meeting", disabled: false }, { kind: "note", label: "Add note", disabled: false }] as const;

const read = (client: ViewerClient): Promise<HomeMeetings | null> => client.action(api.meetings.forHome, {});

type Went = (typeof WENT)[number]["value"];
/** What the person said here, until they are done with what comes next. `meeting` is as it was before. */
type Answer = { meeting: HomeMeeting; went: Went; version: number; movedTo: { startAt: number; endAt: number } | null; open: boolean };

/** The viewer's meetings (convex/meetings.ts): those over that nobody has said anything about, today's and the next ones. Nothing shows while there are none. */
export function Meetings() {
  const { mine } = useViewerSnapshot();
  return mine.objects.meeting?.read ? <OwnMeetings key={mine.scope} /> : null;
}

function OwnMeetings() {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const { value, failed, load } = useProjectedRead(read);
  const write = useTaskWrite();
  const today = useLocalDay();
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answer>>(new Map());
  const [all, setAll] = useState(false);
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

  const open = [...answers.values()].filter((a) => a.open);
  // An answered meeting comes back only as the answer left it.
  const current = (m: HomeMeeting) => { const a = answers.get(m.id); return !a || (!a.open && m.version >= a.version); };
  const ask = value?.ask.filter(current) ?? [];
  const ahead = value?.ahead.filter(current) ?? [];
  const isToday = (m: HomeMeeting) => localDay(new Date(m.startAt)) <= today;
  const shown = all ? ahead : ahead.filter((m, i) => i < FIRST || isToday(m));

  if (!failed && !open.length && !ask.length && !ahead.length) return null;
  const row = (m: HomeMeeting) => <MeetingRow key={m.id} meeting={m} busy={saving} mayAnswer={mayAnswer} onAnswer={(went, movedTo) => answer(m, went, movedTo)} />;
  return (
    <section aria-label="Meetings" className="min-w-0 space-y-4">
      {failed && <div className="flex flex-wrap items-center gap-2 border border-border p-4 text-sm" role="alert">
        Couldn’t load your meetings.
        <button type="button" className="view-action" onClick={() => void load()}><RefreshCw className="size-3" /> Retry</button>
      </div>}
      {(open.length > 0 || ask.length > 0) && <div>
        <h2 className="mb-2 text-sm font-medium">{ask.length ? "How did it go?" : "What comes next"}</h2>
        <ul className="divide-y divide-border border border-border">
          {open.map((a) => <Answered key={a.meeting.id} answer={a} busy={saving} onUndo={() => undo(a)} onDone={() => set(a.meeting.id, { ...a, open: false })} />)}
          {ask.map(row)}
        </ul>
      </div>}
      {ahead.length > 0 && <div>
        <h2 className="mb-2 text-sm font-medium">{ahead.some(isToday) ? "Today’s and next meetings" : "Next meetings"}</h2>
        <ul className="divide-y divide-border border border-border">{shown.map(row)}</ul>
        {ahead.length > shown.length && <button type="button" className="view-action mt-2" onClick={() => setAll(true)}>Show {ahead.length - shown.length} more</button>}
      </div>}
    </section>
  );
}

const webAddress = (location: string) => (/^https?:\/\/\S+$/i.test(location) ? location : null);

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

function MeetingRow({ meeting, busy, mayAnswer, onAnswer }: { meeting: HomeMeeting; busy: boolean; mayAnswer: boolean; onAnswer: (went: Went, movedTo?: Answer["movedTo"]) => void }) {
  const { state, startAt, endAt, person, company, deal, lastSaid, notes, location } = meeting;
  const [calendar, setCalendar] = useState(false);
  const [moving, setMoving] = useState(false);
  const url = location && webAddress(location);
  const history = person ? { object: "contact", id: person.id } : deal ? { object: "deal", id: deal.id } : company ? { object: "account", id: company.id } : null;
  // Before it starts, all there is to say is that it won't be then.
  const choices = WENT.filter((o) => state !== "ahead" || o.value === "rescheduled" || o.value === "canceled");
  const named = `${meeting.title}, ${meetingTime(startAt)}`;
  return (
    <li className="grid gap-2 px-3 py-3 text-sm">
      <div className="min-w-0 space-y-1">
        <p className="break-words">
          <span className="font-medium">{meetingTime(startAt, endAt)}</span>
          {state === "now" && <span className="ml-2 whitespace-nowrap border border-border px-1.5 py-0.5 text-xs">Under way</span>}
          <span className="text-muted-foreground"> · </span><RecordLink object="meeting" id={meeting.id} className="hover:underline">{meeting.title}</RecordLink>
        </p>
        <Who meeting={meeting} />
        {state !== "ask" && notes && <p className="line-clamp-3 whitespace-pre-line break-words">To know: {notes}</p>}
        {state !== "ask" && location && <p className="break-words text-muted-foreground">{url ? <a href={url} target="_blank" rel="noreferrer" className="underline hover:text-foreground">{location}</a> : location}</p>}
        {state !== "ask" && history && <p className="break-words text-xs text-muted-foreground">
          {lastSaid && `Last: ${lastSaid.summary}, ${formatRelativeTime(lastSaid.at)}. `}<RecordLink {...history} className="underline hover:text-foreground">See what was said</RecordLink>
        </p>}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {state === "ahead" && <button type="button" className="view-action" aria-expanded={calendar} onClick={() => { setCalendar(!calendar); setMoving(false); }}><CalendarPlus className="size-3.5" /> Add to calendar</button>}
        {mayAnswer && choices.map(({ value, label }) => value === "rescheduled"
          ? <button key={value} type="button" className="view-action" disabled={busy} aria-expanded={moving} aria-label={`${state === "ahead" ? "Move" : label}: ${named}`} onClick={() => { setMoving(!moving); setCalendar(false); }}>{state === "ahead" ? "Move" : label}</button>
          : <button key={value} type="button" className="view-action" disabled={busy} aria-label={`${state === "ahead" ? "Cancel" : label}: ${named}`} onClick={() => onAnswer(value)}>{state === "ahead" ? "Cancel meeting" : label}</button>)}
      </div>
      {calendar && <CalendarPanel meeting={meeting} onClose={() => setCalendar(false)} />}
      {moving && <MoveForm meeting={meeting} busy={busy} onMove={onAnswer} />}
    </li>
  );
}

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
function Answered({ answer: { meeting, went, version, movedTo }, busy, onUndo, onDone }: { answer: Answer; busy: boolean; onUndo: () => void; onDone: () => void }) {
  const { person, company, deal } = meeting;
  const link = (object: string, record: { id: string } | null) => (record ? [{ object, id: record.id }] : []);
  return (
    <li className="grid gap-2 px-3 py-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <p className="break-words"><span className="font-medium">{movedTo ? "Moved" : SAID[went]}</span><span className="text-muted-foreground"> · {meeting.title}, {meetingTime(meeting.startAt)}</span></p>
          <Who meeting={meeting} />
        </div>
        <div className="flex gap-2">
          <button type="button" className="view-action" disabled={busy} onClick={onUndo}>Undo</button>
          <button type="button" className="view-action" disabled={busy} onClick={onDone}><Check className="size-3" /> Done</button>
        </div>
      </div>
      {movedTo ? <CalendarPanel moved meeting={{ ...meeting, ...movedTo, version }} /> : <>
        {went === "canceled" && <p className="text-muted-foreground">Canon has not told {person?.name ?? "anyone"}. If it is in your calendar, cancel it there too.</p>}
        {went === "completed" && <DealNext meeting={meeting} />}
        <LogActivity targets={[...link("contact", person), ...link("account", company), ...link("deal", deal)]}
          composer={{ draftKey: `meeting:${meeting.id}`, controls: NEXT, due: tomorrow }} />
      </>}
    </li>
  );
}

/** The open deals the meeting can move on, else a new one. */
function DealNext({ meeting: { person, company, deal } }: { meeting: HomeMeeting }) {
  const [asked, setAsked] = useState(0);
  const session = useViewerSession();
  const [deals, setDeals] = useState<readonly MeetingDeal[] | null>(null);
  const [object, id] = deal ? ["deal" as const, deal.id] : person ? ["contact" as const, person.id] : company ? ["account" as const, company.id] : [null, null];
  useEffect(() => {
    if (!object || !id) return;
    let live = true;
    void session.run((client) => client.action(api.meetings.about, { object, id }), (r) => { if (live) setDeals(r.deals); }, () => undefined);
    return () => { live = false; };
  }, [session, object, id, asked]);
  if (object && !deals) return null;
  return deals?.length ? <div className="grid gap-2">{deals.slice(0, 3).map((d) => <DealStage key={d.id} deal={d} />)}</div>
    : <div><NewDeal person={person} company={company} onCreated={() => setAsked(asked + 1)} /></div>;
}

function DealStage({ deal }: { deal: MeetingDeal }) {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const write = useTaskWrite();
  const pipelines = useQuery(api.pipelines.list, {});
  const description = useQuery(api.objects.describe, { object: "deal", includeMethods: false });
  const [now, setNow] = useState({ stage: deal.stage, version: deal.version });
  const [saving, setSaving] = useState(false);
  const steps = pipelines && now.stage ? dealStagePath(pipelines, now.stage).steps : [];
  const inStage = steps.length > 0;
  const editable = Boolean(description?.writable) && !description?.readOnlyFields.includes("stage") && !mine.preview;
  function move(stage: string) {
    setSaving(true);
    void write({ object: "deal", streamId: deal.id as Id<"canonEntities">, expectedVersion: now.version, values: { stage } }, (r) => {
      setSaving(false);
      if (r.status === "invalid") void viewerToast(session).error(r.errors.map((e) => e.message).join("; "));
      else if (r.status === "applied") {
        setNow({ stage, version: r.version });
        announceRecordsSaved(session, [{ shard: r.shard, seq: r.seq }]);
        void viewerToast(session).success(`Moved ${deal.name} to ${steps.find((s) => s.value === stage)?.label ?? stage}`);
      } else void viewerToast(session).error(`${deal.name} changed elsewhere. Open it to move its stage.`);
    }, (cause) => { setSaving(false); void viewerToast(session).error(getErrorMessage(cause)); });
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 break-words"><RecordLink object="deal" id={deal.id} className="underline">{deal.name}</RecordLink>{inStage && " is in"}</span>
      {inStage && now.stage && <SelectField aria-label={`Stage of ${deal.name}`} value={now.stage} disabled={!editable || saving} onValueChange={move}
        options={steps.filter((s) => s.active || s.selected).map((s) => ({ value: s.value, label: s.label }))} />}
    </div>
  );
}
