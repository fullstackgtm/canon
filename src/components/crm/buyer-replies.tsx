"use client";

import { useCallback, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Mail, Phone, UserPlus } from "lucide-react";
import { companyWords } from "../../../convex/lib/customers";
import { api } from "../../../convex/_generated/api";
import type { HomeColleague, HomeReply } from "../../../convex/buyerReplies";
import { REPLY_CLASS_LABEL } from "../../../convex/lib/email/replies";
import { PhoneLink } from "@/components/records/fields";
import { useObjectLabels } from "@/components/records/object-labels";
import { RecordLink } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { formatRelativeTime } from "@/lib/background-activity";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { ViewerClient } from "@/lib/viewer-session";
import { dayOf } from "@/lib/day-words";
import { localDay, tomorrow } from "@/lib/my-tasks";
import { cn, getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { ConfirmStop, DoNotContact } from "./do-not-contact";
import { LogActivity } from "./log-activity";
import { meetingTime } from "./meeting-plan";
import { NewDeal } from "./new-deal";
import { OfferedTimes } from "./offer-times";
import { useWaitingRows, WaitingFailed, type WaitingRows } from "./waiting-rows";
import { ReadIt } from "./their-email";
import { ANSWER_HASH, TextThem } from "./write-to";

/** What a listed buyer's row logs. */
export const LOG = [{ kind: "meeting", label: "Plan meeting", disabled: false }, { kind: "call", label: "Log call", disabled: false }, { kind: "task", label: "Follow up", disabled: false }] as const;

/** The day a "not now" comes back when they named none. */
const inAMonth = () => { const day = new Date(); day.setDate(day.getDate() + 30); return localDay(day); };
/** For someone who said not now: the day they come back on Home, with what was said, instead of a bare follow-up. */
const later = (row: HomeReply) => {
  const due = () => (row.backOn && row.backOn > localDay() ? row.backOn : inAMonth());
  return {
    draftKey: `later:${row.contactId}`, due,
    controls: [{ kind: "task" as const, label: row.backOn ? `Come back ${dayOf(due())}` : "Come back later", disabled: false }, LOG[0], LOG[1]],
    text: `Get back to ${row.person.name}. On ${dayOf(localDay(new Date(row.receivedAt)))} they said not now${row.backOn ? `, try ${dayOf(row.backOn)}` : ""}: ${row.subject || "(no subject)"}`.slice(0, 200),
  };
};

/** What takes a reply off Home, as every page says it. */
export const LEAVES = "until you email them, from Canon or your linked mailbox, or press Done";

export type Replies = WaitingRows<HomeReply>;
const idsOf = (row: HomeReply) => row.ids;

/**
 * Buyers who replied or wrote to the viewer's linked inbox and still wait (convex/buyerReplies.ts), or one person's (`contactId`).
 * It asks for nothing while none waits, and a new reply arrives by itself.
 */
export function useReplies(contactId?: string): Replies {
  const read = useCallback((client: ViewerClient) => client.action(api.buyerReplies.forHome, contactId ? { contactId } : {}), [contactId]);
  const waiting = useWaitingRows(useOptionalQuery(api.buyerReplies.waiting, {}), read, idsOf);
  // Another person was picked and theirs aren't here yet: never the ones of the person before.
  return contactId ? { ...waiting, rows: waiting.rows.filter((r) => r.contactId === contactId) } : waiting;
}

/** The replies on their own, on a person's page. */
export function BuyerReplies({ replies, heading, className, askedAbove }: { replies: Replies; heading: string; className?: string; /** The page says at its top whether they may be contacted, and asks what they meant (ContactRules). */ askedAbove?: boolean }) {
  if (!replies.rows.length && !replies.failed) return null;
  return (
    <section aria-label={heading} className={cn("min-w-0", className)}>
      <h2 className="text-sm font-medium">{heading}</h2>
      <p className="mb-2 mt-1 text-xs text-muted-foreground">On Home {replies.rows[0]?.wrote === false ? "until you write to who answered, or press Done" : LEAVES}.</p>
      <WaitingFailed waiting={replies} what="who replied" />
      {replies.rows.length > 0 && <ul className="divide-y divide-border border border-border">
        {replies.rows.map((row) => <ReplyRow key={row.contactId} row={row} reload={replies.reload} askedAbove={askedAbove} />)}
      </ul>}
    </section>
  );
}

/** The open deals a listed person is on, or their company's. */
export function OpenDeals({ deals }: { deals: HomeReply["deals"] }) {
  const names = useObjectLabels();
  return <>Open {(names("deal")?.label ?? "Deal").toLowerCase()}: {deals.map((d, i) => <span key={d.id}>{i > 0 && ", "}<RecordLink object="deal" id={d.id} className="underline hover:text-foreground">{d.name}</RecordLink></span>)}</>;
}

const SAYS = ["interested", "not_now", "not_interested"] as const;

/** Canon couldn't tell what they said, or the person says it read them wrong: they say it themselves. A stop has its own button, which holds the person back. */
function WhatTheyMeant({ row, onSaid }: { row: HomeReply; onSaid: () => void }) {
  const { busy, run } = useViewerTask();
  const say = (cls: (typeof SAYS)[number]) => void run((client) => client.mutation(api.buyerReplies.say, { id: row.ids[0], class: cls }), () => { onSaid(); });
  return (
    <div role="group" aria-label={`What ${row.person.name} said`} className="flex flex-wrap items-center gap-2 pt-1">
      <span className="basis-full">{row.class ? "What did they say?" : "Canon can’t tell what they said. Read it and choose:"}</span>
      {SAYS.map((cls) => <button key={cls} type="button" className="view-action" disabled={busy} aria-pressed={row.class === cls} onClick={() => say(cls)}>{REPLY_CLASS_LABEL[cls]}</button>)}
    </div>
  );
}

const firstName = (name: string) => name.split(" ")[0];

/** Someone at their company the reply leads to: who they are, and the step that writes to them, which adds them first where Canon has nobody (convex/colleagues.ts). */
function ColleagueLine({ colleague: c, row, headed }: { colleague: HomeColleague; row: HomeReply; /** The row says at its top who they are. */ headed?: boolean }) {
  const router = useRouter();
  const { busy, run, session } = useViewerTask();
  const { mine } = useViewerSnapshot();
  const names = useObjectLabels();
  const from = firstName(row.person.name), stopped = c.class === "unsubscribe";
  const write = () => void run((client) => client.action(api.colleagues.add, { id: c.id, ...(c.address ? { address: c.address } : { name: c.name }) }), (made) => {
    const deal = made.deal ? ` and on ${made.deal}` : "";
    void viewerToast(session).success([`${made.name} is ${made.added ? "now " : ""}in ${names("contact")?.pluralLabel ?? "People"}${deal}.`, ...made.left.map((l) => `${l}.`)].join(" "));
    router.push(recordHref("contact", made.contactId) + ANSWER_HASH);
  });
  const who = c.contactId ? <RecordLink object="contact" id={c.contactId} className="font-medium hover:underline">{c.name}</RecordLink> : <span className="font-medium">{c.name}</span>;
  return (
    <div className="space-y-1" data-testid="reply-colleague">
      {!headed && <p className="break-words">{c.how === "wrote" ? <>{who} answered your email to {from}</> : c.how === "copied" ? `${from} copied in ` : `${from} pointed you to `}{c.how !== "wrote" && who}{c.address ? c.address !== c.name && <span className="text-muted-foreground"> · {c.address}</span> : <span className="text-muted-foreground"> · no address in the email</span>}</p>}
      {c.barred && <p>{stopped ? `Canon read that they want to be left alone, so nobody here writes to them. ${c.contactId ? "Open" : "Add"} them to say if that is right.` : "Nobody here may write to them."}</p>}
      {(!c.barred || stopped) && !mine.preview && <button type="button" className="view-action" disabled={busy} onClick={write}>
          {!stopped && (c.contactId || c.address) ? <Mail className="size-3" /> : <UserPlus className="size-3" />} {busy ? "Opening…" : stopped ? `${c.contactId ? "Open" : "Add"} ${firstName(c.name)}` : c.contactId || c.address ? `Write to ${firstName(c.name)}` : `Add ${firstName(c.name)} and find an address`}
        </button>}
      {(!c.barred || stopped) && !c.contactId && !mine.preview && <p className="text-xs text-muted-foreground">Adds them{row.company ? ` at ${row.company.name}` : ""}{row.deals.length === 1 ? ` and to ${row.deals[0].name}` : ""}, with a note of where they came from{c.how === "wrote" ? "" : `, and settles ${from}’s reply`}.</p>}
    </div>
  );
}

/** An answer someone else wrote to an email the viewer sent to this person: who wrote, and the way to them. */
function ColleagueRow({ row, writer, others, place, also }: { row: HomeReply; writer: HomeColleague; others: HomeColleague[]; place?: number; also?: ReactNode }) {
  const { busy, run, session } = useViewerTask();
  const { mine } = useViewerSnapshot();
  const finish = () => void run((client) => client.mutation(api.buyerReplies.done, { ids: row.ids }), () => undefined, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  return (
    <li className={rowClass(place)}>
      <Place place={place} />
      <div className="min-w-0 space-y-1">
        <p className="break-words">
          {writer.contactId ? <RecordLink object="contact" id={writer.contactId} className="font-medium hover:underline">{writer.name}</RecordLink> : <span className="font-medium">{writer.name}</span>}
          {" "}answered your email to <RecordLink object="contact" id={row.contactId} className="font-medium hover:underline">{row.person.name}</RecordLink>
          {row.company && <span className="text-muted-foreground"> · {companyWords(row.company)}</span>}
        </p>
        <p className="break-words">
          Replied {formatRelativeTime(writer.receivedAt)}: {writer.subject || "(No subject)"}
          {writer.class && <span className="ml-2 whitespace-nowrap border border-border px-1.5 py-0.5 text-xs">{REPLY_CLASS_LABEL[writer.class]}</span>}
        </p>
        <p className="break-words text-xs text-muted-foreground">
          From {writer.address}, in {row.inbox}{row.deals.length > 0 && <> · <OpenDeals deals={row.deals} /></>}
        </p>
        {!mine.preview && <ReadIt ids={row.ids} name={writer.name} />}
        {also}
        {[writer, ...others].map((c) => <ColleagueLine key={c.address ?? c.name} colleague={c} row={row} headed={c === writer} />)}
      </div>
      {!mine.preview && <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
        <button type="button" className="view-action shrink-0" disabled={busy} aria-label={`Done with ${writer.name}'s reply`} onClick={finish}><Check className="size-3" /> Done</button>
      </div>}
    </li>
  );
}

export const rowClass = (place?: number) => cn("grid gap-2 px-3 py-3 text-sm sm:gap-3", place === undefined ? "sm:grid-cols-[minmax(0,1fr)_auto]" : "sm:grid-cols-[1.25rem_minmax(0,1fr)_auto]");
export const Place = ({ place }: { place?: number }) => (place === undefined ? null : <span aria-hidden className="hidden text-xs tabular-nums text-muted-foreground sm:block sm:pt-0.5">{place}</span>);

/** One reply: who, what they said as Canon read it, and what to do next. `place` is its number in Home's Today, and `also` what else is due about them. */
export function ReplyRow(props: { row: HomeReply; reload: () => Promise<void>; place?: number; also?: ReactNode; onBusy?: (open: boolean) => void; askedAbove?: boolean }) {
  const { row } = props, writer = row.wrote ? undefined : row.colleagues.find((c) => c.how === "wrote");
  return writer ? <ColleagueRow row={row} writer={writer} others={row.colleagues.filter((c) => c !== writer)} place={props.place} also={props.also} /> : <OwnReplyRow {...props} />;
}

function OwnReplyRow({ row, reload, place, also, onBusy, askedAbove }: { row: HomeReply; reload: () => Promise<void>; place?: number; also?: ReactNode; onBusy?: (open: boolean) => void; askedAbove?: boolean }) {
  const { busy, run, session } = useViewerTask();
  const { mine } = useViewerSnapshot();
  const names = useObjectLabels();
  const { person, company, deals } = row;
  const deal = (names("deal")?.label ?? "Deal").toLowerCase();
  const optedOut = row.class === "unsubscribe";
  const [changing, setChanging] = useState(false);
  const who = { id: row.contactId, name: person.name };
  const finish = () => void run((client) => client.mutation(api.buyerReplies.done, { ids: row.ids }), () => undefined, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });

  return (
    <li className={rowClass(place)}>
      <Place place={place} />
      <div className="min-w-0 space-y-1">
        <p className="break-words">
          <RecordLink object="contact" id={row.contactId} className="font-medium hover:underline">{person.name}</RecordLink>
          {(person.title || company) && <span className="text-muted-foreground"> · {[person.title, companyWords(company)].filter(Boolean).join(", ")}</span>}
        </p>
        <p className="break-words">
          {row.first ? "Wrote to you" : "Replied"} {formatRelativeTime(row.receivedAt)}: {row.subject || "(No subject)"}
          {row.class && <span className="ml-2 whitespace-nowrap border border-border px-1.5 py-0.5 text-xs">{REPLY_CLASS_LABEL[row.class]}</span>}
          {row.class && !optedOut && !mine.preview && !changing && <button type="button" className="ml-2 text-xs text-muted-foreground underline hover:text-foreground" onClick={() => setChanging(true)}>Not right?</button>}
        </p>
        <p className="break-words text-xs text-muted-foreground">
          In {row.inbox}{deals.length > 0 && <> · <OpenDeals deals={deals} /></>}
        </p>
        {!mine.preview && <ReadIt ids={row.ids} name={person.name} />}
        {row.meetingAt !== null && <p>Meeting planned: {meetingTime(row.meetingAt)}</p>}
        {optedOut && !askedAbove && <>
          <p>Canon read that they want to be left alone, so nobody here contacts them until you say if that is right.</p>
          <ConfirmStop person={who} seen={row.toldAt} onDone={() => void reload()} />
        </>}
        {!optedOut && !mine.preview && ((row.class === null && !row.first) || changing) && <WhatTheyMeant row={row} onSaid={() => { setChanging(false); void reload(); }} />}
        {row.colleagues.map((c) => <ColleagueLine key={c.address ?? c.name} colleague={c} row={row} />)}
        {also}
        {!optedOut && <OfferedTimes to={{ person: who }} onBusy={onBusy} />}
        {!optedOut && <div className="flex flex-wrap items-start gap-2 pt-1">
          <Link className="view-action" href={recordHref("contact", row.contactId) + ANSWER_HASH}>Answer</Link>
          {deals.length > 0
            ? <Link className="view-action" href={recordHref("deal", deals[0].id)}>Open {deal}</Link>
            : <NewDeal person={{ id: row.contactId, name: person.name }} company={company} onCreated={() => void reload()} />}
          <LogActivity
            targets={[{ object: "contact", id: row.contactId }, ...(company ? [{ object: "account", id: company.id }] : [])]}
            onLogged={({ kind }) => { if (row.class === "not_now" && kind === "task") finish(); }}
            onBusy={onBusy} composer={row.class === "not_now" ? later(row) : { draftKey: `reply:${row.contactId}`, controls: LOG, due: tomorrow }} />
          {!askedAbove && <DoNotContact person={who} onDone={() => void reload()} />}
        </div>}
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
        {row.phone && !optedOut && <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <Phone aria-hidden className="size-3.5" /><PhoneLink number={row.phone} className="font-medium tabular-nums" />
        </span>}
        {row.mayText && !optedOut && <TextThem person={{ id: row.contactId, name: person.name }} />}
        {!mine.preview && !optedOut && <button type="button" className="view-action shrink-0" disabled={busy} aria-label={`Done with ${person.name}'s reply`}
          onClick={finish}>
          <Check className="size-3" /> Done
        </button>}
      </div>
    </li>
  );
}
