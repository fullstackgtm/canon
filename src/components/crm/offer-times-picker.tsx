"use client";

import { useMemo, useState } from "react";
import { Link as LinkIcon, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { FreeTimes } from "../../../convex/calendarFeedActions";
import { cityOf, clockIn, dayIn, OFFER_MINUTES, TIMES_MAX, timeLine } from "../../../convex/lib/calendar/offers";
import { SelectField } from "@/components/ui/select";
import { SearchableSelectField } from "@/components/ui/searchable-select";
import { useOrigin } from "@/hooks/use-origin";
import { timezoneOptions } from "@/lib/timezones";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { localInput } from "./meeting-plan";
import type { Picked } from "./offer-times";

/** Days of suggestions shown before "More days". */
const FIRST_DAYS = 4;
/** Picks stand on their own line on a phone, so a thumb hits one. */
const chip = "border border-border px-2.5 py-1.5 text-xs hover:bg-muted disabled:opacity-50 aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground";
const field = "border border-input bg-background px-2 py-1.5 text-sm text-foreground";
const label = "grid min-w-0 gap-1 text-xs text-muted-foreground";

/** What "Offer times" opens (offer-times.tsx), downloaded when it does. */
export function OfferTimesPicker({ name, zone, picked, named, set, toggle, theirs, about, loading, failed, disabled, onAgain, onLink, linked }: {
  name: string; zone: string; picked: Picked; /** The picked times whose line still stands in the message. */ named: readonly number[]; set: (next: Partial<Picked>) => void; toggle: (at: number) => void; theirs: string | undefined;
  about: FreeTimes | null; loading: boolean; failed: string | null; disabled: boolean; onAgain: () => void;
  /** Put this address in the message. */ onLink: (url: string) => void; linked: (url: string) => boolean;
}) {
  const [own, setOwn] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [min] = useState(() => localInput(Date.now()));
  const zones = useMemo(() => [{ value: "", label: "Not known" }, ...timezoneOptions(theirs ?? "")], [theirs]);
  const { times, minutes, location, theirZone } = picked;
  const full = times.length >= TIMES_MAX;
  const calendar = about?.calendar;
  const days = new Map<string, number[]>();
  if (calendar?.state === "read") for (const at of calendar.times) { const day = dayIn(at, zone); days.set(day, [...(days.get(day) ?? []), at]); }
  const shown = all ? [...days] : [...days].slice(0, FIRST_DAYS);
  const differs = theirs !== undefined && theirs !== zone;

  function add() {
    const at = new Date(own).getTime();
    if (Number.isNaN(at)) return setProblem("Give a day and a time.");
    if (at <= Date.now()) return setProblem("That time has passed.");
    setProblem(null);
    if (!times.includes(at)) toggle(at);
    setOwn("");
  }

  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-3 border border-border bg-muted/30 p-3 text-sm" data-testid="offer-times-panel">
      <legend className="sr-only">Times to offer {name}</legend>
      {times.length > 0 ? <div className="grid gap-1">
        <p className="text-xs text-muted-foreground">In your message. Two or three is enough.</p>
        <ul className="grid gap-1">{times.map((at) => { const words = timeLine(at, minutes, zone, theirs); return (
          <li key={at} className="flex items-start justify-between gap-2 border border-border bg-background px-2 py-1.5">
            <span className="min-w-0 break-words">{words}{!named.includes(at) && <span className="text-muted-foreground"> (you changed this line, so Canon won’t offer it back when they answer)</span>}</span>
            <button type="button" aria-label={`Take out ${words}`} className="shrink-0 p-1 text-muted-foreground hover:text-foreground" onClick={() => toggle(at)}><X className="size-3.5" /></button>
          </li>); })}</ul>
      </div> : <p>Pick two or three times. They go into your message as text, and choosing the one {name} takes plans the meeting.</p>}

      <OwnLink {...{ name, onLink, linked }} />

      <div className="grid gap-1">
        <div className="flex flex-wrap items-end gap-2">
          <div className={label}>{name}’s time zone
            <SearchableSelectField aria-label={`${name}’s time zone`} className="max-w-full" value={theirs ?? ""} onValueChange={(v) => set({ theirZone: v || null })} options={zones} searchLabel="Search time zones" searchPlaceholder="Search city or zone…" emptyText="No time zone matches." />
          </div>
          {about?.company && !theirs && <button type="button" className={chip} onClick={() => set({ theirZone: about.company!.zone })}>Use {cityOf(about.company.zone)} time</button>}
        </div>
        <p className="text-xs text-muted-foreground" data-testid="offer-times-zone">
          {theirs ? <>{theirZone === undefined ? `${name}’s phone number is from there. ` : ""}Each time is written in {cityOf(theirs)} time{differs ? " and in yours" : ", which is yours too"}.</>
            : about ? <>Canon can’t tell where {name} is, so the times are in yours only, {cityOf(zone)}.{about.company ? ` Their company is in ${about.company.country}.` : ""} Choose their time zone if you know it.</>
            : "The times are in your time zone until theirs is known."}
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <div className={label}>Lasts
          <SelectField aria-label="Length" value={String(minutes)} onValueChange={(v) => set({ minutes: Number(v) })} options={OFFER_MINUTES.map((m) => ({ value: String(m), label: `${m} minutes` }))} />
        </div>
        <label className={`${label} flex-1 basis-48`}>Where, for the meeting itself
          <input aria-label="Where" placeholder="Video link or address (optional)" value={location} maxLength={500} onChange={(e) => set({ location: e.target.value })} className={field} />
        </label>
      </div>

      <div className="grid gap-2" aria-live="polite">
        {failed ? <p className="text-muted-foreground">{failed} <button type="button" className="underline" onClick={onAgain}>Try again</button></p>
          : !calendar ? <p className="text-muted-foreground">Looking at your calendar…</p>
          : calendar.state === "none" ? <p className="text-muted-foreground">No calendar is connected, so Canon can’t check when you are free. Add your own times below, or <a className="underline hover:text-foreground" href="/dashboard/integrations/calendar" target="_blank" rel="noreferrer">connect your calendar</a>.</p>
          : calendar.state === "problem" ? <p className="text-muted-foreground">Canon can’t suggest times. {calendar.problem} You can still add your own below. <button type="button" className="underline" onClick={onAgain}>Try again</button></p>
          : <>
            <p className="text-xs text-muted-foreground">{days.size ? `Free in your calendar${differs ? ", in working hours where each of you is" : " in working hours"}. Your time${differs ? ", theirs in brackets" : ""}.` : `Nothing is free in working hours${differs ? " where each of you is" : ""} in the next two weeks.`} Read from your calendar at {clockIn(calendar.readAt, zone)}{calendar.live ? "." : "; something you added in the last hours may not be in it yet."} <button type="button" className="underline" disabled={loading} onClick={onAgain}>{loading ? "Reading…" : "Read again"}</button></p>
            {shown.map(([day, at]) => <div key={day} className="grid gap-1">
              <p className="text-xs font-medium">{day}</p>
              <div className="flex flex-wrap gap-1.5">{at.map((t) => <button key={t} type="button" className={chip} aria-pressed={times.includes(t)} disabled={loading || (full && !times.includes(t))} onClick={() => toggle(t)}>
                {clockIn(t, zone)}{differs && <span className="opacity-75"> ({clockIn(t, theirs)}{dayIn(t, theirs) === day ? "" : `, ${dayIn(t, theirs).split(",")[0]}`})</span>}
              </button>)}</div>
            </div>)}
            {!all && days.size > FIRST_DAYS && <button type="button" className="justify-self-start text-xs underline" onClick={() => setAll(true)}>More days</button>}
          </>}
      </div>

      <div className="grid gap-1">
        <div className="flex flex-wrap items-end gap-2">
          <label className={label}>A time of your own
            <input type="datetime-local" aria-label="A time of your own" min={min} value={own} onChange={(e) => { setOwn(e.target.value); setProblem(null); }}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} className={`${field} w-auto`} />
          </label>
          <button type="button" className="view-action" disabled={!own || full} onClick={add}>Add</button>
        </div>
        <p className="text-xs text-muted-foreground">{problem ? <span role="alert" className="text-destructive">{problem}</span> : full ? `${TIMES_MAX} times are the most one message offers.` : `Your time, ${cityOf(zone)}. Not checked against your calendar.`}</p>
      </div>
    </fieldset>
  );
}

/** Their booking link instead of times, or how to get one. */
function OwnLink({ name, onLink, linked }: { name: string; onLink: (url: string) => void; linked: (url: string) => boolean }) {
  const own = useOptionalQuery(api.bookings.mine, {});
  const origin = useOrigin();
  if (!own) return null;
  const { link, missing } = own;
  const settings = <a className="underline hover:text-foreground" href="/dashboard/integrations/calendar" target="_blank" rel="noreferrer">{link?.on ? "See why" : "Turn on your booking link"}</a>;
  if (!link?.on || missing) return <p className="text-xs text-muted-foreground">{link?.on ? "Your booking link can’t be opened by others yet." : `Or let ${name} pick from your free times.`} {settings}</p>;
  const url = `${origin}${link.path}`;
  return <div className="flex flex-wrap items-center gap-2" data-testid="own-booking-link">
    <button type="button" className="view-action" disabled={!origin || linked(url)} onClick={() => onLink(url)}><LinkIcon className="size-3.5" /> {origin && linked(url) ? "Your booking link is in the message" : "Add my booking link"}</button>
    {!linked(url) && <span className="text-xs text-muted-foreground">{name} picks from your free times, {link.minutes} minutes.</span>}
  </div>;
}
