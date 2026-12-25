"use client";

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
import { calendarFile, googleCalendarUrl, outlookCalendarUrl, type CalendarMeeting } from "@/lib/calendar-event";
import { localDay } from "@/lib/my-tasks";
import { cn } from "@/lib/utils";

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

const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** "Today, 2:00 PM to 2:30 PM", in the viewer's time. */
export function meetingTime(startAt: number, endAt?: number): string {
  const now = new Date();
  const day = (offset: number) => localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset));
  const on = localDay(new Date(startAt));
  const named = on === day(0) ? "Today" : on === day(1) ? "Tomorrow" : on === day(-1) ? "Yesterday"
    : new Date(startAt).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(new Date(startAt).getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  return `${named}, ${clock(startAt)}${endAt ? ` to ${clock(endAt)}` : ""}`;
}

/** Said beside every time a person types: theirs, wherever the buyer is. */
export const TimeZoneNote = () => <span className="basis-full text-xs text-muted-foreground">Your time, {Intl.DateTimeFormat().resolvedOptions().timeZone}</span>;

export type SavedMeeting = {
  id: string; version: number; title: string; startAt: number; endAt: number; location: string | null;
  person: Pick<MeetingPerson, "name" | "email"> | null;
};

type Draft = { start: string; minutes: number; location: string; notes: string; outcome: string; contactId: string | null; dealId: string | null };
const EMPTY: Draft = { start: "", minutes: DEFAULT_MINUTES, location: "", notes: "", outcome: "completed", contactId: null, dealId: null };
type Source = { object: "contact" | "account" | "deal"; id: string };

/**
 * The meeting LogActivity saves about a record: its fields, and what they come to. The person, their company and the
 * open deal are filled in from `source` where Canon knows them (convex/meetings.ts about). While `open` is false nothing is read.
 */
export function useMeetingPlan({ draftKey, source, open, contactId: prefilled, title }: { draftKey: string; source?: Source; open: boolean; contactId?: string; title: string }) {
  const session = useViewerSession();
  const { me, mine } = useViewerSnapshot();
  const [draft, setDraft] = useRecordDraft<Draft>(`${draftKey}-meeting`, EMPTY);
  const [found, setFound] = useState<{ id: string; about: MeetingAbout | null } | null>(null);
  const { object, id } = source ?? {};
  useEffect(() => {
    if (!open || !object || !id) return;
    let live = true;
    void session.run((client) => client.action(api.meetings.about, { object, id }), (about) => { if (live) setFound({ id, about }); }, () => { if (live) setFound({ id, about: null }); });
    return () => { live = false; };
  }, [session, open, object, id]);
  const about = found?.id === id ? found?.about : null;
  const loading = open && Boolean(id) && found?.id !== id;
  const people = about?.people ?? [];
  const contactId = draft.contactId ?? (people.some((p) => p.id === prefilled) ? prefilled : about?.suggested) ?? "";
  const person = people.find((p) => p.id === contactId) ?? null;
  // One open deal is the one it is about; of several, the person says which.
  const dealId = draft.dealId ?? (about?.deals.length === 1 ? about.deals[0].id : "");
  const startAt = draft.start ? new Date(draft.start).getTime() : NaN;
  // Checked when the time is typed: a meeting already begun is one to say how it went.
  const [now, setNow] = useState(() => Date.now());
  const past = startAt <= now;
  const name = title.trim() || (person ? `${person.name} and ${me.name}` : about?.company ? `${about.company.name} and ${me.name}` : "Meeting");
  const set = (next: Partial<Draft>) => setDraft((held) => ({ ...held, ...next }));
  // A field the viewer's role can't set is left out of what is saved.
  const may = (field: string) => mine.objects.meeting?.fields[field] === undefined;

  return {
    draft, set, setStart: (start: string) => { setNow(Date.now()); set({ start }); }, loading, people, person, contactId, company: about?.company ?? null, deals: about?.deals ?? [], dealId, past, may, titleHint: name, object,
    reset: () => setDraft(EMPTY),
    /** What is typed beyond what Canon filled in. */
    typed: Boolean(draft.start || draft.location.trim() || draft.notes.trim()),
    targets: [
      ...(about?.company ? [{ object: "account", id: about.company.id }] : []),
      ...(contactId ? [{ object: "contact", id: contactId }] : []), ...(dealId ? [{ object: "deal", id: dealId }] : []),
    ],
    values: (): Record<string, string | number | null> => ({
      title: name, startAt,
      ...(may("endAt") ? { endAt: startAt + draft.minutes * 60_000 } : {}),
      ...(may("location") && draft.location.trim() ? { location: draft.location.trim() } : {}),
      ...(may("notes") && draft.notes.trim() ? { notes: draft.notes.trim() } : {}),
      ...(may("outcome") ? { outcome: past ? draft.outcome : "scheduled" } : {}),
    }),
    saved: (id: string, version: number): SavedMeeting | null => (past ? null
      : { id, version, title: name, startAt, endAt: startAt + draft.minutes * 60_000, location: draft.location.trim() || null, person }),
  };
}

