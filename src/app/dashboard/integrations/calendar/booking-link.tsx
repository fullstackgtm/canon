"use client";

import { useMemo, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../../../convex/_generated/api";
import { clockIn, OFFER_MINUTES } from "../../../../../convex/lib/calendar/offers";
import { PER_DAY_MAX } from "../../../../../convex/lib/calendar/bookings";
import { OWN_HOURS } from "../../../../../convex/lib/calendar/free";
import { PublicPagesNotOpen } from "@/components/crm/website-form";
import { PublicLink } from "@/components/public-link";
import { PlaceField, useUsualPlace } from "@/components/crm/meeting-place";
import { Panel } from "@/components/salesforce-sync/ui";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { SearchableSelectField } from "@/components/ui/searchable-select";
import { SelectField } from "@/components/ui/select";
import { timezoneOptions } from "@/lib/timezones";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { viewerToast } from "@/lib/viewer-toast";

type Own = NonNullable<FunctionReturnType<typeof api.bookings.mine>>;
type Settings = Omit<NonNullable<Own["link"]>, "path" | "problem" | "location"> & { /** Null: as it is now. */ location: string | null };

const DAYS: Array<[number, string]> = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]];
/** Every half hour of a day, as minutes after midnight. */
const HALF_HOURS = Array.from({ length: 49 }, (_, i) => i * 30);
const clock = (minute: number) => (minute === 1440 ? "Midnight" : clockIn(minute * 60_000, "UTC"));
const button = "inline-flex items-center gap-2 border border-input px-3 py-2 text-sm hover:bg-muted disabled:opacity-50";
const primary = "inline-flex items-center gap-2 bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50";
const label = "grid min-w-0 gap-1 text-xs text-muted-foreground";

/** The member's own booking link (convex/bookings.ts): on or off, its address, and what it offers. */
export function BookingLink() {
  const own = useOptionalQuery(api.bookings.mine, {});
  const { mine } = useViewerSnapshot();
  if (!own || mine.preview) return null;
  const { link, calendar, missing, selfHost } = own;
  const live = Boolean(link?.on);
  return (
    <Panel title="Your booking link" testId="booking-link">
      <div className="grid max-w-prose gap-4 text-sm">
        <p>{live ? "Anyone with this link can pick a time you are free. Put it in an email, your signature, a LinkedIn message or on your website."
          : "Give people one link where they pick a time you are free. The meeting shows on your Home with whoever booked it, ready to prepare."}</p>
        {live && link && <PublicLink path={link.path} />}
        <PublicPagesNotOpen missing={missing} selfHost={selfHost} page="booking" />
        {live && !calendar && <p role="alert" className="text-warning">No calendar is connected, so your link takes no bookings. Connect it below.</p>}
        {link?.problem && <p role="alert" className="text-warning">Someone tried to book and Canon could not save the meeting: {link.problem}</p>}
        {link && !live && !calendar && <p>Connect your calendar below, and you can turn it on again.</p>}
        {calendar || link ? <Edit key={JSON.stringify({ ...link, location: null, problem: null })} own={own} /> : <p>Connect your calendar below first, so Canon can tell when you are free.</p>}
      </div>
    </Panel>
  );
}

