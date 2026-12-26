"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { Loader2, RefreshCw, Unplug } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { CalendarItem, CalendarReport, LeftReason } from "../../../../convex/calendarFeedActions";
import { meetingTime } from "@/components/crm/meeting-plan";
import { CalendarSignIn, ChangeApp } from "@/components/crm/link-sign-in";
import { RecordPicker } from "@/components/records/lookup-field";
import { Panel } from "@/components/salesforce-sync/ui";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import type { ViewerClient } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";
import { cn } from "@/lib/utils";
import { formatRelativeTime } from "./call-provider-card";

type Provider = "google" | "microsoft" | "other";
const PROVIDERS: Array<{ value: Provider; label: string; field: string; steps: ReactNode[]; note?: string }> = [
  {
    value: "google", label: "Google Calendar", field: "Secret address in iCal format",
    steps: [
      <>On a computer, open <a href="https://calendar.google.com/calendar/r/settings" target="_blank" rel="noreferrer" className="underline">Google Calendar’s settings</a>.</>,
      <>On the left, under <b>Settings for my calendars</b>, click your calendar’s name, then <b>Integrate calendar</b>.</>,
      <>Next to <b>Secret address in iCal format</b>, click the copy button. Paste it below.</>,
    ],
    note: "No secret address there? Your Google administrator has turned it off, and only they can turn it on.",
  },
  {
    value: "microsoft", label: "Outlook", field: "ICS link",
    steps: [
      <>In <a href="https://outlook.office.com/calendar" target="_blank" rel="noreferrer" className="underline">Outlook on the web</a>, open <b>Settings</b>, then <b>Calendar</b>, then <b>Shared calendars</b>.</>,
      <>Under <b>Publish a calendar</b>, choose your calendar and <b>Can view all details</b>, then click <b>Publish</b>.</>,
      <>Copy the <b>ICS</b> link. Paste it below.</>,
    ],
    note: "Outlook’s link does not say who is invited, so Canon asks you once who each meeting is with. No Publish a calendar there? Your Microsoft administrator has turned it off.",
  },
  {
    value: "other", label: "Another calendar", field: "Private calendar link",
    steps: [<>Find the private link to your calendar, often called an iCal or ICS address. It begins with https and often ends in .ics.</>, <>Copy it and paste it below.</>],
  },
];
const nameOf = (provider: Provider) => PROVIDERS.find((p) => p.value === provider)!;

const PROBLEMS: Record<string, string> = {
  refused: "Your calendar no longer accepts this link. It was reset or turned off.",
  not_calendar: "This link no longer leads to a calendar.",
  unreachable: "Canon can’t reach your calendar right now and keeps trying.",
  too_big: "Your calendar has become too large for Canon to read.",
  emptied: "Your calendar comes back empty.",
};

const LEFT: Record<LeftReason, string> = {
  no_match: "Nobody on them is in Canon yet",
  internal: "Only your team, or nobody else, is on them",
  unsaid: "Over two weeks ago, and your calendar does not say who was there",
  not_buyer: "You said they are not buyer meetings",
  declined: "You declined them",
  too_many: "More than 25 people",
  all_day: "All day",
  time_block: "Out of office, focus time or working elsewhere",
  private: "Marked private",
};

const button = "inline-flex items-center gap-2 border border-input px-3 py-2 text-sm hover:bg-muted disabled:opacity-50";

