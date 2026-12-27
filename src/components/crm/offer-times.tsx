"use client";

import { useEffect, useState } from "react";
import { CalendarClock } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { FreeTimes } from "../../../convex/calendarFeedActions";
import { dayIn, leavesTimes, offerLines, TIMES_MAX, timeLine, timesIn, withLink, withTimes, type Offer } from "../../../convex/lib/calendar/offers";
import type { OpenOffer } from "../../../convex/meetingOffers";
import { DEFAULT_MINUTES } from "../../../convex/lib/meetings";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { announceRecordsSaved } from "@/components/records/record-context";
import { lazyPart, PartFailed } from "@/lib/lazy-part";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { useUsualPlace } from "./meeting-place";
import { CalendarPanel, type SavedMeeting } from "./meeting-plan";

/** Its list of time zones would be on every visit to Home otherwise. */
const pickerPart = lazyPart(() => import("./offer-times-picker"));
const here = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export type Picked = { to: string; times: number[]; minutes: number; /** Null: where they always meet. */ location: string | null; /** Where the buyer is, as the person said; null: they don't know; undefined: as Canon can tell. */ theirZone: string | null | undefined };
const nothing = (to: string): Picked => ({ to, times: [], minutes: DEFAULT_MINUTES, location: null, theirZone: undefined });
type Read = { of: string; free: FreeTimes } | { of: string; failed: string };

/**
 * Times to offer in the message being written (docs/calendar-meetings.md, "Offering times"). The picked ones stand in
 * the message as lines of text, kept true to what is picked; the person can move or cut them there. `button` opens the
 * picker, `panel` is it, and `offer` goes along with the send.
 */
export function useOfferTimes({ contactId, name, body, edit, className, disabled }: {
  contactId: string; name: string; body: string; edit: (change: (body: string) => string) => void; className: string; disabled: boolean;
}) {
  const session = useViewerSession();
  const [zone] = useState(here);
  const usual = useUsualPlace();
  const [picked, setPicked] = useState(() => nothing(contactId));
  const [opened, setOpened] = useState<boolean | null>(null);
  const [read, setRead] = useState<Read | null>(null);
  const [round, setRound] = useState(0);
  /** The offer whose lines are in the message now. */
  const [written, setWritten] = useState<Offer | null>(null);
  // The box turned to someone else: the times stand, where the first person is doesn't.
  if (picked.to !== contactId) setPicked({ ...picked, to: contactId, theirZone: undefined });
  const open = opened ?? leavesTimes(body);
  const { minutes, theirZone } = picked;
  const { part, failed: gone } = pickerPart.usePart(open);

  const of = JSON.stringify([contactId, minutes, theirZone === undefined ? "" : theirZone, round]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void session.run((client) => client.action(api.calendarFeedActions.free, { contactId, minutes, zone, ...(theirZone === undefined ? {} : { theirZone }) }),
      (free) => { if (live) setRead({ of, free }); }, (cause) => { if (live) setRead({ of, failed: getErrorMessage(cause) }); });
    return () => { live = false; };
  }, [session, open, contactId, minutes, zone, theirZone, of]);
  // What was read for this person still says where they are while other lengths are read.
  const about = read && "free" in read && (JSON.parse(read.of) as string[])[0] === contactId ? read.free : null;
  const theirs = theirZone === undefined ? about?.theirs?.zone : theirZone ?? undefined;

  const offer: Offer = { times: picked.times, minutes, zone, ...(theirs ? { theirZone: theirs } : {}), location: (picked.location ?? usual).trim() };
  // The lines follow the picks, wherever the change came from.
  if (offerLines(offer) !== (written ? offerLines(written) : "")) {
    setWritten(offer.times.length ? offer : null);
    edit((was) => withTimes(was, offer, written));
  }

  const set = (next: Partial<Picked>) => setPicked((was) => ({ ...was, ...next }));
  const toggle = (at: number) => setPicked((was) => ({ ...was, times: was.times.includes(at) ? was.times.filter((t) => t !== at) : [...was.times, at].sort((a, b) => a - b).slice(0, TIMES_MAX) }));
  return {
    /** Goes with the send: only the times the message still names are kept. */
    offer: timesIn(body, offer).length ? { offer } : {},
    /** A new draft took the place of the message: the times go into it. */
    redrafted: (draft: string) => withTimes(draft, offer, null),
    /** The message went, or was thrown away. */
    clear: () => { setPicked(nothing(contactId)); setWritten(null); setOpened(null); },
    button: <button type="button" className={className} disabled={disabled} aria-expanded={open} onClick={() => setOpened(!open)} onPointerEnter={pickerPart.warm} onFocus={pickerPart.warm} data-testid="offer-times"><CalendarClock className="h-3.5 w-3.5" /> Offer times</button>,
    panel: open && (gone ? <div className="border border-border"><PartFailed name="Offer times" /></div> : !part ? <p className="text-sm text-muted-foreground">Opening your times…</p> : <part.OfferTimesPicker {...{ name, zone, picked, set, toggle, theirs, about, disabled }} onLink={(url) => edit((was) => withLink(was, url))} linked={(url) => body.includes(url)} named={timesIn(body, offer)} loading={read?.of !== of} failed={read && "failed" in read && read.of === of ? read.failed : null} onAgain={() => setRound((n) => n + 1)} />),
  };
}

