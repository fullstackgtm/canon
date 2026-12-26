"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { Answer, Times } from "../../../../convex/bookingActions";
import { calendarFile, googleCalendarUrl, outlookCalendarUrl } from "../../../../convex/lib/calendar/file";
import { cityOf, clockIn, dayIn } from "../../../../convex/lib/calendar/offers";
import { NOTE_MAX } from "../../../../convex/lib/calendar/bookings";
import { SearchableSelectField } from "@/components/ui/searchable-select";
import { bookingKey, type Prefill } from "@/lib/booking-prefill";
import { timezoneOptions } from "@/lib/timezones";

type Seen = Times | { state: "failed" };
type Outcome = Answer | { state: "stale" | "failed" };
type Meeting = Extract<Answer, { state: "booked" }>["meeting"];

/** The app takes nothing sent sooner after the page was made: scripts do that. Someone whose details were filled in can be as quick, so their press waits. */
const SOONEST_MS = 3_500;
/** Days shown before "Later days". */
const FIRST_DAYS = 5;
const chip = "min-h-11 min-w-24 border border-border bg-background px-3 py-2 text-sm hover:bg-muted disabled:opacity-50 sm:min-h-9";
const field = "w-full border border-input bg-background px-3 py-2 text-base sm:text-sm";
const primary = "min-h-11 bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 sm:min-h-9";
const plain = "inline-flex min-h-11 items-center border border-border px-3 py-2 text-sm hover:bg-muted sm:min-h-9";

const NOT_BOOKED: Partial<Record<Outcome["state"], string>> = {
  limited: "That was a lot of tries. Try again in an hour, or write to whoever gave you this link.",
  full: "No more meetings can be booked here today. Try again tomorrow, or write to whoever gave you this link.",
  unreadable: "The calendar can’t be read right now, so the time couldn’t be checked. Nothing was booked. Try again in a few minutes.",
  refused: "The meeting couldn’t be booked. Write to whoever gave you this link.",
  stale: "This page was open for too long. Load it again and pick a time.",
  failed: "Something went wrong, and Canon can’t say if the meeting was booked. Press again: it won’t be booked twice.",
};

async function post<T>(path: string, body: unknown): Promise<T | { state: "failed" }> {
  try {
    const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return await res.json() as T;
  } catch { return { state: "failed" }; }
}

