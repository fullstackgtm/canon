"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { CalendarPlus, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { MeetingAbout, MeetingPerson } from "../../../convex/meetings";
import { DEFAULT_MINUTES } from "../../../convex/lib/meetings";
import { useObjectLabels } from "@/components/records/object-labels";
import { useRecordDraft } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { SelectField } from "@/components/ui/select";
import { calendarFile, googleCalendarUrl, outlookCalendarUrl, type CalendarMeeting } from "../../../convex/lib/calendar/file";
import { localDay } from "@/lib/my-tasks";
import { cn } from "@/lib/utils";
import { MeetingInvitation } from "./meeting-invitation";
import { PlaceField, useUsualPlace } from "./meeting-place";
import { meetingTime } from "./meeting-time";
import { InOwnCalendar, useOwnCopy } from "./own-calendar";

export { meetingTime };

const MINUTES = [15, 30, 45, 60, 90, 120];

/** How a meeting went, as a person says it. */
export const WENT = [
  { value: "completed", label: "Happened" }, { value: "no_show", label: "No show" },
  { value: "rescheduled", label: "Moved" }, { value: "canceled", label: "Canceled" },
] as const;

/** An instant as a `datetime-local` input holds it, in the viewer's time. */
export const localInput = (at: number) => {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${localDay(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** Said beside every time a person types: theirs, wherever the buyer is. */
export const TimeZoneNote = () => <span className="basis-full text-xs text-muted-foreground">Your time, {Intl.DateTimeFormat().resolvedOptions().timeZone}</span>;

export type SavedMeeting = {
  id: string; version: number; title: string; startAt: number; endAt: number; location: string | null;
  person: Pick<MeetingPerson, "name" | "email"> | null;
};

type Source = { object: "contact" | "account" | "deal"; id: string };
/** Who and which deal a person picked; null until they do. */
type Chosen = { contactId: string | null; dealId: string | null };

/**
 * Who a call or meeting about `source` was with and the deal it was about, filled in where Canon knows them
 * (convex/meetings.ts about) until the person picks. While `open` is false nothing is read.
 */
export function useWhoAbout({ source, open, contactId: prefilled, dealId: aboutDeal, chosen, may = () => true }: {
  source?: Source; open: boolean; contactId?: string; dealId?: string; chosen: Chosen;
  /** Whether the viewer may set a link of what is saved: a deal they can't set is not offered or filled in. */
  may?: (field: string) => boolean;
}) {
  const session = useViewerSession();
  const [found, setFound] = useState<{ id: string; about: MeetingAbout | null } | null>(null);
  const { object, id } = source ?? {};
  useEffect(() => {
    if (!open || !object || !id) return;
    let live = true;
    void session.run((client) => client.action(api.meetings.about, { object, id }), (about) => { if (live) setFound({ id, about }); }, () => { if (live) setFound({ id, about: null }); });
    return () => { live = false; };
  }, [session, open, object, id]);
  const about = found?.id === id ? found?.about : null;
  const people = about?.people ?? [];
  // A kept draft can name one that is closed, merged or out of sight by now.
  const still = (id: string | null, of: ReadonlyArray<{ id: string }>) => (id === "" || of.some((r) => r.id === id) ? id : null);
  const contactId = still(chosen.contactId, people) ?? (people.some((p) => p.id === prefilled) ? prefilled : about?.suggested) ?? "";
  const picksDeal = may("dealId");
  const openDeals = (picksDeal ? about?.deals : null) ?? [];
  // The deal it is known to be about, though it closed since or the person is not on it.
  const deals = about && picksDeal && aboutDeal && !openDeals.some((d) => d.id === aboutDeal) ? [{ id: aboutDeal, name: "The same as before" }, ...openDeals] : openDeals;
  // One open deal is the one it is about; of several, the person says which.
  const dealId = still(chosen.dealId, deals) ?? (picksDeal ? aboutDeal : null) ?? (deals.length === 1 ? deals[0].id : "");
  const company = about?.company ?? null;
  return {
    object, loading: open && Boolean(id) && found?.id !== id, people, person: people.find((p) => p.id === contactId) ?? null, contactId, company, deals, dealId,
    /** What is picked here and nowhere else: the page's record is not, and nothing is until its people and deals are read. */
    decides: about ? [...(object === "contact" ? [] : ["contact"]), ...(object === "deal" || !picksDeal ? [] : ["deal"])] : [],
    targets: [
      ...(company ? [{ object: "account", id: company.id }] : []),
      ...(contactId ? [{ object: "contact", id: contactId }] : []), ...(dealId ? [{ object: "deal", id: dealId }] : []),
    ],
  };
}

type Draft = Chosen & { start: string; minutes: number; /** Null: where they always meet. */ location: string | null; notes: string; outcome: string };
const EMPTY: Draft = { start: "", minutes: DEFAULT_MINUTES, location: null, notes: "", outcome: "completed", contactId: null, dealId: null };

/** The meeting LogActivity saves about a record: its fields, and what they come to. */
export function useMeetingPlan({ draftKey, source, open, contactId, dealId, title }: { draftKey: string; source?: Source; open: boolean; contactId?: string; dealId?: string; title: string }) {
  const { me, mine } = useViewerSnapshot();
  const [draft, setDraft] = useRecordDraft<Draft>(`${draftKey}-meeting`, EMPTY);
  // A field the viewer's role can't set is left out of what is saved.
  const may = (field: string) => mine.objects.meeting?.fields[field] === undefined;
  const usual = useUsualPlace(), place = (draft.location ?? usual).trim();
  const who = useWhoAbout({ source, open, contactId, dealId, chosen: draft, may });
  const { person } = who;
  const startAt = draft.start ? new Date(draft.start).getTime() : NaN;
  // Checked when the time is typed: a meeting already begun is one to say how it went.
  const [now, setNow] = useState(() => Date.now());
  const past = startAt <= now;
  const name = title.trim() || (person ? `${person.name} and ${me.name}` : who.company ? `${who.company.name} and ${me.name}` : "Meeting");
  const set = (next: Partial<Draft>) => setDraft((held) => ({ ...held, ...next }));

  return {
    draft, set, setStart: (start: string) => { setNow(Date.now()); set({ start }); }, who, loading: who.loading, past, may, titleHint: name,
    reset: () => setDraft(EMPTY),
    /** What is typed beyond what Canon filled in. */
    typed: Boolean(draft.start || draft.location?.trim() || draft.notes.trim()),
    targets: who.targets,
    values: (): Record<string, string | number | null> => ({
      title: name, startAt,
      ...(may("endAt") ? { endAt: startAt + draft.minutes * 60_000 } : {}),
      // Said also when it is empty: left out, it would be where they always meet.
      ...(may("location") && (!past || place) ? { location: place || null } : {}),
      ...(may("notes") && draft.notes.trim() ? { notes: draft.notes.trim() } : {}),
      ...(may("outcome") ? { outcome: past ? draft.outcome : "scheduled" } : {}),
    }),
    saved: (id: string, version: number): SavedMeeting | null => (past ? null
      : { id, version, title: name, startAt, endAt: startAt + draft.minutes * 60_000, location: (may("location") && place) || null, person }),
  };
}

const label = "grid min-w-0 gap-1 text-xs text-muted-foreground";

/** Who it is with and the deal it is about, beside the caller's other fields. */
export function WhoFields({ who, set }: { who: ReturnType<typeof useWhoAbout>; set: (next: Partial<Chosen>) => void }) {
  const deal = useObjectLabels()("deal")?.label ?? "Deal";
  return <>
    {who.object === "contact" ? who.person && <p className="basis-full text-sm">With {who.person.name}{who.company && `, ${who.company.name}`}</p>
      : who.people.length > 0 && <div className={label}>With
        <SelectField aria-label="Person" value={who.contactId} onValueChange={(contactId) => set({ contactId })}
          options={[{ value: "", label: "No person" }, ...who.people.map((p) => ({ value: p.id, label: p.name }))]} />
      </div>}
    {who.object === "deal" ? null : who.deals.length > 0 && <div className={label}>About
      <SelectField aria-label={deal} value={who.dealId} onValueChange={(dealId) => set({ dealId })}
        options={[{ value: "", label: `No ${deal.toLowerCase()}` }, ...who.deals.map((d) => ({ value: d.id, label: d.name }))]} />
    </div>}
  </>;
}

/** When, how long, where, with whom and about which deal. The title is LogActivity's own field. */
export function MeetingFields({ plan, fieldClass }: { plan: ReturnType<typeof useMeetingPlan>; fieldClass: string }) {
  const { draft, set, may } = plan;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-start gap-2">
        <label className={label}>Starts
          <input type="datetime-local" aria-label="Start time" required value={draft.start} onChange={(e) => plan.setStart(e.target.value)} className={cn(fieldClass, "w-auto text-foreground")} />
        </label>
        {may("endAt") && <div className={label}>Lasts
          <SelectField aria-label="Length" value={String(draft.minutes)} onValueChange={(v) => set({ minutes: Number(v) })} options={MINUTES.map((m) => ({ value: String(m), label: `${m} minutes` }))} />
        </div>}
        {plan.past && may("outcome") && <div className={label}>How it went
          <SelectField aria-label="How it went" value={draft.outcome} onValueChange={(outcome) => set({ outcome })} options={WENT.map((o) => ({ ...o }))} />
        </div>}
        <TimeZoneNote />
      </div>
      <div className="flex flex-wrap items-start gap-2">
        <WhoFields who={plan.who} set={set} />
        {may("location") && <PlaceField className={cn(label, "flex-1 basis-48")} label="Where" value={draft.location} who={plan.past ? null : plan.who.person?.name ?? "whoever you meet"} onChange={(location) => set({ location })} fieldClass={cn(fieldClass, "text-foreground")} />}
      </div>
      {may("notes") && <label className={label}>Notes, not put in the invitation
        <textarea aria-label="Notes" rows={2} value={draft.notes} onChange={(e) => set({ notes: e.target.value })} className={cn(fieldClass, "text-foreground")} />
      </label>}
    </div>
  );
}

function download(event: CalendarMeeting, organizer: { name: string; email: string }) {
  const url = URL.createObjectURL(new Blob([calendarFile(event, organizer, Date.now())], { type: "text/calendar;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "meeting.ics";
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** A calendar's own page for the meeting, and its file. */
function CalendarLinks({ event, links = true, file = true, onOpen }: { event: CalendarMeeting; /** These make an event of their own. */ links?: boolean; file?: boolean; onOpen?: () => void }) {
  const { me } = useViewerSnapshot();
  return (
    <div className="flex flex-wrap gap-2">
      {links && <>
        <a className="view-action" href={googleCalendarUrl(event)} target="_blank" rel="noreferrer" onClick={onOpen}><CalendarPlus className="size-3.5" /> Google Calendar</a>
        <a className="view-action" href={outlookCalendarUrl(event)} target="_blank" rel="noreferrer" onClick={onOpen}><CalendarPlus className="size-3.5" /> Outlook</a>
      </>}
      {file && <button type="button" className="view-action" onClick={() => download(event, me)}>Calendar file (.ics)</button>}
    </div>
  );
}

/**
 * A planned or moved meeting in both calendars: the other person's by an email from the linked mailbox, the viewer's own by one Canon
 * sends them. Without a mailbox the invitation goes from the viewer's calendar, as an event of its own that takes the place of Canon's.
 */
export function CalendarPanel({ meeting, moved = false, onClose }: { meeting: SavedMeeting; moved?: boolean; onClose?: () => void }) {
  const { person } = meeting;
  const event = { ...meeting, guest: person?.email ? { name: person.name, email: person.email } : null };
  const who = person?.name ?? "anyone";
  const session = useViewerSession();
  const own = useOwnCopy(meeting.id);
  const copied = own !== undefined && own.state !== "none" && own.state !== "off" && own.state !== "failed";
  const takeOver = () => { if (copied && event.guest) void session.run((client) => client.mutation(api.ownCalendar.release, { meetingId: meeting.id }), () => {}, () => {}); };

  return (
    <div role="status" className="grid gap-2 border border-border bg-muted/30 p-3 text-sm">
      <div className="flex items-start justify-between gap-2">
        <p className="font-medium">{moved ? "Moved:" : "Planned:"} {meetingTime(meeting.startAt, meeting.endAt)}</p>
        {onClose && <button type="button" aria-label="Close calendar options" className="shrink-0 p-1 text-muted-foreground hover:text-foreground" onClick={onClose}><X className="size-3.5" /></button>}
      </div>
      <MeetingInvitation key={`${meeting.id} ${meeting.version}`} meetingId={meeting.id} name={who} otherwise={<>
        <p className="text-muted-foreground">
          Canon has not told {who}. {moved ? "Change the event in your calendar, or open it there again, and send the update from there."
            : event.guest ? `Open it in your calendar, check that ${event.guest.email} is a guest, and send the invitation from there.`
            : person ? `Canon has no email address for ${person.name}, so add them as a guest in your calendar.` : "Open it in your calendar and add your guests there."}
        </p>
        {event.guest && !moved && <p className="text-muted-foreground"><Link className="underline hover:text-foreground" href="/dashboard/integrations/gmail">Link your mailbox</Link> and Canon can send the invitation, its changes and its cancellation when you press it.{copied && " Or invite from your calendar: that makes an event of its own, so Canon takes the one it sent you out."}</p>}
        {(!copied || (event.guest && !moved)) && <CalendarLinks event={event} file={!copied} onOpen={takeOver} />}
        {(event.guest || copied) && <div className="border-t border-border pt-3"><InOwnCalendar meetingId={meeting.id} /></div>}
      </>}>
        {/* No guest: a calendar would send them a second invitation. */}
        <div className="border-t border-border pt-3"><InOwnCalendar meetingId={meeting.id}><CalendarLinks event={{ ...event, guest: null }} links={!copied} /></InOwnCalendar></div>
      </MeetingInvitation>
    </div>
  );
}