/** The member's own calendar: how to connect it, what Canon found in it and what it left out (convex/calendarFeedActions.ts). */
export function CalendarControls() {
  const calendar = useQuery(api.calendarFeeds.mine)?.calendar;
  const mailboxes = useQuery(api.emailAccounts.mine)?.accounts;
  const hosted = useQuery(api.hostedCalendar.setup);
  const canSignIn = useQuery(api.mailboxSignIn.setup, calendar && calendar.provider !== "other" ? { provider: calendar.provider } : "skip")?.ready || Boolean(hosted);
  const { mine } = useViewerSnapshot();
  const { busy, run, session } = useViewerTask();
  const [report, setReport] = useState<CalendarReport | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [changing, setChanging] = useState(false);
  const connected = Boolean(calendar);
  const looked = useRef(false);

  const load = (work: (client: ViewerClient) => Promise<CalendarReport | null>, done?: string) => {
    looked.current = true;
    void run(work, (found) => {
      if (found) setReport(found);
      if (done) { setReplacing(false); void viewerToast(session).success(done); }
    });
  };
  // What was left out is not kept anywhere, so the calendar is read when someone looks.
  useEffect(() => {
    if (!connected || mine.preview || looked.current) return;
    const timer = window.setTimeout(() => load((client) => client.action(api.calendarFeedActions.check, {})), 0);
    return () => window.clearTimeout(timer);
  });

  if (calendar === undefined) return null;
  if (mine.preview) return <Panel title="Your calendar"><p className="text-sm">Only the member themselves can connect or see their calendar.</p></Panel>;
  const connect = (link: string) => load((client) => client.action(api.calendarFeedActions.connect, { link }), "Calendar connected");
  // Whom they most likely sign in as, and with whom.
  const mailbox = mailboxes?.find((m) => m.status !== "disconnected" && m.provider !== "imap") ?? null;
  if (!calendar) return mailboxes === undefined ? null : <Connect busy={busy} initial={mailbox?.provider === "microsoft" ? "microsoft" : "google"} mailbox={mailbox} onConnect={connect} />;

  const { provider, signedIn, address, lastReadAt, problem, reason, fix } = calendar;
  const again = signedIn ? "Sign in again" : canSignIn ? "Sign in instead, or paste a new link" : "Paste a new link";
  return (
    <>
      <Panel title="Your calendar" testId="calendar-connected">
        <p className="text-sm">
          <span className="font-medium">{nameOf(provider).label}</span>{address && ` · ${address}`} · last read {formatRelativeTime(lastReadAt ?? undefined)}
        </p>
        {problem && <p role="alert" className="mt-2 max-w-prose text-sm text-warning">{reason ?? <>{PROBLEMS[problem]}{problem !== "unreachable" && " Paste a new link."}</>}</p>}
        <p className="mt-2 max-w-prose text-sm text-muted-foreground">
          {signedIn ? "Canon reads it every ten minutes, so a meeting you book, move or cancel changes here within 15 minutes. It can’t change anything in your calendar, and private events are only counted." : <>Canon reads it every ten minutes. A meeting you book, move or cancel changes here within 15 minutes of your calendar updating the link.{provider !== "other" && ` ${provider === "google" ? "Google" : "Microsoft"} doesn’t say how long that takes.`}</>}
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" className={button} disabled={busy} onClick={() => load((client) => client.action(api.calendarFeedActions.check, {}))}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />} {busy ? "Reading…" : "Read now"}
          </button>
          {fix === "app" && <button type="button" className={button} aria-expanded={changing} disabled={busy} onClick={() => setChanging(!changing)}>Enter a new secret</button>}
          <button type="button" className={button} aria-expanded={replacing} disabled={busy} onClick={() => setReplacing(!replacing)}>{again}</button>
          <button type="button" className={button} disabled={busy} onClick={() => void run((client) => client.mutation(api.calendarFeeds.disconnect, {}), () => {
            setReport(null);
            setReplacing(false);
            looked.current = false;
            void viewerToast(session).success(signedIn ? "Calendar disconnected. Canon has deleted its way in." : "Calendar disconnected. Canon has deleted its link.");
          })}><Unplug className="size-4" /> Disconnect</button>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Disconnecting stops the reading at once and deletes {signedIn ? "Canon’s way in. A mailbox you linked stays linked" : "the link"}. Meetings already in Canon stay.</p>
      </Panel>
      {changing && provider !== "other" && <ChangeApp provider={provider} onDone={() => setChanging(false)} />}
      {replacing && <Connect key={provider} again busy={busy} initial={provider} mailbox={signedIn && address && provider !== "other" ? { provider, address } : mailbox} onConnect={connect} />}
      {!report && busy && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Reading your calendar…</p>}
      {report && <Report report={report} busy={busy} onName={(icalUid, contactId) => load((client) => client.action(api.calendarFeedActions.name, { icalUid, contactId }))} />}
    </>
  );
}