export function PickTime({ name, minutes, publicId, token }: { name: string; minutes: number; publicId: string; token: string }) {
  /** Theirs, once the browser said it: the server can't know it. */
  const [zone, setZone] = useState<string | null>(null);
  const [seen, setSeen] = useState<Seen | null>(null);
  const [at, setAt] = useState<number | null>(null);
  const [all, setAll] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [round, setRound] = useState(0);
  const [given, setGiven] = useState<Prefill>({});
  const heading = useRef<HTMLHeadingElement>(null), openedAt = useRef(0);

  useEffect(() => {
    openedAt.current ||= performance.now();
    const timer = window.setTimeout(() => {
      setZone(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
      // What they just told the website form isn't asked twice.
      try { setGiven(JSON.parse(window.sessionStorage.getItem(bookingKey(publicId)) ?? "{}") as Prefill); } catch { /* They type it. */ }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [publicId]);
  useEffect(() => {
    let live = true;
    void post<Times>("/api/bookings/times", { publicId }).then((found) => { if (live) setSeen(found); });
    return () => { live = false; };
  }, [publicId, round]);
  // What replaced the part they pressed is said, and is where the keyboard goes on.
  useEffect(() => { if (at !== null || meeting) heading.current?.focus(); }, [at, meeting]);

  const zones = useMemo(() => timezoneOptions(zone ?? "UTC"), [zone]);
  const again = () => { setSeen(null); setProblem(null); setRound((n) => n + 1); };

  async function book(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || at === null || !zone) return;
    const data = new FormData(event.currentTarget), said = (key: string) => String(data.get(key) ?? "");
    setPending(true);
    setProblem(null);
    await new Promise((done) => setTimeout(done, openedAt.current + SOONEST_MS - performance.now()));
    const answer = await post<Outcome>("/api/bookings", { publicId, token, startAt: at, zone, name: said("name"), email: said("email"), company: said("company"), note: said("note"), website: said("website") });
    setPending(false);
    setGiven({ name: said("name"), email: said("email"), company: said("company"), note: said("note") });
    if (answer.state === "booked") {
      try { window.sessionStorage.removeItem(bookingKey(publicId)); } catch { /* It was never kept. */ }
      setMeeting(answer.meeting);
    } else if (answer.state === "taken") {
      setSeen({ state: "open", times: answer.times });
      setAt(null);
      setProblem("Someone took that time, or it is no longer free. Nothing was booked. Pick another one.");
    } else if (answer.state === "closed") setSeen({ state: "closed" });
    else setProblem(answer.state === "invalid" ? answer.problem : NOT_BOOKED[answer.state] ?? NOT_BOOKED.failed!);
  }

  if (meeting && zone) return <Booked {...{ meeting, name, zone, heading }} />;
  if (seen?.state === "closed") return <div role="status"><h1 className="font-display text-2xl font-semibold">This link isn’t taking bookings</h1><p className="mt-3">It was turned off, or its address changed. Ask whoever gave it to you for a new one, or write to them.</p></div>;

  const days = new Map<string, number[]>();
  if (seen?.state === "open" && zone) for (const time of seen.times) { const day = dayIn(time, zone); days.set(day, [...(days.get(day) ?? []), time]); }
  const shown = all ? [...days] : [...days].slice(0, FIRST_DAYS);
  return (
    <div className="grid gap-6">
      <header className="grid gap-1">
        <h1 className="break-words font-display text-2xl font-semibold">Meet with {name}</h1>
        <p className="text-muted-foreground">{minutes} minutes</p>
      </header>
      {problem && <p role="alert" className="border-l-2 border-amber-600 bg-amber-50 px-4 py-3 text-sm text-amber-950 dark:bg-amber-950/30 dark:text-amber-100">{problem}</p>}
      {at !== null && zone ? (
        <form className="grid gap-4" onSubmit={(event) => void book(event)}>
          <div className="grid gap-2">
            <h2 ref={heading} tabIndex={-1} className="break-words text-lg font-medium outline-none">{dayIn(at, zone)}, {clockIn(at, zone)} to {clockIn(at + minutes * 60_000, zone)}</h2>
            <p className="text-sm text-muted-foreground">{cityOf(zone)} time. <button type="button" className="underline" disabled={pending} onClick={() => { setAt(null); setProblem(null); }}>Pick another time</button></p>
          </div>
          <label className="grid gap-1 text-sm">Your name<input name="name" required maxLength={100} autoComplete="name" defaultValue={given.name} className={field} /></label>
          <label className="grid gap-1 text-sm">Work email<input name="email" type="email" required maxLength={200} autoComplete="email" defaultValue={given.email} className={field} /></label>
          <label className="grid gap-1 text-sm">Company (optional)<input name="company" maxLength={120} autoComplete="organization" defaultValue={given.company} className={field} /></label>
          <label className="grid gap-1 text-sm">What would you like to talk about? (optional)<textarea name="note" rows={3} maxLength={NOTE_MAX} defaultValue={given.note} className={field} /></label>
          <div hidden aria-hidden="true"><label>Website<input name="website" tabIndex={-1} autoComplete="off" /></label></div>
          <div><button type="submit" className={primary} disabled={pending}>{pending ? "Booking…" : "Book this time"}</button></div>
        </form>
      ) : (
        <div className="grid gap-4" aria-live="polite">
          {zone && <div className="grid gap-1 text-sm"><span>Times are shown in</span>
            <SearchableSelectField size="default" aria-label="Your time zone" className="max-w-full" value={zone} onValueChange={setZone} options={zones} searchLabel="Search time zones" searchPlaceholder="Search city or zone…" emptyText="No time zone matches." />
          </div>}
          {!seen || !zone ? <p className="text-muted-foreground">Looking for free times…</p>
            : seen.state === "open" ? days.size ? <>
              {shown.map(([day, times]) => <section key={day} aria-label={day} className="grid gap-2">
                <h2 className="text-sm font-medium">{day}</h2>
                <div className="flex flex-wrap gap-2">{times.map((time) => <button key={time} type="button" className={chip} aria-label={`${day}, ${clockIn(time, zone)}`} onClick={() => { setAt(time); setProblem(null); }}>{clockIn(time, zone)}</button>)}</div>
              </section>)}
              {!all && days.size > FIRST_DAYS && <div><button type="button" className={plain} onClick={() => setAll(true)}>Later days</button></div>}
            </> : <p>No time is free in the next two weeks. Come back in a few days, or write to whoever gave you this link.</p>
            : <p>{seen.state === "busy" ? "Many people are looking at this page right now." : seen.state === "unreadable" ? "The calendar can’t be read right now, so no times are offered." : "The free times couldn’t be loaded."} <button type="button" className="underline" onClick={again}>Try again</button></p>}
        </div>
      )}
    </div>
  );
}

const webAddress = (location: string) => (/^https?:\/\/\S+$/i.test(location) ? location : null);

function Booked({ meeting, name, zone, heading }: { meeting: Meeting; name: string; zone: string; heading: React.RefObject<HTMLHeadingElement | null> }) {
  // Below any invitation that follows, which then takes this one's place.
  const event = { ...meeting, version: 0, guest: null };
  function download() {
    const url = URL.createObjectURL(new Blob([calendarFile(event, { name, email: "" }, Date.now())], { type: "text/calendar;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "meeting.ics";
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }
  const url = meeting.location && webAddress(meeting.location);
  return (
    <div className="grid gap-4" role="status">
      <h1 ref={heading} tabIndex={-1} className="break-words font-display text-2xl font-semibold outline-none">You’re booked with {name}</h1>
      <p className="break-words text-lg">{dayIn(meeting.startAt, zone)}, {clockIn(meeting.startAt, zone)} to {clockIn(meeting.endAt, zone)} <span className="text-muted-foreground">{cityOf(zone)} time</span></p>
      {meeting.location && <p className="break-words">Where: {url ? <a href={url} target="_blank" rel="noreferrer" className="underline">{meeting.location}</a> : meeting.location}</p>}
      <div className="grid gap-2">
        <p>Add it to your calendar now. No email comes by itself: {name} may send you an invitation later.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primary} onClick={download}>Calendar file (.ics)</button>
          <a className={plain} href={googleCalendarUrl(event)} target="_blank" rel="noreferrer">Google Calendar</a>
          <a className={plain} href={outlookCalendarUrl(event)} target="_blank" rel="noreferrer">Outlook</a>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">To move or cancel it, write to {name}.</p>
    </div>
  );
}