/**
 * The times offered to someone, where their answer is dealt with: choosing the one they took plans the meeting, and the
 * invitation follows. `onBusy`: what comes after is open, so a list keeps the row in place.
 */
export function OfferedTimes({ to, onBusy }: { to: { person: { id: string; name: string } } | { dealId: string }; onBusy?: (busy: boolean) => void }) {
  const person = "person" in to ? to.person : null;
  const offers = useOptionalQuery(api.meetingOffers.open, "person" in to ? { contactIds: [to.person.id] } : { dealId: to.dealId });
  const { busy, run, session } = useViewerTask();
  const [planned, setPlanned] = useState<SavedMeeting | null>(null);
  const [now] = useState(() => Date.now());
  if (planned) return <CalendarPanel meeting={planned} onClose={() => { setPlanned(null); onBusy?.(false); }} />;
  const ahead = (offers ?? []).flatMap((o) => { const times = o.times.filter((at) => at > now); return times.length ? [{ ...o, times }] : []; });
  if (!ahead.length) return null;
  const take = (offer: OpenOffer, startAt: number) => {
    onBusy?.(true);
    void run((client) => client.action(api.meetingOffers.plan, { offerId: offer._id, startAt }), ({ shard, seq, ...meeting }) => {
      setPlanned(meeting);
      announceRecordsSaved(session, [{ shard, seq }]);
    }, (cause) => { onBusy?.(false); void viewerToast(session).error(getErrorMessage(cause)); });
  };
  return ahead.map((offer) => (
    <div key={offer._id} className="grid gap-2 border border-border bg-muted/30 p-3 text-sm" data-testid="offered-times">
      <p>{offer.unsure ? <>You wrote {person && `${person.name} `}{offer.times.length === 1 ? "this time" : "these times"} on {dayIn(offer.at, offer.zone)}, in a draft or an email your mailbox didn’t confirm. If it went, press</> : <>You offered {person && `${person.name} `}{offer.times.length === 1 ? "this time" : "these times"} on {dayIn(offer.at, offer.zone)}. Press</>} the one they took to plan the meeting.</p>
      <div className="grid gap-1.5 sm:justify-items-start">{offer.times.map((at) => (
        <button key={at} type="button" className="min-h-8 border border-border bg-background px-3 py-1.5 text-left text-xs font-medium hover:bg-muted disabled:opacity-50" disabled={busy} onClick={() => take(offer, at)}>{timeLine(at, offer.minutes, offer.zone, offer.theirZone ?? undefined)}</button>
      ))}</div>
    </div>
  ));
}