function Connect({ busy, again, initial, mailbox, onConnect }: { busy: boolean; /** One is connected, and stays until the new one is. */ again?: boolean; initial: Provider; /** The address to offer at the sign-in. */ mailbox: { provider: string; address: string } | null; onConnect: (link: string) => void }) {
  const [provider, setProvider] = useState<Provider>(initial);
  const [link, setLink] = useState("");
  const { steps, note, field } = nameOf(provider);
  const byLink = <>
    <ol className="mt-4 max-w-prose list-decimal space-y-1.5 pl-5 text-sm">{steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
    {note && <p className="mt-2 max-w-prose text-xs text-muted-foreground">{note}</p>}
    <form className="mt-4 flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); onConnect(link); }}>
      <label className="grid w-full max-w-xl gap-1 text-xs text-muted-foreground">{field}
        <input type="password" autoComplete="off" required value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://…" className="w-full border border-input bg-background px-3 py-2 text-sm text-foreground" />
      </label>
      <button type="submit" disabled={busy || !link.trim()} className="inline-flex items-center gap-2 bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
        {busy && <Loader2 className="size-4 animate-spin" />} {busy ? "Reading your calendar…" : "Connect"}
      </button>
    </form>
    <p className="mt-2 max-w-prose text-xs text-muted-foreground">This link opens your whole calendar, so treat it like a password. Canon keeps it encrypted, never shows it again, and reads it only for you. It can’t change anything in your calendar.</p>
  </>;
  return (
    <Panel title="Connect your calendar" testId="calendar-connect">
      {again ? <p className="max-w-prose text-sm">The meetings already here stay: none shows twice, and none is canceled by the change.</p> : <>
      <p className="max-w-prose text-sm">Canon looks 90 days back and 30 days ahead for meetings with people and companies it knows, and puts them on Home and on their records.</p>
      <p className="mt-2 max-w-prose text-sm"><b>Left out:</b> private events, all-day events, meetings with only your team, ones you declined, out of office and focus time, and events with more than 25 people. Buyers Canon doesn’t know yet are suggested to you. Canon adds nobody by itself.</p></>}
      <div role="group" aria-label="Your calendar" className="mt-4 flex flex-wrap gap-2">
        {PROVIDERS.map((p) => <button key={p.value} type="button" aria-pressed={provider === p.value} onClick={() => setProvider(p.value)}
          className={cn("border px-3 py-2 text-sm", provider === p.value ? "border-primary bg-primary/10" : "border-input hover:bg-muted")}>{p.label}</button>)}
      </div>
      {provider === "other" ? byLink : <CalendarSignIn key={provider} provider={provider} {...(mailbox?.provider === provider ? { address: mailbox.address } : {})}>{byLink}</CalendarSignIn>}
    </Panel>
  );
}

const times = (item: CalendarItem) => (item.times > 1 ? ` · ${item.times} times in these four months` : "");

function Items({ items }: { items: CalendarItem[] }) {
  return (
    <ul className="divide-y divide-border">
      {items.map((item) => (
        <li key={item.icalUid} className="py-2 text-sm">
          <p className="break-words font-medium">{item.title}</p>
          <p className="break-words text-xs text-muted-foreground">{meetingTime(item.startAt)}{times(item)}{item.with.length > 0 && ` · with ${item.with.slice(0, 4).join(", ")}${item.with.length > 4 ? ` and ${item.with.length - 4} more` : ""}`}</p>
        </li>
      ))}
    </ul>
  );
}

const More = ({ of, shown }: { of: number; shown: number }) => (of > shown ? <p className="mt-2 text-xs text-muted-foreground">And {of - shown} more.</p> : null);

function Report({ report: { found, left, unnamed, counts }, busy, onName }: { report: CalendarReport; busy: boolean; onName: (icalUid: string, contactId: string | null) => void }) {
  return (
    <>
      {unnamed.length > 0 && <Panel title="Who are these with?" testId="calendar-unnamed">
        <p className="max-w-prose text-sm">Your calendar’s link does not say who is invited. Say who a meeting is with once, and Canon follows it from then on, repeats included.</p>
        <ul className="mt-2 divide-y divide-border">
          {unnamed.map((item) => (
            <li key={item.icalUid} className="grid gap-2 py-3 text-sm sm:grid-cols-[minmax(0,1fr)_16rem_auto] sm:items-center">
              <div className="min-w-0">
                <p className="break-words font-medium">{item.title}</p>
                <p className="text-xs text-muted-foreground">{meetingTime(item.startAt)}{times(item)}</p>
              </div>
              <fieldset disabled={busy}><RecordPicker object="contact" label={`Who is ${item.title} with?`} onPick={(person) => onName(item.icalUid, person.id)} /></fieldset>
              <button type="button" className={button} disabled={busy} aria-label={`${item.title} is not a buyer meeting`} onClick={() => onName(item.icalUid, null)}>Not a buyer meeting</button>
            </li>
          ))}
        </ul>
        <More of={counts.unnamed} shown={unnamed.length} />
      </Panel>}
      <Panel title="In Canon" testId="calendar-found">
        {found.length ? <><Items items={found} /><More of={counts.found} shown={found.length} /></> : <p className="text-sm">No meetings with people or companies in Canon yet.{left.some((l) => l.reason === "no_match") && " See below for the ones with people Canon doesn’t know."}</p>}
        {found.length > 0 && <Link href="/dashboard/home" className="mt-3 inline-block text-sm underline">See the next ones on Home</Link>}
      </Panel>
      {left.length > 0 && <Panel title="Left out" testId="calendar-left">
        <p className="max-w-prose text-sm text-muted-foreground">Canon makes no meetings of these. You see their titles because this is your calendar.</p>
        {left.map(({ reason, count, items }) => items.length === 0 ? (
          <p key={reason} className="mt-3 text-sm">{LEFT[reason]} · {count}. Canon does not show what they are.</p>
        ) : (
          <details key={reason} className="mt-3" open={reason === "no_match"}>
            <summary className="cursor-pointer text-sm">{LEFT[reason]} · {count}</summary>
            <div className="mt-1 border-l border-border pl-4">
              {reason === "no_match" && <p className="pt-1 text-xs text-muted-foreground">Those with a work address are suggested at the top of this page. Accept the buyers, and their meetings follow.</p>}
              <Items items={items} /><More of={count} shown={items.length} /></div>
          </details>
        ))}
      </Panel>}
      {counts.unreadable > 0 && <p className="text-sm text-muted-foreground">Canon could not read {counts.unreadable} {counts.unreadable === 1 ? "event" : "events"} in your calendar’s file.</p>}
    </>
  );
}