function Edit({ own: { link, calendar, canEmail, ownCalendar } }: { own: Own }) {
  const { busy, run, session } = useViewerTask();
  const [set, setSet] = useState<Settings>(() => link ? { on: link.on, minutes: link.minutes, zone: link.zone, days: link.days, opensAt: link.opensAt, closesAt: link.closesAt, location: null, afterForms: link.afterForms, emailMe: link.emailMe }
    : { on: false, minutes: 30, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...OWN_HOURS, days: [...OWN_HOURS.days], location: null, afterForms: true, emailMe: true });
  const [changed, setChanged] = useState(false);
  const [renewing, setRenewing] = useState(false);
  const zones = useMemo(() => timezoneOptions(set.zone), [set.zone]);
  const usual = useUsualPlace(), location = set.location ?? link?.location ?? usual;
  const change = (next: Partial<Settings>) => { setSet((was) => ({ ...was, ...next })); setChanged(true); };
  const save = (on: boolean, done: string) => void run((client) => client.mutation(api.bookings.save, { ...set, location, on }), () => { setChanged(false); setSet((was) => ({ ...was, location: null })); void viewerToast(session).success(done); });
  const hours = (from: number, to: number) => HALF_HOURS.filter((m) => m >= from && m <= to).map((m) => ({ value: String(m), label: clock(m) }));
  return (
    <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); if (set.on) save(true, "Saved"); else save(true, "Your booking link is on"); }}>
      <fieldset disabled={busy} className="grid gap-4">
        <div role="group" aria-label="Days you take meetings" className="flex flex-wrap gap-1.5">
          {DAYS.map(([day, name]) => <button key={day} type="button" aria-pressed={set.days.includes(day)} onClick={() => change({ days: set.days.includes(day) ? set.days.filter((d) => d !== day) : [...set.days, day].sort() })}
            className="border border-border px-2.5 py-1.5 text-xs hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground">{name}</button>)}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div className={label}>From<SelectField aria-label="From" value={String(set.opensAt)} onValueChange={(v) => change({ opensAt: Number(v) })} options={hours(0, set.closesAt - 30)} /></div>
          <div className={label}>To<SelectField aria-label="To" value={String(set.closesAt)} onValueChange={(v) => change({ closesAt: Number(v) })} options={hours(set.opensAt + 30, 1440)} /></div>
          <div className={label}>Lasts<SelectField aria-label="Length" value={String(set.minutes)} onValueChange={(v) => change({ minutes: Number(v) })} options={OFFER_MINUTES.map((m) => ({ value: String(m), label: `${m} minutes` }))} /></div>
          <div className={label}>Your time zone<SearchableSelectField aria-label="Your time zone" className="max-w-full" value={set.zone} onValueChange={(zone) => change({ zone })} options={zones} searchLabel="Search time zones" searchPlaceholder="Search city or zone…" emptyText="No time zone matches." /></div>
        </div>
        <PlaceField className={label} name="Where you meet" label="Where you meet. Shown only to someone who booked." value={location} who="whoever books" onChange={(location) => change({ location })} fieldClass="border border-input bg-background px-3 py-2 text-sm text-foreground" />
        <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={set.afterForms} onChange={(e) => change({ afterForms: e.target.checked })} /><span>Offer it to whoever sends a website form I published</span></label>
        {canEmail && ownCalendar ? <p>Each meeting goes to your own calendar by an email, which tells you that someone booked.</p> : canEmail && <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={set.emailMe} onChange={(e) => change({ emailMe: e.target.checked })} /><span>Email me when someone books</span></label>}
        <div className="flex flex-wrap gap-2">
          {set.on ? <>
            <button type="submit" className={primary} disabled={!changed}>Save</button>
            <button type="button" className={button} onClick={() => save(false, "Your booking link is off")}>Turn off</button>
            <button type="button" className={button} aria-expanded={renewing} onClick={() => setRenewing(!renewing)}>New address</button>
          </> : <button type="submit" className={primary} disabled={!calendar}>Turn on my link</button>}
        </div>
        {renewing && set.on && <div className="grid gap-2 border border-border p-3">
          <p>The old address stops working at once, wherever you put it. Changes you haven’t saved here are lost.</p>
          <div><button type="button" className={button} onClick={() => void run((client) => client.mutation(api.bookings.renew, {}), () => { setRenewing(false); void viewerToast(session).success("Your link has a new address"); })}>Get a new address</button></div>
        </div>}
      </fieldset>
      <p className="text-xs text-muted-foreground">
        Visitors see your name, the length and your free times for the next two weeks, from three hours ahead. They never see what fills the rest. Canon reads your calendar again when they press, counts meetings booked here as busy, and takes at most {PER_DAY_MAX} a day. With a private link, a meeting you added in the last hours may not be in it yet.
      </p>
      <p className="text-xs text-muted-foreground">Canon sends the visitor no email by itself. They get a calendar file, and Home lets you send them the invitation. {canEmail && ownCalendar ? "The one in your own calendar follows when you move or cancel the meeting in Canon." : "Home lets you put the meeting in your own calendar too."}</p>
    </form>
  );
}