const label = "grid min-w-0 gap-1 text-xs text-muted-foreground";

/** When, how long, where, with whom and about which deal. The title is LogActivity's own field. */
export function MeetingFields({ plan, fieldClass }: { plan: ReturnType<typeof useMeetingPlan>; fieldClass: string }) {
  const { draft, set, may } = plan;
  const deal = useObjectLabels()("deal")?.label ?? "Deal";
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
        {plan.object === "contact" ? plan.person && <p className="basis-full text-sm">With {plan.person.name}{plan.company && `, ${plan.company.name}`}</p>
          : plan.people.length > 0 && <div className={label}>With
            <SelectField aria-label="Person" value={plan.contactId} onValueChange={(contactId) => set({ contactId })}
              options={[{ value: "", label: "No person" }, ...plan.people.map((p) => ({ value: p.id, label: p.name }))]} />
          </div>}
        {plan.object === "deal" ? null : plan.deals.length > 0 && <div className={label}>About
          <SelectField aria-label={deal} value={plan.dealId} onValueChange={(dealId) => set({ dealId })}
            options={[{ value: "", label: `No ${deal.toLowerCase()}` }, ...plan.deals.map((d) => ({ value: d.id, label: d.name }))]} />
        </div>}
        {may("location") && <label className={cn(label, "flex-1 basis-48")}>Where
          <input aria-label="Location" placeholder="Video link or address" value={draft.location} onChange={(e) => set({ location: e.target.value })} className={cn(fieldClass, "text-foreground")} />
        </label>}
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

/** Put a planned meeting in the person's own calendar, where the invitation is sent from. Canon writes to nobody. */
export function CalendarPanel({ meeting, moved = false, onClose }: { meeting: SavedMeeting; moved?: boolean; onClose?: () => void }) {
  const { me } = useViewerSnapshot();
  const { person } = meeting;
  const event = { ...meeting, guest: person?.email ? { name: person.name, email: person.email } : null };
  const who = person?.name ?? "anyone";

  return (
    <div role="status" className="grid gap-2 border border-border bg-muted/30 p-3 text-sm">
      <div className="flex items-start justify-between gap-2">
        <p className="font-medium">{moved ? "Moved:" : "Planned:"} {meetingTime(meeting.startAt, meeting.endAt)}</p>
        {onClose && <button type="button" aria-label="Close calendar options" className="shrink-0 p-1 text-muted-foreground hover:text-foreground" onClick={onClose}><X className="size-3.5" /></button>}
      </div>
      <p className="text-muted-foreground">
        Canon has not told {who}. {moved ? "Change the event in your calendar, or open it there again, and send the update from there."
          : event.guest ? `Open it in your calendar, check that ${event.guest.email} is a guest, and send the invitation from there.`
          : person ? `Canon has no email address for ${person.name}, so add them as a guest in your calendar.` : "Open it in your calendar and add your guests there."}
      </p>
      <div className="flex flex-wrap gap-2">
        <a className="view-action" href={googleCalendarUrl(event)} target="_blank" rel="noreferrer"><CalendarPlus className="size-3.5" /> Google Calendar</a>
        <a className="view-action" href={outlookCalendarUrl(event)} target="_blank" rel="noreferrer"><CalendarPlus className="size-3.5" /> Outlook</a>
        <button type="button" className="view-action" onClick={() => download(event, me)}>Calendar file (.ics)</button>
      </div>
    </div>
  );
}
